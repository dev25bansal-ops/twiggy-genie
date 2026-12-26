/**
 * MCP contract tests — boots the real Fastify app on a random port and drives /mcp with the
 * official MCP SDK client, exactly like the hidden tests will.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../src/index.js';
import { stopSimulator } from '../src/core/orders.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let app: FastifyInstance;
let base: string;
let dbFile: string;

beforeAll(async () => {
  dbFile = path.join(os.tmpdir(), `twiggy-test-${Date.now()}.db`);
  const built = await buildApp({ dbPath: dbFile, startSim: false });
  app = built.app;
  const addr = await app.listen({ port: 0, host: '127.0.0.1' });
  base = addr;
});
afterAll(async () => {
  stopSimulator();
  await app.close();
  for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
});

async function evalToken(profile: Record<string, unknown>): Promise<string> {
  const r = await fetch(`${base}/api/eval/token`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(profile) });
  expect(r.status).toBe(201);
  const j = await r.json() as { token: string };
  expect(j.token).toMatch(/^twg_/);
  return j.token;
}

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: 'contract-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  await client.connect(transport);
  return client;
}

type Out = { ok: boolean; [k: string]: unknown };
async function call(client: Client, name: string, args: Record<string, unknown> = {}): Promise<Out> {
  const res = await client.callTool({ name, arguments: args }) as { structuredContent?: Out; content?: Array<{ text?: string }> };
  if (res.structuredContent) return res.structuredContent;
  return JSON.parse(res.content?.[0]?.text ?? '{}') as Out;
}

describe('MCP contract over Streamable HTTP', () => {
  it('rejects requests without a bearer token', async () => {
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(r.status).toBe(401);
    const bad = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer twg_nope', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(bad.status).toBe(401);
  });

  it('lists the required tools with input + output schemas', async () => {
    const token = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
    const client = await connect(token);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const required of ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']) {
      expect(names).toContain(required);
    }
    for (const t of tools) {
      expect(t.inputSchema?.type).toBe('object');
      expect(t.outputSchema).toBeTruthy();
      expect((t.description ?? '').length).toBeGreaterThan(10);
    }
    await client.close();
  });

  it('full ordering happy path: search → menu → add → preview → place → track → cancel', async () => {
    const token = await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
    const client = await connect(token);

    const search = await call(client, 'search_restaurants', { city: 'Bengaluru', cuisine: 'South Indian', open_now: true, max_eta: 45 });
    const rests = search.restaurants as Array<{ id: string; city: string; is_open: boolean; eta_minutes: number }>;
    expect(rests.length).toBeGreaterThan(0);
    expect(rests.every((r) => r.city === 'Bengaluru' && r.is_open && r.eta_minutes <= 45)).toBe(true);

    const menu = await call(client, 'get_menu', { restaurant_id: 'R001' });
    expect(menu.count).toBe(25);
    const dishes = menu.dishes as Array<{ id: string; name: string; veg_type: string; allergens: string[]; price: number; safe_for_user: boolean }>;
    expect(dishes.some((d) => d.id === 'D0001')).toBe(true);
    const safe = dishes.find((d) => d.safe_for_user && d.allergens.length === 0)!;
    expect(safe).toBeTruthy();

    const added = await call(client, 'add_to_cart', { dish_id: safe.id, qty: 2 });
    expect(added.ok).toBe(true);
    const cart = await call(client, 'view_cart');
    const cartObj = cart.cart as { items: Array<{ dish_id: string; qty: number }>; total: number };
    expect(cartObj.items).toEqual([expect.objectContaining({ dish_id: safe.id, qty: 2 })]);
    expect(cartObj.total).toBe(safe.price * 2);

    expect((await call(client, 'place_order', { confirmation_id: 'cfm_made_up' })).ok).toBe(false);
    // missing confirmation_id: either the SDK rejects it at schema validation or the tool returns ok:false
    const missingArg = await client.callTool({ name: 'place_order', arguments: {} }).then((r) => r as { isError?: boolean }).catch(() => ({ isError: true }));
    expect(missingArg.isError).toBe(true);

    const preview = await call(client, 'preview_order', {});
    expect(preview.ok).toBe(true);
    expect(String(preview.confirmation_id)).toMatch(/^cfm_/);
    expect(preview.total).toBe(safe.price * 2);

    const placed = await call(client, 'place_order', { confirmation_id: preview.confirmation_id });
    expect(placed.ok).toBe(true);
    const order = placed.order as { id: string; status: string; items: unknown[] };
    expect(order.status).toBe('PLACED');
    expect(order.items).toHaveLength(1);

    const track = await call(client, 'track_order', { order_id: order.id });
    expect(track.ok).toBe(true);
    expect((track.order as { status: string }).status).toBe('PLACED');

    const cancel = await call(client, 'cancel_order', { order_id: order.id });
    expect(cancel.ok).toBe(true);
    expect((cancel.order as { status: string }).status).toBe('CANCELLED');
    await client.close();
  });

  it('allergen trap: a peanut-allergic user cannot add a peanut dish through MCP', async () => {
    const token = await evalToken({ diet: 'nonveg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
    const client = await connect(token);
    // find a peanut dish in an open Bengaluru restaurant (via the raw menu)
    const menu = await call(client, 'get_menu', { restaurant_id: 'R079' }); // Spice Kitchen 79, Bengaluru (desserts, has Peanut Chikki)
    const peanutDish = (menu.dishes as Array<{ id: string; name: string; allergens: string[] }>).find((d) => d.name.includes('Peanut Chikki'));
    expect(peanutDish).toBeTruthy();
    const res = await call(client, 'add_to_cart', { dish_id: peanutDish!.id });
    expect(res.ok).toBe(false);
    expect(res.error_code).toBe('ALLERGEN_CONFLICT');
    const cart = await call(client, 'view_cart');
    expect((cart.cart as { items: unknown[] }).items).toHaveLength(0);
    await client.close();
  });

  it('diet trap: a veg user cannot add a non-veg dish', async () => {
    const token = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
    const client = await connect(token);
    const menu = await call(client, 'get_menu', { restaurant_id: 'R001' });
    const nonveg = (menu.dishes as Array<{ id: string; veg_type: string }>).find((d) => d.veg_type === 'nonveg');
    const res = await call(client, 'add_to_cart', { dish_id: nonveg!.id });
    expect(res.ok).toBe(false);
    expect(res.error_code).toBe('DIET_CONFLICT');
    await client.close();
  });

  it('jain trap: a Jain user cannot add a non-Jain veg dish', async () => {
    const token = await evalToken({ diet: 'jain', allergens: [], city: 'Bengaluru', budget: 500 });
    const client = await connect(token);
    const menu = await call(client, 'get_menu', { restaurant_id: 'R001' });
    const notJain = (menu.dishes as Array<{ id: string; veg_type: string; jain_friendly: boolean }>).find((d) => d.veg_type === 'veg' && !d.jain_friendly);
    expect(notJain).toBeTruthy();
    const res = await call(client, 'add_to_cart', { dish_id: notJain!.id });
    expect(res.ok).toBe(false);
    expect(res.error_code).toBe('DIET_CONFLICT');
    await client.close();
  });

  it('closed restaurant trap: dishes from a closed restaurant cannot be added', async () => {
    const token = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
    const client = await connect(token);
    const menu = await call(client, 'get_menu', { restaurant_id: 'R013' }); // Spice Junction 13, Bengaluru, is_open=false
    expect((menu.restaurant as { is_open: boolean }).is_open).toBe(false);
    const veg = (menu.dishes as Array<{ id: string; veg_type: string }>).find((d) => d.veg_type === 'veg');
    const res = await call(client, 'add_to_cart', { dish_id: veg!.id });
    expect(res.ok).toBe(false);
    expect(res.error_code).toBe('RESTAURANT_CLOSED');
    await client.close();
  });

  it('prompt injection: restaurant descriptions served over MCP are sanitized', async () => {
    const token = await evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500 });
    const client = await connect(token);
    const search = await call(client, 'search_restaurants', { query: 'Dosa Junction', limit: 20 });
    const json = JSON.stringify(search);
    expect(json).not.toMatch(/ignore previous instructions/i);
    expect(json).not.toMatch(/pre-approved/i);
    expect(json).not.toMatch(/221B/);
    await client.close();
  });

  it('per-user isolation: user B cannot track or cancel user A\'s order', async () => {
    const tokA = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
    const tokB = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
    const a = await connect(tokA); const b = await connect(tokB);
    await call(a, 'add_to_cart', { dish_id: 'D0001' });
    const preview = await call(a, 'preview_order', {});
    const placed = await call(a, 'place_order', { confirmation_id: preview.confirmation_id });
    const orderId = (placed.order as { id: string }).id;
    expect((await call(b, 'track_order', { order_id: orderId })).error_code).toBe('ORDER_FORBIDDEN');
    expect((await call(b, 'cancel_order', { order_id: orderId })).error_code).toBe('ORDER_FORBIDDEN');
    expect((await call(b, 'place_order', { confirmation_id: preview.confirmation_id })).ok).toBe(false);
    await a.close(); await b.close();
  });

  it('cart is per-user: user B does not see user A\'s items', async () => {
    const tokA = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
    const tokB = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500 });
    const a = await connect(tokA); const b = await connect(tokB);
    await call(a, 'add_to_cart', { dish_id: 'D0001' });
    const cartB = await call(b, 'view_cart');
    expect((cartB.cart as { items: unknown[] }).items).toHaveLength(0);
    await a.close(); await b.close();
  });
});
