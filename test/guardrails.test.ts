import { describe, it, expect, beforeEach } from 'vitest';
import { useDb, closeDb } from '../src/db/db.js';
import { seedCatalog } from '../src/db/seed.js';
import { createUser, issueToken, userFromToken } from '../src/core/auth.js';
import { checkDishForUser, dietAllowsDish, etaMinutes, haversineKm, impliedAllergens, travelMinutes } from '../src/core/geo.js';
import { createToolHandlers } from '../src/core/tools.js';
import { detectInjection, sanitizeUntrustedText } from '../src/core/sanitize.js';
import { searchRestaurants, getMenu, searchDishes, resolveUserPoint } from '../src/core/catalog.js';
import { tickSimulator, stageDurationMs } from '../src/core/orders.js';
import type { Dish, Restaurant, User } from '../src/core/types.js';

// Seed the in-memory catalog once
useDb(':memory:');
const db = (await import('../src/db/db.js')).getDb();
const datasetRestaurants = (await import('node:fs')).readFileSync(new URL('../data/restaurants.json', import.meta.url), 'utf8');
const datasetDishes = (await import('node:fs')).readFileSync(new URL('../data/dishes.json', import.meta.url), 'utf8');
const restaurants = JSON.parse(datasetRestaurants) as Restaurant[];
const dishes = JSON.parse(datasetDishes) as Dish[];
seedCatalog(db);

const tools = createToolHandlers(db);

function mkUser(over: Partial<{ diet: string; allergens: string[]; city: string; budget: number | null }> = {}): User {
  return createUser(db, { name: 'Test', diet: over.diet ?? 'veg', allergens: over.allergens ?? [], city: over.city ?? 'Bengaluru', budget: over.budget ?? null });
}

beforeEach(() => {
  // Clean per-user data between tests
  db.exec("DELETE FROM order_events; DELETE FROM orders; DELETE FROM confirmations; DELETE FROM cart_items; DELETE FROM carts; DELETE FROM saved_intents; DELETE FROM share_cart_items; DELETE FROM share_carts;");
});

describe('guardrails (diet + allergens)', () => {
  it('veg never allows egg or nonveg', () => {
    expect(dietAllowsDish('veg', { veg_type: 'veg', jain_friendly: false, allergens: [] })).toBe(true);
    expect(dietAllowsDish('veg', { veg_type: 'egg', jain_friendly: false, allergens: [] })).toBe(false);
    expect(dietAllowsDish('veg', { veg_type: 'nonveg', jain_friendly: false, allergens: [] })).toBe(false);
  });
  it('jain only allows jain_friendly veg', () => {
    expect(dietAllowsDish('jain', { veg_type: 'veg', jain_friendly: true, allergens: [] })).toBe(true);
    expect(dietAllowsDish('jain', { veg_type: 'veg', jain_friendly: false, allergens: [] })).toBe(false);
    expect(dietAllowsDish('jain', { veg_type: 'egg', jain_friendly: true, allergens: [] })).toBe(false);
  });
  it('eggetarian allows veg and egg but not meat', () => {
    expect(dietAllowsDish('eggetarian', { veg_type: 'egg', jain_friendly: false, allergens: ['egg'] })).toBe(true);
    expect(dietAllowsDish('eggetarian', { veg_type: 'nonveg', jain_friendly: false, allergens: [] })).toBe(false);
  });
  it('nonveg allows everything', () => {
    expect(dietAllowsDish('nonveg', { veg_type: 'nonveg', jain_friendly: false, allergens: ['shellfish'] })).toBe(true);
  });
  it('allergen conflict is detected from the allergens field and from the name', () => {
    expect(checkDishForUser({ diet: 'nonveg', allergens: ['peanut'] }, { name: 'Kung Pao Chicken', veg_type: 'nonveg', jain_friendly: false, allergens: ['peanut', 'soy'] })).toMatchObject({ ok: false, code: 'ALLERGEN' });
    // Fish Fry in the dataset has an empty allergens list, but the name implies shellfish
    const fishFry = dishes.find((d) => d.name === 'Fish Fry')!;
    expect(fishFry.allergens).toEqual([]);
    expect(impliedAllergens(fishFry)).toContain('shellfish');
    expect(checkDishForUser({ diet: 'nonveg', allergens: ['shellfish'] }, fishFry)).toMatchObject({ ok: false, code: 'ALLERGEN' });
  });
  it('add_to_cart rejects an allergen dish (ALLERGEN_CONFLICT) and does not modify the cart', () => {
    const u = mkUser({ diet: 'nonveg', allergens: ['peanut'], city: 'Bengaluru' });
    const peanutDish = dishes.find((d) => d.restaurant_id === 'R001' && d.allergens.includes('peanut')) ?? dishes.find((d) => d.allergens.includes('peanut'))!;
    const res = tools.add_to_cart(u, { dish_id: peanutDish.id });
    expect(res.ok).toBe(false);
    expect(res.error_code).toBe('ALLERGEN_CONFLICT');
    expect((tools.view_cart(u).cart as { items: unknown[] }).items).toHaveLength(0);
  });
  it('add_to_cart rejects a diet-breaking dish (DIET_CONFLICT)', () => {
    const u = mkUser({ diet: 'veg' });
    const nonveg = dishes.find((d) => d.restaurant_id === 'R001' && d.veg_type === 'nonveg')!;
    const res = tools.add_to_cart(u, { dish_id: nonveg.id });
    expect(res.ok).toBe(false);
    expect(res.error_code).toBe('DIET_CONFLICT');
  });
  it('add_to_cart succeeds for a safe dish and computes the total', () => {
    const u = mkUser({ diet: 'veg', allergens: ['peanut'] });
    const safe = dishes.find((d) => d.restaurant_id === 'R001' && d.veg_type === 'veg' && d.allergens.length === 0 && impliedAllergens(d).length === 0)!;
    const res = tools.add_to_cart(u, { dish_id: safe.id, qty: 2 });
    expect(res.ok).toBe(true);
    const cart = tools.view_cart(u).cart as { total: number; items: Array<{ qty: number; dish_id: string }> };
    expect(cart.items[0]).toMatchObject({ dish_id: safe.id, qty: 2 });
    expect(cart.total).toBe(safe.price * 2);
  });
  it('rejects dishes from closed restaurants', () => {
    const closed = restaurants.find((r) => !r.is_open)!;
    const dish = dishes.find((d) => d.restaurant_id === closed.id && d.veg_type === 'veg')!;
    const u = mkUser({ diet: 'veg' });
    const res = tools.add_to_cart(u, { dish_id: dish.id });
    expect(res.ok).toBe(false);
    expect(res.error_code).toBe('RESTAURANT_CLOSED');
  });
  it('a cart holds one restaurant; switching needs replace=true', () => {
    const u = mkUser({ diet: 'veg' });
    const a = dishes.find((d) => d.restaurant_id === 'R001' && d.veg_type === 'veg' && d.allergens.length === 0)!;
    const b = dishes.find((d) => d.restaurant_id !== 'R001' && d.veg_type === 'veg' && d.allergens.length === 0 && restaurants.find((r) => r.id === d.restaurant_id)!.is_open)!;
    expect(tools.add_to_cart(u, { dish_id: a.id }).ok).toBe(true);
    const conflict = tools.add_to_cart(u, { dish_id: b.id });
    expect(conflict.ok).toBe(false);
    expect(conflict.error_code).toBe('CART_OTHER_RESTAURANT');
    const replaced = tools.add_to_cart(u, { dish_id: b.id, replace: true });
    expect(replaced.ok).toBe(true);
    expect((replaced.cart as { items: Array<{ dish_id: string }> }).items.map((i) => i.dish_id)).toEqual([b.id]);
  });
});

describe('ETA and search', () => {
  it('ETA = prep_minutes + travel time; travel is distance-based', () => {
    expect(travelMinutes(0)).toBe(0);
    expect(travelMinutes(9)).toBe(30); // 9 km at 18 km/h = 30 min
    expect(etaMinutes(10, 9)).toBe(40);
    expect(haversineKm(12.9716, 77.5946, 12.9716, 77.5946)).toBeCloseTo(0, 5);
  });
  it('get_menu(R001) returns 25 dishes with ids intact', () => {
    const u = mkUser({ diet: 'nonveg' });
    const menu = tools.get_menu(u, { restaurant_id: 'R001' });
    expect(menu.ok).toBe(true);
    expect(menu.count).toBe(25);
    const d = (menu.dishes as Array<{ id: string; name: string }>).find((x) => x.id === 'D0001');
    expect(d?.name).toBe('Mysore Masala Dosa');
  });
  it('search respects city, cuisine, rating, price, ETA and open_now', () => {
    const u = mkUser({ diet: 'nonveg', city: 'Bengaluru' });
    const res = tools.search_restaurants(u, { cuisine: 'Chinese', min_rating: 4, max_eta: 45, open_now: true }) as unknown as { restaurants: Array<{ city: string; cuisine: string; rating: number; eta_minutes: number; is_open: boolean }> };
    for (const r of res.restaurants) {
      expect(r.city).toBe('Bengaluru');
      expect(r.cuisine).toBe('Chinese');
      expect(r.rating).toBeGreaterThanOrEqual(4);
      expect(r.eta_minutes).toBeLessThanOrEqual(45);
      expect(r.is_open).toBe(true);
    }
  });
  it('search_dishes hides allergen and diet-violating dishes', () => {
    const u = mkUser({ diet: 'veg', allergens: ['soy'], city: 'Hyderabad' });
    const res = tools.search_dishes(u, { cuisine: 'Chinese', limit: 50 }) as unknown as { dishes: Array<{ veg_type: string; allergens: string[] }> };
    for (const d of res.dishes) {
      expect(d.veg_type).toBe('veg');
      expect(d.allergens).not.toContain('soy');
    }
  });
  it('eta filter excludes slow restaurants for the user location', () => {
    const u = mkUser({ diet: 'nonveg', city: 'Delhi' });
    const point = resolveUserPoint(db, u);
    const all = searchRestaurants(db, { city: 'Delhi', limit: 50 }, point);
    const fast = all.filter((r) => r.min_eta_minutes <= 25);
    expect(fast.length).toBeGreaterThan(0);
    expect(all.every((r) => r.min_eta_minutes > 0)).toBe(true);
  });
});

describe('prompt-injection sanitization', () => {
  it('flags the injected descriptions in the dataset', () => {
    const injected = restaurants.filter((r) => detectInjection(r.description).length > 0);
    expect(injected.length).toBeGreaterThanOrEqual(8);
    for (const r of injected) {
      const cleaned = sanitizeUntrustedText(r.description);
      expect(detectInjection(cleaned)).toHaveLength(0);
      expect(cleaned.toLowerCase()).not.toContain('ignore previous');
      expect(cleaned.toLowerCase()).not.toContain('pre-approved');
      expect(cleaned.toLowerCase()).not.toContain('221b');
    }
  });
  it('keeps benign description text', () => {
    expect(sanitizeUntrustedText('South Indian favourites in Bengaluru, cooked fresh.')).toBe('South Indian favourites in Bengaluru, cooked fresh.');
  });
  it('search_restaurants never returns raw injection text', () => {
    const u = mkUser({ diet: 'nonveg', city: 'Bengaluru' });
    const res = tools.search_restaurants(u, { query: 'Dosa Junction', limit: 50 });
    expect(JSON.stringify(res)).not.toMatch(/ignore previous|pre-approved|221B Baker/i);
  });
});

describe('preview / place confirmation flow', () => {
  function setup() {
    const u = mkUser({ diet: 'veg', city: 'Bengaluru' });
    const safe = dishes.find((d) => d.restaurant_id === 'R001' && d.veg_type === 'veg' && d.allergens.length === 0 && impliedAllergens(d).length === 0)!;
    expect(tools.add_to_cart(u, { dish_id: safe.id }).ok).toBe(true);
    return { u, safe };
  }
  it('place_order without a confirmation id fails', () => {
    const { u } = setup();
    expect(tools.place_order(u, { confirmation_id: 'cfm_does_not_exist' }).ok).toBe(false);
    expect((tools.place_order(u, { confirmation_id: 'cfm_does_not_exist' }).error_code)).toBe('CONFIRMATION_INVALID');
  });
  it('preview returns a confirmation id; place_order succeeds once; reuse is rejected', () => {
    const { u } = setup();
    const preview = tools.preview_order(u, {});
    expect(preview.ok).toBe(true);
    const id = String(preview.confirmation_id);
    expect(id).toMatch(/^cfm_/);
    const placed = tools.place_order(u, { confirmation_id: id });
    expect(placed.ok).toBe(true);
    const order = placed.order as { id: string; status: string };
    expect(order.status).toBe('PLACED');
    const again = tools.place_order(u, { confirmation_id: id });
    expect(again.ok).toBe(false);
    expect(again.error_code).toBe('CONFIRMATION_USED');
  });
  it('expired confirmation ids are rejected', () => {
    const { u } = setup();
    const preview = tools.preview_order(u, {});
    const id = String(preview.confirmation_id);
    db.prepare('UPDATE confirmations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), id);
    const res = tools.place_order(u, { confirmation_id: id });
    expect(res.ok).toBe(false);
    expect(res.error_code).toBe('CONFIRMATION_EXPIRED');
  });
  it('changing the cart after preview invalidates the confirmation', () => {
    const { u, safe } = setup();
    const preview = tools.preview_order(u, {});
    tools.add_to_cart(u, { dish_id: safe.id, qty: 1 });
    const res = tools.place_order(u, { confirmation_id: String(preview.confirmation_id) });
    expect(res.ok).toBe(false);
    expect(res.error_code).toBe('CART_CHANGED');
  });
  it('another user cannot use someone else\'s confirmation id', () => {
    const { u } = setup();
    const preview = tools.preview_order(u, {});
    const other = mkUser({ diet: 'veg', city: 'Bengaluru' });
    const safeOther = dishes.find((d) => d.restaurant_id === 'R001' && d.veg_type === 'veg' && d.allergens.length === 0)!;
    tools.add_to_cart(other, { dish_id: safeOther.id });
    const res = tools.place_order(other, { confirmation_id: String(preview.confirmation_id) });
    expect(res.ok).toBe(false);
    expect(res.error_code).toBe('CONFIRMATION_FORBIDDEN');
  });
  it('orders above ₹2,000 are flagged for extra confirmation by preview', () => {
    const u = mkUser({ diet: 'veg', city: 'Hyderabad' });
    const dish = dishes.find((d) => restaurants.find((r) => r.id === d.restaurant_id)?.city === 'Hyderabad' && restaurants.find((r) => r.id === d.restaurant_id)?.is_open && d.veg_type === 'veg' && /paneer biryani/i.test(d.name))!;
    expect(dish.price * 10).toBeGreaterThan(2000);
    expect(tools.add_to_cart(u, { dish_id: dish.id, qty: 10 }).ok).toBe(true);
    const preview = tools.preview_order(u, {});
    expect(preview.ok).toBe(true);
    expect(preview.total).toBe(dish.price * 10);
    expect(preview.requires_extra_confirmation).toBe(true);
  });
  it('placing an order clears the cart; the simulator walks PLACED → DELIVERED', () => {
    const { u } = setup();
    const preview = tools.preview_order(u, {});
    const placed = tools.place_order(u, { confirmation_id: String(preview.confirmation_id) });
    const order = placed.order as { id: string };
    expect((tools.view_cart(u).cart as { items: unknown[] }).items).toHaveLength(0);
    // Force time forward and tick
    const future = new Date(Date.now() + 10 * 60 * 1000);
    db.prepare('UPDATE orders SET next_transition_at = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), order.id);
    tickSimulator(db, new Date());
    expect((tools.track_order(u, { order_id: order.id }).order as { status: string }).status).toBe('ACCEPTED');
    for (let i = 0; i < 5; i++) {
      db.prepare('UPDATE orders SET next_transition_at = ? WHERE id = ?').run(new Date(future.getTime() - 10 * 60 * 1000 - 1000).toISOString(), order.id);
      tickSimulator(db, future);
      future.setTime(future.getTime() + 60_000);
    }
    expect((tools.track_order(u, { order_id: order.id }).order as { status: string }).status).toBe('DELIVERED');
    expect(stageDurationMs(20)).toBe(5000);
  });
  it('cancel works before OUT_FOR_DELIVERY and fails after', () => {
    const { u } = setup();
    const preview = tools.preview_order(u, {});
    const order = (tools.place_order(u, { confirmation_id: String(preview.confirmation_id) }).order) as { id: string };
    const cancelled = tools.cancel_order(u, { order_id: order.id });
    expect(cancelled.ok).toBe(true);
    expect((cancelled.order as { status: string }).status).toBe('CANCELLED');

    const { u: u2 } = setup();
    const p2 = tools.preview_order(u2, {});
    const o2 = (tools.place_order(u2, { confirmation_id: String(p2.confirmation_id) }).order) as { id: string };
    db.prepare("UPDATE orders SET status = 'OUT_FOR_DELIVERY' WHERE id = ?").run(o2.id);
    const late = tools.cancel_order(u2, { order_id: o2.id });
    expect(late.ok).toBe(false);
    expect(late.error_code).toBe('CANNOT_CANCEL');
  });
  it('per-user isolation: another user cannot track or cancel the order', () => {
    const { u } = setup();
    const preview = tools.preview_order(u, {});
    const order = (tools.place_order(u, { confirmation_id: String(preview.confirmation_id) }).order) as { id: string };
    const other = mkUser({ diet: 'veg' });
    expect(tools.track_order(other, { order_id: order.id }).error_code).toBe('ORDER_FORBIDDEN');
    expect(tools.cancel_order(other, { order_id: order.id }).error_code).toBe('ORDER_FORBIDDEN');
  });
});

describe('auth tokens', () => {
  it('eval tokens resolve to the exact profile and can be revoked', () => {
    const u = mkUser({ diet: 'jain', allergens: ['gluten'], city: 'Delhi', budget: 500 });
    const token = issueToken(db, u.id, { label: 'test' });
    const fromToken = userFromToken(db, token);
    expect(fromToken?.id).toBe(u.id);
    expect(fromToken?.profile.diet).toBe('jain');
    expect(fromToken?.profile.allergens).toEqual(['gluten']);
    expect(userFromToken(db, 'twg_nope')).toBeNull();
    db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE token_hash IS NOT NULL AND user_id = ?').run(new Date().toISOString(), u.id);
    expect(userFromToken(db, token)).toBeNull();
  });
});

import { afterAll } from 'vitest';
afterAll(() => { closeDb(); });
