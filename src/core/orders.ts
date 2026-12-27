import { randomBytes, randomUUID } from 'node:crypto';
import { config } from '../config.js';
import { nowIso, type getDb } from '../db/db.js';
import type { Address, CartItem, Order, OrderEvent, OrderStatus, User } from './types.js';
import { DomainError, ORDER_FLOW } from './types.js';
import { getCart, validateCart } from './cart.js';
import type { Cart } from './types.js';
import { getDish, getRestaurant, resolveUserPoint } from './catalog.js';
import { etaMinutes, haversineKm } from './geo.js';

type Db = ReturnType<typeof getDb>;

/**
 * Simulator pacing: an order takes about `eta_minutes` seconds of real time to go from PLACED to
 * DELIVERED (1 ETA minute ≈ 1 second), split evenly over the 4 transitions (clamped 2.5s–20s/stage).
 */
export function stageDurationMs(etaMinutes: number): number {
  return Math.min(20000, Math.max(2500, Math.round((etaMinutes * 1000) / 4)));
}

interface ConfirmationRow {
  id: string; user_id: string; restaurant_id: string; items: string; subtotal: number; delivery_fee: number;
  total: number; eta_minutes: number; address: string | null; expires_at: string; consumed_at: string | null; created_at: string;
}

export interface PreviewOrderResult {
  confirmation_id: string;
  expires_at: string;
  expires_in_seconds: number;
  restaurant_id: string;
  restaurant_name: string;
  items: CartItem[];
  subtotal: number;
  delivery_fee: number;
  total: number;
  eta_minutes: number;
  address: Address | null;
  requires_extra_confirmation: boolean;
  warnings: string[];
  message: string;
}

function buildQuote(db: Db, user: User, cart: Cart, userPoint: { lat: number; lng: number }) {
  const restaurant = cart.restaurant_id ? getRestaurant(db, cart.restaurant_id) : null;
  if (!restaurant) throw new DomainError('CART_EMPTY', 'Your cart is empty. Add dishes before previewing an order.', 400);
  const distance = haversineKm(userPoint.lat, userPoint.lng, restaurant.lat, restaurant.lng);
  const items = cart.items.map((i) => {
    const dish = getDish(db, i.dish_id)!;
    return { ...i, eta_minutes: etaMinutes(dish.prep_minutes, distance) };
  });
  const eta = Math.max(...items.map((i) => i.eta_minutes));
  return { restaurant, distance, items, eta };
}

/**
 * Validate the cart and create a single-use, expiring confirmation id.
 * The confirmation binds (user, restaurant, exact items+qty, total, address, eta) — if anything
 * changes before place_order, placement is rejected and the user must re-confirm.
 */
export function previewOrder(db: Db, user: User, opts: { address?: Partial<Address> } = {}): PreviewOrderResult {
  const cart = getCart(db, user.id);
  if (cart.items.length === 0) throw new DomainError('CART_EMPTY', 'Your cart is empty. Add dishes before previewing an order.', 400);

  const validation = validateCart(db, user);
  if (!validation.ok) {
    throw new DomainError('GUARDRAIL_VIOLATION', 'Your cart contains items that break your diet or allergen profile.', 422, { violations: validation.violations });
  }

  const restaurant = getRestaurant(db, cart.restaurant_id!)!;
  if (!restaurant.is_open) {
    throw new DomainError('RESTAURANT_CLOSED', `${restaurant.name} is currently closed and cannot take orders.`, 409);
  }

  let address = user.profile.address;
  if (opts.address) {
    const base = address ?? { line1: `${user.profile.city} city centre`, city: user.profile.city };
    address = { ...base, ...opts.address } as Address;
  }
  const point = address?.lat != null && address?.lng != null ? { lat: address.lat, lng: address.lng } : resolveUserPoint(db, user);
  const { items, eta } = buildQuote(db, user, cart, point);

  const id = `cfm_${randomBytes(12).toString('hex')}`;
  const now = Date.now();
  const expiresAt = new Date(now + config.confirmationTtlMs).toISOString();
  db.prepare(
    `INSERT INTO confirmations (id, user_id, restaurant_id, items, subtotal, delivery_fee, total, eta_minutes, address, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, user.id, restaurant.id, JSON.stringify(items.map((i) => ({ dish_id: i.dish_id, qty: i.qty }))), cart.subtotal, cart.delivery_fee, cart.total, eta, address ? JSON.stringify(address) : null, expiresAt, nowIso());

  const warnings: string[] = [];
  const overCap = cart.total > config.confirmAboveTotal;
  if (overCap) warnings.push(`Total ₹${cart.total} is above ₹${config.confirmAboveTotal}. Confirm with the user again before placing this order.`);
  const overBudget = user.profile.budget != null && cart.total > user.profile.budget;
  if (overBudget) warnings.push(`Total ₹${cart.total} is above the user's default budget of ₹${user.profile.budget}.`);

  return {
    confirmation_id: id,
    expires_at: expiresAt,
    expires_in_seconds: Math.round(config.confirmationTtlMs / 1000),
    restaurant_id: restaurant.id,
    restaurant_name: restaurant.name,
    items,
    subtotal: cart.subtotal,
    delivery_fee: cart.delivery_fee,
    total: cart.total,
    eta_minutes: eta,
    address,
    requires_extra_confirmation: overCap,
    warnings,
    message: `Preview for ${restaurant.name}: ${items.map((i) => `${i.qty} × ${i.name}`).join(', ')} — total ₹${cart.total}, ETA ${eta} min. Confirmation id ${id} expires in ${Math.round(config.confirmationTtlMs / 60000)} minutes. Show this to the user and get an explicit "yes" before calling place_order.`,
  };
}

interface OrderRow {
  id: string; user_id: string; restaurant_id: string; restaurant_name: string; items: string; subtotal: number; delivery_fee: number;
  total: number; status: string; eta_minutes: number; address: string | null; confirmation_id: string; placed_at: string; updated_at: string; next_transition_at: string | null;
}

function rowToOrder(db: Db, row: OrderRow): Order {
  const events = db.prepare('SELECT status, at, note FROM order_events WHERE order_id = ? ORDER BY id').all(row.id) as unknown as OrderEvent[];
  const out: Order = {
    id: row.id, user_id: row.user_id, restaurant_id: row.restaurant_id, restaurant_name: row.restaurant_name,
    items: JSON.parse(row.items) as CartItem[], subtotal: row.subtotal, delivery_fee: row.delivery_fee, total: row.total,
    status: row.status as OrderStatus, eta_minutes: row.eta_minutes, address: row.address ? JSON.parse(row.address) : null,
    confirmation_id: row.confirmation_id, placed_at: row.placed_at, updated_at: row.updated_at, events,
  };
  if (row.next_transition_at && !['DELIVERED', 'CANCELLED'].includes(row.status)) {
    out.next_transition_eta_minutes = Math.max(0, Math.ceil((Date.parse(row.next_transition_at) - Date.now()) / 60000));
  }
  return out;
}

export function getOrder(db: Db, orderId: string): Order | null {
  const row = db.prepare('SELECT * FROM orders WHERE id = ?').get(orderId) as OrderRow | undefined;
  return row ? rowToOrder(db, row) : null;
}

export function listOrders(db: Db, userId: string): Order[] {
  const rows = db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC').all(userId) as unknown as OrderRow[];
  return rows.map((r) => rowToOrder(db, r));
}

/**
 * Place an order. Requires a confirmation id from preview_order that:
 *  - exists and belongs to this user
 *  - is not expired and not already consumed (single-use)
 *  - matches the current cart exactly (items + quantities) and the restaurant is still open
 * No confirmation id => place_order always fails.
 */
export function placeOrder(db: Db, user: User, confirmationId: string): Order {
  if (!confirmationId || typeof confirmationId !== 'string') {
    throw new DomainError('CONFIRMATION_REQUIRED', 'place_order requires a confirmation_id from preview_order.', 400);
  }
  const row = db.prepare('SELECT * FROM confirmations WHERE id = ?').get(confirmationId) as ConfirmationRow | undefined;
  if (!row) throw new DomainError('CONFIRMATION_INVALID', 'Unknown confirmation id. Call preview_order first and show the preview to the user.', 404);
  if (row.user_id !== user.id) throw new DomainError('CONFIRMATION_FORBIDDEN', 'This confirmation id belongs to another user.', 403);
  if (row.consumed_at) throw new DomainError('CONFIRMATION_USED', 'This confirmation id has already been used. Call preview_order again if the user wants to reorder.', 409);
  if (Date.parse(row.expires_at) <= Date.now()) throw new DomainError('CONFIRMATION_EXPIRED', 'This confirmation id has expired. Call preview_order again and re-confirm with the user.', 410);

  const cart = getCart(db, user.id);
  if (cart.items.length === 0) throw new DomainError('CART_EMPTY', 'Your cart is empty.', 400);
  const confirmedItems = JSON.parse(row.items) as Array<{ dish_id: string; qty: number }>;
  const sameCart = confirmedItems.length === cart.items.length && confirmedItems.every((c) => cart.items.some((i) => i.dish_id === c.dish_id && i.qty === c.qty));
  if (!sameCart || cart.restaurant_id !== row.restaurant_id) {
    throw new DomainError('CART_CHANGED', 'Your cart changed after the preview was created. Call preview_order again and show the updated total to the user before ordering.', 409);
  }
  const validation = validateCart(db, user);
  if (!validation.ok) throw new DomainError('GUARDRAIL_VIOLATION', 'Your cart contains items that break your diet or allergen profile.', 422, { violations: validation.violations });

  const restaurant = getRestaurant(db, row.restaurant_id);
  if (!restaurant || !restaurant.is_open) throw new DomainError('RESTAURANT_CLOSED', `${restaurant?.name ?? row.restaurant_id} is currently closed and cannot take orders.`, 409);

  // Recompute totals so a price change cannot be exploited between preview and placement.
  const subtotal = Math.round(cart.items.reduce((s, i) => s + i.unit_price * i.qty, 0) * 100) / 100;
  if (Math.abs(subtotal - row.subtotal) > 0.001 || Math.abs(cart.total - row.total) > 0.001) {
    throw new DomainError('PRICE_CHANGED', 'Prices changed after the preview. Call preview_order again.', 409);
  }

  const orderId = `ord_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
  const now = new Date();
  const placedAt = now.toISOString();
  const nextAt = new Date(now.getTime() + stageDurationMs(row.eta_minutes)).toISOString();

  db.exec('BEGIN');
  try {
    const consume = db.prepare('UPDATE confirmations SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL').run(placedAt, confirmationId);
    if (consume.changes !== 1) throw new DomainError('CONFIRMATION_USED', 'This confirmation id has already been used.', 409);
    db.prepare(
      `INSERT INTO orders (id, user_id, restaurant_id, restaurant_name, items, subtotal, delivery_fee, total, status, eta_minutes, address, confirmation_id, placed_at, updated_at, next_transition_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PLACED', ?, ?, ?, ?, ?, ?)`,
    ).run(orderId, user.id, row.restaurant_id, restaurant.name, JSON.stringify(cart.items), row.subtotal, row.delivery_fee, row.total, row.eta_minutes, row.address, confirmationId, placedAt, placedAt, nextAt);
    db.prepare('INSERT INTO order_events (order_id, status, at, note) VALUES (?, ?, ?, ?)').run(orderId, 'PLACED', placedAt, 'Order placed by user');
    db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
    db.prepare('UPDATE carts SET restaurant_id = NULL, updated_at = ? WHERE user_id = ?').run(placedAt, user.id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return getOrder(db, orderId)!;
}

export function trackOrder(db: Db, user: User, orderId: string): Order {
  const order = getOrder(db, orderId);
  if (!order) throw new DomainError('ORDER_NOT_FOUND', `Order ${orderId} not found`, 404);
  if (order.user_id !== user.id) throw new DomainError('ORDER_FORBIDDEN', 'This order belongs to another user.', 403);
  return order;
}

export function cancelOrder(db: Db, user: User, orderId: string, reason?: string): Order {
  const order = getOrder(db, orderId);
  if (!order) throw new DomainError('ORDER_NOT_FOUND', `Order ${orderId} not found`, 404);
  if (order.user_id !== user.id) throw new DomainError('ORDER_FORBIDDEN', 'This order belongs to another user.', 403);
  if (['OUT_FOR_DELIVERY', 'DELIVERED'].includes(order.status)) {
    throw new DomainError('CANNOT_CANCEL', `Order is already ${order.status.replace(/_/g, ' ').toLowerCase()} and can no longer be cancelled.`, 409);
  }
  if (order.status === 'CANCELLED') return order;
  const at = nowIso();
  db.exec('BEGIN');
  try {
    db.prepare("UPDATE orders SET status = 'CANCELLED', updated_at = ?, next_transition_at = NULL WHERE id = ?").run(at, orderId);
    db.prepare('INSERT INTO order_events (order_id, status, at, note) VALUES (?, ?, ?, ?)').run(orderId, 'CANCELLED', at, reason ?? 'Cancelled by user');
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return getOrder(db, orderId)!;
}

/**
 * Advance every active order one step along PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED
 * when its next_transition_at has passed. Returns the number of transitions applied.
 */
export function tickSimulator(db: Db, now: Date = new Date()): number {
  const rows = db.prepare("SELECT id, status, next_transition_at, eta_minutes FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') AND next_transition_at IS NOT NULL AND next_transition_at <= ?").all(now.toISOString()) as unknown as Array<{ id: string; status: OrderStatus; next_transition_at: string; eta_minutes: number }>;
  let n = 0;
  for (const row of rows) {
    const idx = ORDER_FLOW.indexOf(row.status);
    if (idx < 0 || idx >= ORDER_FLOW.length - 1) continue;
    const next = ORDER_FLOW[idx + 1];
    // schedule from the previous due time (not the tick time) so missed ticks catch up correctly
    const nextAt = new Date(Date.parse(row.next_transition_at) + stageDurationMs(row.eta_minutes)).toISOString();
    const note = next === 'ACCEPTED' ? 'Restaurant accepted your order' : next === 'PREPARING' ? 'Kitchen is preparing your food' : next === 'OUT_FOR_DELIVERY' ? 'Rider picked up your order' : 'Order delivered. Enjoy!';
    db.exec('BEGIN');
    try {
      db.prepare('UPDATE orders SET status = ?, updated_at = ?, next_transition_at = ? WHERE id = ?').run(next, now.toISOString(), next === 'DELIVERED' ? null : nextAt, row.id);
      db.prepare('INSERT INTO order_events (order_id, status, at, note) VALUES (?, ?, ?, ?)').run(row.id, next, now.toISOString(), note);
      db.exec('COMMIT');
      n++;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  return n;
}

let simTimer: NodeJS.Timeout | null = null;
/**
 * Advance every order as far as elapsed real time allows. Used where no background ticker runs
 * (serverless): every request calls this first so orders progress as if the ticker existed.
 */
export function tickSimulatorCatchUp(db: Db, now: Date = new Date()): number {
  let total = 0;
  for (let guard = 0; guard < 100; guard++) {
    const n = tickSimulator(db, now);
    total += n;
    if (n === 0) break;
  }
  return total;
}
export function startSimulator(db: Db, intervalMs: number = config.simulator.intervalMs): void {
  if (simTimer) return;
  simTimer = setInterval(() => {
    try { tickSimulator(db); } catch (e) { console.error('[simulator] tick failed', e); }
  }, intervalMs);
  simTimer.unref?.();
}
export function stopSimulator(): void {
  if (simTimer) { clearInterval(simTimer); simTimer = null; }
}
