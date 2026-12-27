/**
 * Group orders (bonus): the owner starts a group cart and shares a link; friends open the link
 * (no login needed), pick a display name and add items to the shared cart; the owner sees live
 * contributions and converts the group cart into their own cart for the normal preview → yes →
 * order flow. The owner's diet/allergen guardrails are enforced when the group cart is merged.
 */
import { randomBytes } from 'node:crypto';
import { nowIso, type getDb } from '../db/db.js';
import type { Allergen, Cart, Dish, User } from './types.js';
import { DomainError } from './types.js';
import { getDish, getRestaurant } from './catalog.js';
import { checkDishForUser, impliedAllergens } from './geo.js';
import { addToCart, clearCart, getCart } from './cart.js';

type Db = ReturnType<typeof getDb>;

export interface GroupItem {
  dish_id: string;
  name: string;
  qty: number;
  added_by: string;
  unit_price: number;
  line_total: number;
  veg_type: string;
  allergens: Allergen[];
  jain_friendly: boolean;
}

export interface GroupCartView {
  id: string;
  status: 'open' | 'closed' | 'ordered';
  restaurant: { id: string; name: string; city: string; cuisine: string; is_open: boolean } | null;
  items: GroupItem[];
  participants: Array<{ name: string; items: number; total: number }>;
  subtotal: number;
  total: number;
  owner_name: string;
  created_at: string;
  closed_at: string | null;
}

interface ShareRow { id: string; owner_user_id: string; restaurant_id: string | null; status: string; created_at: string; closed_at: string | null }
interface ShareItemRow { share_id: string; dish_id: string; qty: number; added_by: string }

function makeId(): string { return `grp_${randomBytes(8).toString('hex')}`; }

export function createGroupCart(db: Db, user: User, restaurantId?: string): { id: string; share_path: string } {
  let restaurantIdToUse: string | null = null;
  if (restaurantId) {
    const r = getRestaurant(db, restaurantId);
    if (!r) throw new DomainError('RESTAURANT_NOT_FOUND', `Restaurant ${restaurantId} not found`, 404);
    if (!r.is_open) throw new DomainError('RESTAURANT_CLOSED', `${r.name} is currently closed and cannot take orders.`, 409);
    restaurantIdToUse = r.id;
  } else {
    // seed from the owner's current cart if any
    const cart = getCart(db, user.id);
    if (cart.restaurant_id) restaurantIdToUse = cart.restaurant_id;
  }
  const id = makeId();
  db.prepare('INSERT INTO share_carts (id, owner_user_id, restaurant_id, status, created_at) VALUES (?, ?, ?, ?, ?)').run(id, user.id, restaurantIdToUse, 'open', nowIso());
  return { id, share_path: `/g/${id}` };
}

function loadRow(db: Db, id: string): ShareRow {
  const row = db.prepare('SELECT * FROM share_carts WHERE id = ?').get(id) as unknown as ShareRow | undefined;
  if (!row) throw new DomainError('GROUP_NOT_FOUND', `Group cart ${id} not found`, 404);
  return row;
}

export function getGroupCart(db: Db, id: string): GroupCartView {
  const row = loadRow(db, id);
  const owner = db.prepare('SELECT name, email FROM users WHERE id = ?').get(row.owner_user_id) as unknown as { name: string; email: string | null } | undefined;
  const r = row.restaurant_id ? getRestaurant(db, row.restaurant_id) : null;
  const items = (db.prepare('SELECT share_id, dish_id, qty, added_by FROM share_cart_items WHERE share_id = ? ORDER BY added_by, dish_id').all(id) as unknown as ShareItemRow[]).map((it) => {
    const d = getDish(db, it.dish_id) as Dish | null;
    return {
      dish_id: it.dish_id, name: d?.name ?? it.dish_id, qty: it.qty, added_by: it.added_by,
      unit_price: d?.price ?? 0, line_total: (d?.price ?? 0) * it.qty,
      veg_type: d?.veg_type ?? 'veg', allergens: d ? impliedAllergens(d) : [], jain_friendly: !!d?.jain_friendly,
    };
  });
  const byPerson = new Map<string, { name: string; items: number; total: number }>();
  for (const it of items) {
    const p = byPerson.get(it.added_by) ?? { name: it.added_by, items: 0, total: 0 };
    p.items += it.qty; p.total += it.line_total;
    byPerson.set(it.added_by, p);
  }
  const subtotal = Math.round(items.reduce((s, i) => s + i.line_total, 0) * 100) / 100;
  return {
    id, status: row.status as GroupCartView['status'],
    restaurant: r ? { id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, is_open: r.is_open } : null,
    items, participants: [...byPerson.values()].sort((a, b) => a.name.localeCompare(b.name)),
    subtotal, total: subtotal, owner_name: owner?.name || 'Host', created_at: row.created_at, closed_at: row.closed_at,
  };
}

export function addGroupItem(db: Db, id: string, input: { dish_id: string; qty?: number; contributor?: string }, user?: User | null): GroupCartView {
  const row = loadRow(db, id);
  if (row.status !== 'open') throw new DomainError('GROUP_CLOSED', 'This group cart is closed — no more items can be added.', 409);
  const qty = Math.floor(Number(input.qty ?? 1));
  if (!Number.isFinite(qty) || qty < 1 || qty > 30) throw new DomainError('INVALID_QTY', 'qty must be 1–30', 400);
  const dish = getDish(db, input.dish_id);
  if (!dish) throw new DomainError('DISH_NOT_FOUND', `Dish ${input.dish_id} not found`, 404);
  const restaurant = getRestaurant(db, dish.restaurant_id)!;
  if (!restaurant.is_open) throw new DomainError('RESTAURANT_CLOSED', `${restaurant.name} is currently closed and cannot take orders.`, 409);
  if (row.restaurant_id && row.restaurant_id !== dish.restaurant_id) {
    const current = getRestaurant(db, row.restaurant_id);
    throw new DomainError('GROUP_OTHER_RESTAURANT', `This group cart is for ${current?.name ?? row.restaurant_id}. Add dishes from that restaurant only.`, 409, { restaurant_id: row.restaurant_id });
  }
  const contributor = (input.contributor ?? '').trim().slice(0, 40) || (user ? (user.name || user.email.split('@')[0] || 'Guest') : 'Guest');
  if (user) {
    // an authenticated contributor's own diet/allergen constraints are enforced too
    const verdict = checkDishForUser(user.profile, dish);
    if (!verdict.ok) throw new DomainError(verdict.code === 'ALLERGEN' ? 'ALLERGEN_CONFLICT' : 'DIET_CONFLICT', verdict.reason, 422, { dish_id: dish.id, dish_name: dish.name });
  }
  db.exec('BEGIN');
  try {
    if (!row.restaurant_id) db.prepare('UPDATE share_carts SET restaurant_id = ? WHERE id = ?').run(dish.restaurant_id, id);
    db.prepare(
      `INSERT INTO share_cart_items (share_id, dish_id, qty, added_by) VALUES (?, ?, ?, ?)
       ON CONFLICT(share_id, dish_id, added_by) DO UPDATE SET qty = MIN(qty + excluded.qty, 30)`,
    ).run(id, dish.id, qty, contributor);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return getGroupCart(db, id);
}

export function removeGroupItem(db: Db, id: string, dishId: string, contributor?: string): GroupCartView {
  const row = loadRow(db, id);
  if (row.status === 'ordered') throw new DomainError('GROUP_ORDERED', 'This group cart has already been ordered.', 409);
  if (contributor) db.prepare('DELETE FROM share_cart_items WHERE share_id = ? AND dish_id = ? AND lower(added_by) = lower(?)').run(id, dishId, contributor);
  else db.prepare('DELETE FROM share_cart_items WHERE share_id = ? AND dish_id = ?').run(id, dishId);
  const remaining = db.prepare('SELECT COUNT(*) AS n FROM share_cart_items WHERE share_id = ?').get(id) as unknown as { n: number };
  if (remaining.n === 0 && row.status === 'open') db.prepare('UPDATE share_carts SET restaurant_id = NULL WHERE id = ?').run(id);
  return getGroupCart(db, id);
}

function ownerOnly(row: ShareRow, user: User): void {
  if (row.owner_user_id !== user.id) throw new DomainError('GROUP_FORBIDDEN', 'Only the group cart owner can do this.', 403);
}

export function closeGroupCart(db: Db, id: string, user: User): GroupCartView {
  const row = loadRow(db, id);
  ownerOnly(row, user);
  if (row.status === 'open') db.prepare("UPDATE share_carts SET status = 'closed', closed_at = ? WHERE id = ?").run(nowIso(), id);
  return getGroupCart(db, id);
}

export function reopenGroupCart(db: Db, id: string, user: User): GroupCartView {
  const row = loadRow(db, id);
  ownerOnly(row, user);
  if (row.status === 'closed') db.prepare("UPDATE share_carts SET status = 'open', closed_at = NULL WHERE id = ?").run(id);
  return getGroupCart(db, id);
}

/** Owner merges the group cart into their own cart (after validation). Then preview_order → yes → place_order. */
export function mergeGroupIntoOwnerCart(db: Db, id: string, user: User): { cart: Cart; skipped: Array<{ dish_id: string; name: string; reason: string }> } {
  const row = loadRow(db, id);
  ownerOnly(row, user);
  if (row.status === 'ordered') throw new DomainError('GROUP_ORDERED', 'This group cart has already been ordered.', 409);
  const view = getGroupCart(db, id);
  if (view.items.length === 0) throw new DomainError('GROUP_EMPTY', 'The group cart is empty.', 400);
  if (!view.restaurant) throw new DomainError('GROUP_EMPTY', 'The group cart has no restaurant yet.', 400);
  if (!view.restaurant.is_open) throw new DomainError('RESTAURANT_CLOSED', `${view.restaurant.name} is currently closed and cannot take orders.`, 409);

  // Combine quantities per dish, then validate everything against the owner's profile.
  const merged = new Map<string, number>();
  for (const it of view.items) merged.set(it.dish_id, (merged.get(it.dish_id) ?? 0) + it.qty);
  const skipped: Array<{ dish_id: string; name: string; reason: string }> = [];
  const safe: Array<{ dish_id: string; qty: number }> = [];
  for (const [dishId, qty] of merged) {
    const dish = getDish(db, dishId);
    if (!dish) { skipped.push({ dish_id: dishId, name: dishId, reason: 'dish no longer exists' }); continue; }
    const verdict = checkDishForUser(user.profile, dish);
    if (!verdict.ok) { skipped.push({ dish_id: dishId, name: dish.name, reason: verdict.reason }); continue; }
    safe.push({ dish_id: dishId, qty: Math.min(qty, 30) });
  }
  if (safe.length === 0) {
    throw new DomainError('GUARDRAIL_VIOLATION', 'None of the group cart items are safe for your diet/allergens.', 422, { violations: skipped });
  }
  clearCart(db, user.id);
  for (const s of safe) addToCart(db, user, { dish_id: s.dish_id, qty: s.qty, replace: true });
  return { cart: getCart(db, user.id), skipped };
}

export function markGroupOrdered(db: Db, id: string): void {
  db.prepare("UPDATE share_carts SET status = 'ordered' WHERE id = ?").run(id);
}

export function listOwnerGroupCarts(db: Db, userId: string): GroupCartView[] {
  const rows = db.prepare('SELECT id FROM share_carts WHERE owner_user_id = ? ORDER BY created_at DESC LIMIT 10').all(userId) as unknown as Array<{ id: string }>;
  return rows.map((r) => getGroupCart(db, r.id));
}
