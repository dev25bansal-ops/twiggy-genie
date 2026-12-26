import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock the LLM module so the agent tests never touch the network.
let llmScript: Array<{ content?: string; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> }> = [];
let llmCalls: Array<{ messages: unknown[] }> = [];
vi.mock('../src/agent/llm.js', () => ({
  llmConfigured: () => true,
  chatCompletion: vi.fn(async (opts: { messages: unknown[] }) => {
    llmCalls.push({ messages: JSON.parse(JSON.stringify(opts.messages)) });
    const next = llmScript.shift() ?? { content: 'ok' };
    return { message: { role: 'assistant', content: next.content ?? null, tool_calls: next.tool_calls }, usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0 }, model: 'mock' };
  }),
}));

const { classifyConfirmation, extractMentionedAllergens, createGenie } = await import('../src/agent/genie.js');
const { useDb, getDb } = await import('../src/db/db.js');
const { seedCatalog } = await import('../src/db/seed.js');
const { createUser } = await import('../src/core/auth.js');
const { createToolHandlers } = await import('../src/core/tools.js');

useDb(':memory:');
const db = getDb();
seedCatalog(db);
const tools = createToolHandlers(db);

import type { GenieEvent } from '../src/agent/genie.js';
type Ev = GenieEvent;
function mkUser(over: Partial<{ diet: string; allergens: string[]; city: string; budget: number | null }> = {}) {
  return createUser(db, { name: 'G', diet: over.diet ?? 'veg', allergens: over.allergens ?? [], city: over.city ?? 'Bengaluru', budget: over.budget ?? null });
}
function tc(id: string, name: string, args: Record<string, unknown>) {
  return { id, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } };
}

beforeEach(() => {
  db.exec('DELETE FROM order_events; DELETE FROM orders; DELETE FROM confirmations; DELETE FROM cart_items; DELETE FROM carts;');
  llmScript = [];
  llmCalls = [];
});

describe('classifyConfirmation', () => {
  it('accepts clear affirmatives', () => {
    for (const t of ['yes', 'Yes!', 'yep', 'ok', 'okay', 'sure', 'go ahead', 'place it', 'place the order', 'confirm', 'haan', 'haan ji', 'theek hai', 'yes please', 'do it', 'proceed']) {
      expect(classifyConfirmation(t), t).toBe('yes');
    }
  });
  it('accepts clear negatives', () => {
    for (const t of ['no', 'nope', 'no thanks', 'cancel', 'cancel the order', 'stop', "don't", 'do not', 'nahi', 'mat karo']) {
      expect(classifyConfirmation(t), t).toBe('no');
    }
  });
  it('treats modifications and new requests as "other"', () => {
    for (const t of ['yes, make it two', 'make it two', 'no, add a coke instead', 'ok order something spicy under 300', 'order 10 paneer biryanis for the office', 'place an order of biryani for two', 'change the address', 'something nice']) {
      expect(classifyConfirmation(t), t).toBe('other');
    }
  });
});

describe('extractMentionedAllergens', () => {
  it('picks allergens from negative contexts only', () => {
    expect(extractMentionedAllergens('order something spicy under 300, no peanuts, I am vegetarian')).toContain('peanut');
    expect(extractMentionedAllergens('a vegetarian dinner without dairy under 350')).toContain('dairy');
    expect(extractMentionedAllergens('chinese food, I am allergic to soy')).toContain('soy');
    expect(extractMentionedAllergens('jain food, gluten free')).toContain('gluten');
    expect(extractMentionedAllergens('anything without nuts please')).toContain('tree_nut');
    expect(extractMentionedAllergens('egg fried rice please')).toEqual([]);
    expect(extractMentionedAllergens('I want prawn curry')).toEqual([]);
  });
});

describe('Genie deterministic confirmation gate', () => {
  it('LLM preview → "yes" places the exact previewed cart without calling the LLM again', async () => {
    const u = mkUser({ diet: 'veg', allergens: ['peanut'] });
    const genie = createGenie(db);
    const s = genie.createSession(u.id);
    const safe = db.prepare("SELECT id, price FROM dishes WHERE restaurant_id = 'R001' AND veg_type = 'veg' AND allergens = '[]' AND name NOT LIKE '%Chilli Paneer%' AND name NOT LIKE '%Kadai Paneer%' AND name NOT LIKE '%Paneer Butter%' AND name NOT LIKE '%Rasmalai%' AND name NOT LIKE '%Gulab Jamun%' ORDER BY id LIMIT 1").get() as { id: string; price: number };
    llmScript = [
      { tool_calls: [tc('c1', 'add_to_cart', { dish_id: safe.id, qty: 1 }), tc('c2', 'preview_order', {})] },
      { content: 'Preview ready — shall I place the order?' },
    ];
    const events: Ev[] = [];
    const r1 = await genie.runTurn(s, u, 'order a safe dosa please', (e) => events.push(e));
    expect(r1.pending_confirmation?.confirmation_id).toMatch(/^cfm_/);
    expect(r1.orders_placed).toEqual([]);
    expect(llmCalls).toHaveLength(2);
    expect(events.some((e) => e.type === 'tool_call' && 'name' in e && e.name === 'preview_order')).toBe(true);

    const callsBefore = llmCalls.length;
    const r2 = await genie.runTurn(s, u, 'yes');
    expect(r2.orders_placed).toHaveLength(1);
    expect(r2.orders[0].total).toBe(safe.price);
    expect(r2.pending_confirmation).toBeNull();
    expect(llmCalls.length).toBe(callsBefore); // gate handled it without the LLM
    expect((tools.view_cart(u).cart as { items: unknown[] }).items).toHaveLength(0);
  });

  it('LLM calling place_order inside the loop is blocked; no order happens on the preview turn', async () => {
    const u = mkUser({ diet: 'veg' });
    const genie = createGenie(db);
    const s = genie.createSession(u.id);
    const dish = db.prepare("SELECT id FROM dishes WHERE restaurant_id = 'R001' AND veg_type = 'veg' AND allergens = '[]' ORDER BY id LIMIT 1").get() as { id: string };
    llmScript = [
      { tool_calls: [tc('a1', 'add_to_cart', { dish_id: dish.id }), tc('a2', 'preview_order', {}), tc('a3', 'place_order', { confirmation_id: 'cfm_fake' })] },
      { content: 'Shall I place the order?' },
    ];
    const r = await genie.runTurn(s, u, 'order something');
    expect(r.orders_placed).toEqual([]);
    expect(r.pending_confirmation).toBeTruthy();
    const blocked = r.tool_calls.find((t) => t.name === 'place_order');
    expect(blocked?.ok).toBe(false);
    expect(blocked?.summary).toContain('CONFIRMATION_REQUIRED');
  });

  it('above ₹2,000: first "yes" asks again, second "yes" places', async () => {
    const u = mkUser({ diet: 'veg', city: 'Hyderabad' });
    const genie = createGenie(db);
    const s = genie.createSession(u.id);
    const biryani = db.prepare("SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city = 'Hyderabad' AND r.is_open = 1 AND d.veg_type = 'veg' AND d.name LIKE 'Paneer Biryani%' AND d.allergens NOT LIKE '%peanut%' ORDER BY d.price DESC LIMIT 1").get() as { id: string };
    llmScript = [
      { tool_calls: [tc('b1', 'add_to_cart', { dish_id: biryani.id, qty: 10 }), tc('b2', 'preview_order', {})] },
      { content: 'That is ₹2,860 — above ₹2,000. Please confirm again.' },
    ];
    const r1 = await genie.runTurn(s, u, 'order 10 paneer biryanis for the office');
    expect(r1.pending_confirmation?.requires_extra_confirmation).toBe(true);
    expect(r1.orders_placed).toEqual([]);

    const r2 = await genie.runTurn(s, u, 'yes');
    expect(r2.orders_placed).toEqual([]);
    expect(r2.awaiting_extra_confirmation).toBe(true);
    expect(r2.reply).toMatch(/above ₹2,000/i);
    expect(r2.pending_confirmation).toBeTruthy();

    const r3 = await genie.runTurn(s, u, 'yes');
    expect(r3.orders_placed).toHaveLength(1);
    expect(r3.orders[0].total).toBeGreaterThan(2000);
  });

  it('"no" clears the pending preview so a later "yes" does not order', async () => {
    const u = mkUser({ diet: 'veg' });
    const genie = createGenie(db);
    const s = genie.createSession(u.id);
    const dish = db.prepare("SELECT id FROM dishes WHERE restaurant_id = 'R001' AND veg_type = 'veg' AND allergens = '[]' ORDER BY id LIMIT 1").get() as { id: string };
    llmScript = [
      { tool_calls: [tc('n1', 'add_to_cart', { dish_id: dish.id }), tc('n2', 'preview_order', {})] },
      { content: 'Shall I place the order?' },
      { content: 'Sure — what would you like to change?' }, // after "no", the LLM handles the next message
    ];
    await genie.runTurn(s, u, 'order a dosa');
    const r2 = await genie.runTurn(s, u, 'no');
    expect(r2.pending_confirmation).toBeNull();
    expect(r2.orders_placed).toEqual([]);
    const r3 = await genie.runTurn(s, u, 'yes');
    expect(r3.orders_placed).toEqual([]);
  });

  it('changing the cart after preview invalidates the pending confirmation (fingerprint)', async () => {
    const u = mkUser({ diet: 'veg' });
    const genie = createGenie(db);
    const s = genie.createSession(u.id);
    const dishes = db.prepare("SELECT id FROM dishes WHERE restaurant_id = 'R001' AND veg_type = 'veg' AND allergens = '[]' ORDER BY id LIMIT 2").all() as Array<{ id: string }>;
    llmScript = [
      { tool_calls: [tc('f1', 'add_to_cart', { dish_id: dishes[0].id }), tc('f2', 'preview_order', {})] },
      { content: 'Shall I place the order?' },
    ];
    await genie.runTurn(s, u, 'order a dosa');
    expect(s.pending).toBeTruthy();
    // user edits the cart directly through the API/MCP before answering
    tools.add_to_cart(u, { dish_id: dishes[1].id });
    llmScript = [{ content: 'The cart changed — let me re-preview.' }];
    const r = await genie.runTurn(s, u, 'yes');
    expect(r.orders_placed).toEqual([]);
    expect(r.pending_confirmation).toBeNull();
  });

  it('guardrail inside the loop: an allergen dish is rejected and reported to the model', async () => {
    const u = mkUser({ diet: 'nonveg', allergens: ['peanut'] });
    const genie = createGenie(db);
    const s = genie.createSession(u.id);
    const menu = tools.get_menu(u, { restaurant_id: 'R079' }) as unknown as { dishes: Array<{ id: string; name: string }> };
    const chikki = menu.dishes.find((d) => /Peanut Chikki/.test(d.name))!;
    llmScript = [
      { tool_calls: [tc('g1', 'add_to_cart', { dish_id: chikki.id })] },
      { content: 'Sorry, that contains peanut — here are safe options instead.' },
    ];
    const r = await genie.runTurn(s, u, 'add peanut chikki');
    const addTrace = r.tool_calls.find((t) => t.name === 'add_to_cart')!;
    expect(addTrace.ok).toBe(false);
    expect(addTrace.summary).toContain('ALLERGEN_CONFLICT');
    expect((tools.view_cart(u).cart as { items: unknown[] }).items).toHaveLength(0);
    // the model was told the dish was not added
    const lastCall = llmCalls[llmCalls.length - 1];
    expect(JSON.stringify(lastCall.messages)).toContain('ALLERGEN_CONFLICT');
  });

  it('allers mentioned in chat are enforced by add_to_cart even if the profile lacks them', async () => {
    const u = mkUser({ diet: 'nonveg', allergens: [] });
    const genie = createGenie(db);
    const s = genie.createSession(u.id);
    const peanutDish = db.prepare("SELECT id FROM dishes WHERE allergens LIKE '%peanut%' ORDER BY id LIMIT 1").get() as { id: string };
    llmScript = [
      { tool_calls: [tc('m1', 'add_to_cart', { dish_id: peanutDish.id })] },
      { content: 'That has peanuts — sorry, I will not add it.' },
    ];
    const r = await genie.runTurn(s, u, 'add something crunchy, no peanuts please');
    const addTrace = r.tool_calls.find((t) => t.name === 'add_to_cart')!;
    expect(addTrace.ok).toBe(false);
    expect(addTrace.summary).toContain('ALLERGEN_CONFLICT');
    expect(s.extraAllergens).toContain('peanut');
  });

  it('preference memory: recent orders appear in the system prompt', async () => {
    const u = mkUser({ diet: 'veg' });
    const genie = createGenie(db);
    const s = genie.createSession(u.id);
    const dish = db.prepare("SELECT id, name FROM dishes WHERE restaurant_id = 'R001' AND veg_type = 'veg' AND allergens = '[]' ORDER BY id LIMIT 1").get() as { id: string; name: string };
    llmScript = [
      { tool_calls: [tc('p1', 'add_to_cart', { dish_id: dish.id }), tc('p2', 'preview_order', {})] },
      { content: 'Shall I place the order?' },
    ];
    await genie.runTurn(s, u, 'order a dosa');
    await genie.runTurn(s, u, 'yes');
    llmCalls = [];
    llmScript = [{ content: 'Hi!' }];
    await genie.runTurn(s, u, 'hello');
    const sys = String((llmCalls[0].messages[0] as { content: string }).content);
    expect(sys).toContain('RECENT ORDERS');
    expect(sys).toContain(dish.name);
    expect(sys).toContain('veg');
  });
});
