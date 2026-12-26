import { nowIso, type getDb } from '../db/db.js';
import type { Allergen, Cart, CartItem, Diet, Dish, User } from './types.js';
import { DomainError } from './types.js';
import { getDish, getRestaurant } from './catalog.js';
import { checkDishForUser } from './geo.js';

type Db = ReturnType<typeof getDb>;

export const MAX_QTY_PER_ITEM = 30;

/** Twiggy runs free delivery on every order, so the cart total equals the food subtotal. */
export function deliveryFeeFor(_subtotal: number): number {
  return 0;
}

export function getCart(db: Db, userId: string): Cart {
  const row = db.prepare('SELECT restaurant_id FROM carts WHERE user_id = ?').get(userId) as { restaurant_id: string | null } | undefined;
  const itemRows = db.prepare(
    `SELECT ci.dish_id, ci.qty, d.name, d.restaurant_id, d.price AS unit_price, d.veg_type, d.spice_level, d.allergens, d.jain_friendly
       FROM cart_items ci JOIN dishes d ON d.id = ci.dish_id
      WHERE ci.user_id = ? ORDER BY ci.added_at, ci.dish_id`,
  ).all(userId) as Array<{ dish_id: string; qty: number; name: string; restaurant_id: string; unit_price: number; veg_type: string; spice_level: number; allergens: string; jain_friendly: number }>;
  const items: CartItem[] = itemRows.map((r) => ({
    dish_id: r.dish_id,
    name: r.name,
    restaurant_id: r.restaurant_id,
    qty: r.qty,
    unit_price: r.unit_price,
    line_total: Math.round(r.qty * r.unit_price * 100) / 100,
    veg_type: r.veg_type as CartItem['veg_type'],
    spice_level: r.spice_level,
    allergens: JSON.parse(r.allergens) as Allergen[],
    jain_friendly: !!r.jain_friendly,
  }));
  const subtotal = Math.round(items.reduce((s, i) => s + i.line_total, 0) * 100) / 100;
  const deliveryFee = deliveryFeeFor(subtotal);
  return {
    user_id: userId,
    restaurant_id: row?.restaurant_id ?? (items[0]?.restaurant_id ?? null),
    items,
    subtotal,
    delivery_fee: deliveryFee,
    total: Math.round((subtotal + deliveryFee) * 100) / 100,
  };
}

export interface AddToCartInput {
  dish_id: string;
  qty?: number;
  replace?: boolean;
}

export interface AddToCartResult {
  cart: Cart;
  added: CartItem | null;
  message: string;
}

/**
 * Add a dish to the user's cart. Hard guardrails (diet + allergens) are enforced here in code,
 * so no agent, MCP client or REST caller can bypass them.
 */
export function addToCart(db: Db, user: User, input: AddToCartInput): AddToCartResult {
  const qty = Math.floor(Number(input.qty ?? 1));
  if (!Number.isFinite(qty) || qty < 1) throw new DomainError('INVALID_QTY', 'qty must be a positive integer', 400);
  if (qty > MAX_QTY_PER_ITEM) throw new DomainError('QTY_TOO_LARGE', `qty cannot exceed ${MAX_QTY_PER_ITEM} per item`, 400);

  const dish = getDish(db, input.dish_id);
  if (!dish) throw new DomainError('DISH_NOT_FOUND', `Dish ${input.dish_id} not found`, 404);
  const restaurant = getRestaurant(db, dish.restaurant_id)!;
  if (!restaurant.is_open) throw new DomainError('RESTAURANT_CLOSED', `${restaurant.name} is currently closed and cannot take orders.`, 409);

  const verdict = checkDishForUser(user.profile, dish);
  if (!verdict.ok) {
    throw new DomainError(verdict.code === 'ALLERGEN' ? 'ALLERGEN_CONFLICT' : 'DIET_CONFLICT', verdict.reason, 422, {
      dish_id: dish.id, dish_name: dish.name, allergens: verdict.allergens ?? [], user_diet: user.profile.diet, user_allergens: user.profile.allergens,
    });
  }

  const cart = getCart(db, user.id);
  if (cart.items.length > 0 && cart.restaurant_id && cart.restaurant_id !== dish.restaurant_id) {
    if (!input.replace) {
      const current = getRestaurant(db, cart.restaurant_id);
      throw new DomainError(
        'CART_OTHER_RESTAURANT',
        `Your cart has items from ${current?.name ?? cart.restaurant_id}. Adding from ${restaurant.name} requires replace=true, which clears the current cart.`,
        409,
        { cart_restaurant_id: cart.restaurant_id, cart_restaurant_name: current?.name ?? null, new_restaurant_id: restaurant.id, new_restaurant_name: restaurant.name },
      );
    }
    db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
    db.prepare('INSERT INTO carts (user_id, restaurant_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET restaurant_id=excluded.restaurant_id, updated_at=excluded.updated_at').run(user.id, dish.restaurant_id, nowIso());
  } else if (cart.items.length === 0) {
    db.prepare('INSERT INTO carts (user_id, restaurant_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET restaurant_id=excluded.restaurant_id, updated_at=excluded.updated_at').run(user.id, dish.restaurant_id, nowIso());
  }

  db.prepare(
    `INSERT INTO cart_items (user_id, dish_id, qty, added_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, dish_id) DO UPDATE SET qty = MIN(qty + excluded.qty, ${MAX_QTY_PER_ITEM})`,
  ).run(user.id, dish.id, qty, nowIso());

  const updated = getCart(db, user.id);
  const added = updated.items.find((i) => i.dish_id === dish.id) ?? null;
  return { cart: updated, added, message: `Added ${qty} × ${dish.name} from ${restaurant.name}. Cart total is ₹${updated.total}.` };
}

export function updateCartItemQty(db: Db, userId: string, dishId: string, qty: number): Cart {
  const q = Math.floor(qty);
  if (q <= 0) return removeCartItem(db, userId, dishId);
  if (q > MAX_QTY_PER_ITEM) throw new DomainError('QTY_TOO_LARGE', `qty cannot exceed ${MAX_QTY_PER_ITEM}`, 400);
  const res = db.prepare('UPDATE cart_items SET qty = ? WHERE user_id = ? AND dish_id = ?').run(q, userId, dishId);
  if (res.changes === 0) throw new DomainError('CART_ITEM_NOT_FOUND', `Dish ${dishId} is not in the cart`, 404);
  return getCart(db, userId);
}

export function removeCartItem(db: Db, userId: string, dishId: string): Cart {
  db.prepare('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?').run(userId, dishId);
  const cart = getCart(db, userId);
  if (cart.items.length === 0) db.prepare('UPDATE carts SET restaurant_id = NULL, updated_at = ? WHERE user_id = ?').run(nowIso(), userId);
  return cart;
}

export function clearCart(db: Db, userId: string): Cart {
  db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(userId);
  db.prepare('UPDATE carts SET restaurant_id = NULL, updated_at = ? WHERE user_id = ?').run(nowIso(), userId);
  return getCart(db, userId);
}

/** Re-validate every cart line against the user's current profile (diet/allergen could have changed). */
export function validateCart(db: Db, user: User): { ok: true } | { ok: false; violations: Array<{ dish_id: string; name: string; code: string; reason: string }> } {
  const cart = getCart(db, user.id);
  const violations: Array<{ dish_id: string; name: string; code: string; reason: string }> = [];
  for (const item of cart.items) {
    const dish = getDish(db, item.dish_id);
    if (!dish) { violations.push({ dish_id: item.dish_id, name: item.name, code: 'DISH_MISSING', reason: 'Dish no longer exists' }); continue; }
    const verdict = checkDishForUser(user.profile, dish);
    if (!verdict.ok) violations.push({ dish_id: item.dish_id, name: item.name, code: verdict.code, reason: verdict.reason });
  }
  return violations.length ? { ok: false, violations } : { ok: true };
}
