import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { getDb } from '../db/db.js';
import { DomainError, type User } from '../core/types.js';
import {
  authenticate, createUser, findUserByEmail, geocodeCity, getUser, issueToken, signJwt, updateProfile,
} from '../core/auth.js';
import { addToCart, clearCart, getCart, removeCartItem, updateCartItemQty } from '../core/cart.js';
import {
  cancelOrder, listOrders, placeOrder, previewOrder, trackOrder, tickSimulator,
} from '../core/orders.js';
import {
  getMenu, listCities, listCuisines, resolveUserPoint, searchDishes, searchRestaurants,
} from '../core/catalog.js';
import { createToolHandlers } from '../core/tools.js';
import { sanitizeUntrustedText, containsInjection } from '../core/sanitize.js';
import bcrypt from 'bcryptjs';

type Db = ReturnType<typeof getDb>;

function sendError(reply: FastifyReply, e: unknown) {
  if (e instanceof DomainError) {
    return reply.code(e.status).send({ ok: false, error_code: e.code, message: e.message, ...(e.details ?? {}) });
  }
  throw e;
}

export function registerApiRoutes(app: FastifyInstance, db: Db): void {
  const tools = createToolHandlers(db);

  // Resolve the authenticated user for REST calls: Bearer API token or JWT, or a signed cookie
  const authHook = async (req: FastifyRequest, reply: FastifyReply): Promise<User | null> => {
    const auth = req.headers.authorization;
    const cookie = (req as FastifyRequest & { cookies?: Record<string, string> }).cookies?.twiggy_token;
    const user = authenticate(db, auth ?? (cookie ? `Bearer ${cookie}` : undefined));
    if (!user && !auth) {
      reply.code(401).send({ ok: false, error_code: 'UNAUTHENTICATED', message: 'Sign in or pass a bearer token.' });
      return null;
    }
    if (!user) {
      reply.code(401).send({ ok: false, error_code: 'UNAUTHENTICATED', message: 'Invalid or expired token.' });
      return null;
    }
    return user;
  };

  // ---------- Health ----------
  app.get('/api/health', async () => ({ ok: true, service: 'twiggy', time: new Date().toISOString() }));

  // ---------- Auth (M1) ----------
  app.post('/api/auth/signup', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
    const password = typeof b.password === 'string' ? b.password : '';
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return reply.code(400).send({ ok: false, error_code: 'INVALID_EMAIL', message: 'A valid email is required.' });
    if (password.length < 6) return reply.code(400).send({ ok: false, error_code: 'WEAK_PASSWORD', message: 'Password must be at least 6 characters.' });
    if (findUserByEmail(db, email)) return reply.code(409).send({ ok: false, error_code: 'EMAIL_TAKEN', message: 'An account with this email already exists.' });
    const user = createUser(db, {
      email, password, name: typeof b.name === 'string' ? b.name : '', diet: b.diet as string | undefined, allergens: b.allergens,
      city: typeof b.city === 'string' ? b.city : undefined, address: (b.address as never) ?? null, budget: typeof b.budget === 'number' ? b.budget : null,
    });
    const token = signJwt(user.id);
    const apiToken = issueToken(db, user.id, { label: 'signup' });
    return reply.code(201).send({ ok: true, token, api_token: apiToken, user });
  });

  app.post('/api/auth/login', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
    const row = findUserByEmail(db, email);
    if (!row || !row.password_hash || !bcrypt.compareSync(String(b.password ?? ''), row.password_hash)) {
      return reply.code(401).send({ ok: false, error_code: 'BAD_CREDENTIALS', message: 'Incorrect email or password.' });
    }
    const user = getUser(db, row.id)!;
    const token = signJwt(user.id);
    const apiToken = issueToken(db, user.id, { label: 'login' });
    return { ok: true, token, api_token: apiToken, user };
  });

  app.get('/api/auth/me', async (req, reply) => {
    const user = await authHook(req, reply);
    if (!user) return;
    return { ok: true, user };
  });

  app.get('/api/me', async (req, reply) => {
    const user = await authHook(req, reply);
    if (!user) return;
    return { ok: true, user, cities: listCities(db), cuisines: listCuisines(db) };
  });

  app.patch('/api/me/profile', async (req, reply) => {
    const user = await authHook(req, reply);
    if (!user) return;
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const updated = updateProfile(db, user.id, {
        diet: b.diet, allergens: b.allergens, city: typeof b.city === 'string' ? b.city : undefined,
        address: b.address === undefined ? undefined : (b.address as never), budget: b.budget === undefined ? undefined : (b.budget === null ? null : Number(b.budget)), name: typeof b.name === 'string' ? b.name : undefined,
      });
      return { ok: true, user: updated };
    } catch (e) { return sendError(reply, e); }
  });

  /** Issue a new API bearer token for the signed-in user (for MCP clients). */
  app.post('/api/tokens', async (req, reply) => {
    const user = await authHook(req, reply);
    if (!user) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    const token = issueToken(db, user.id, { label: typeof b.label === 'string' ? b.label : 'mcp' });
    return reply.code(201).send({ ok: true, token });
  });

  // ---------- Required contract: eval token ----------
  app.post('/api/eval/token', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const diet = typeof b.diet === 'string' ? b.diet : 'veg';
    const allergens = Array.isArray(b.allergens) ? b.allergens : [];
    const city = typeof b.city === 'string' ? b.city : 'Bengaluru';
    const budget = typeof b.budget === 'number' ? b.budget : null;
    const user = createUser(db, {
      name: 'Eval User', diet, allergens, city, budget, is_eval: true,
      address: { label: 'Home', line1: `${city} test address`, city, ...geocodeCity(city) },
    });
    const token = issueToken(db, user.id, { label: 'eval', ttlMs: 24 * 60 * 60 * 1000 });
    return reply.code(201).send({ token, user_id: user.id, profile: user.profile });
  });

  // ---------- Catalog ----------
  app.get('/api/restaurants', async (req) => {
    const q = req.query as Record<string, string | undefined>;
    const auth = authenticate(db, req.headers.authorization);
    const point = resolveUserPoint(db, auth, { lat: q.lat ? Number(q.lat) : undefined, lng: q.lng ? Number(q.lng) : undefined, city: q.city });
    const results = searchRestaurants(db, {
      city: q.city, cuisine: q.cuisine, query: q.q, min_rating: q.min_rating ? Number(q.min_rating) : undefined,
      max_price: q.max_price ? Number(q.max_price) : undefined, max_eta: q.max_eta ? Number(q.max_eta) : undefined,
      open_now: q.open_now === 'true' ? true : undefined, veg_only: q.veg === 'true' ? true : undefined,
      jain: q.jain === 'true' ? true : undefined, limit: q.limit ? Number(q.limit) : 20,
    }, point, auth ? { diet: auth.profile.diet, allergens: auth.profile.allergens } : null);
    return { ok: true, count: results.length, restaurants: results.map((r) => ({ ...r, description: sanitizeUntrustedText(r.description, ''), eta_minutes: r.min_eta_minutes })) };
  });

  app.get('/api/restaurants/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = req.query as Record<string, string | undefined>;
    const auth = authenticate(db, req.headers.authorization);
    const point = resolveUserPoint(db, auth, { city: q.city });
    try {
      const menu = getMenu(db, id, point, { diet: auth?.profile.diet, allergens: auth?.profile.allergens, only_safe: q.only_safe === 'true' });
      return {
        ok: true, restaurant: { ...menu.restaurant, description: sanitizeUntrustedText(menu.restaurant.description, ''), description_untrusted: containsInjection(menu.restaurant.description) },
        distance_km: menu.distance_km, dishes: menu.dishes,
      };
    } catch (e) { return sendError(reply, e); }
  });

  app.get('/api/dishes', async (req) => {
    const q = req.query as Record<string, string | undefined>;
    const auth = authenticate(db, req.headers.authorization);
    const point = resolveUserPoint(db, auth, { city: q.city });
    const results = searchDishes(db, {
      query: q.q, cuisine: q.cuisine, max_price: q.max_price ? Number(q.max_price) : undefined, min_spice: q.min_spice ? Number(q.min_spice) : undefined,
      max_spice: q.max_spice ? Number(q.max_spice) : undefined, max_eta_minutes: q.max_eta ? Number(q.max_eta) : undefined,
      veg_type: q.veg_type as never, jain: q.jain === 'true' ? true : undefined, limit: q.limit ? Number(q.limit) : 20,
    }, point, auth ? { diet: auth.profile.diet, allergens: auth.profile.allergens } : null);
    return { ok: true, count: results.length, dishes: results };
  });

  app.get('/api/cities', async () => ({ ok: true, cities: listCities(db), cuisines: listCuisines(db) }));

  // ---------- Cart (REST mirrors the MCP tools) ----------
  app.get('/api/cart', async (req, reply) => {
    const user = await authHook(req, reply); if (!user) return;
    return tools.view_cart(user);
  });

  app.post('/api/cart/items', async (req, reply) => {
    const user = await authHook(req, reply); if (!user) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    try {
      const res = addToCart(db, user, { dish_id: String(b.dish_id ?? ''), qty: b.qty === undefined ? 1 : Number(b.qty), replace: !!b.replace });
      return { ok: true, message: res.message, added: res.added, cart: res.cart };
    } catch (e) { return sendError(reply, e); }
  });

  app.patch('/api/cart/items/:dishId', async (req, reply) => {
    const user = await authHook(req, reply); if (!user) return;
    const { dishId } = req.params as { dishId: string };
    const b = (req.body ?? {}) as Record<string, unknown>;
    try {
      const qty = Number(b.qty);
      return { ok: true, cart: qty <= 0 ? removeCartItem(db, user.id, dishId) : updateCartItemQty(db, user.id, dishId, qty) };
    } catch (e) { return sendError(reply, e); }
  });

  app.delete('/api/cart/items/:dishId', async (req, reply) => {
    const user = await authHook(req, reply); if (!user) return;
    const { dishId } = req.params as { dishId: string };
    return { ok: true, cart: removeCartItem(db, user.id, dishId) };
  });

  app.delete('/api/cart', async (req, reply) => {
    const user = await authHook(req, reply); if (!user) return;
    return { ok: true, cart: clearCart(db, user.id) };
  });

  // ---------- Orders ----------
  app.post('/api/orders/preview', async (req, reply) => {
    const user = await authHook(req, reply); if (!user) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    try { return tools.preview_order(user, { address: b.address as never }); } catch (e) { return sendError(reply, e); }
  });

  app.post('/api/orders', async (req, reply) => {
    const user = await authHook(req, reply); if (!user) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    try { return tools.place_order(user, { confirmation_id: String(b.confirmation_id ?? '') }); } catch (e) { return sendError(reply, e); }
  });

  app.get('/api/orders', async (req, reply) => {
    const user = await authHook(req, reply); if (!user) return;
    return { ok: true, orders: listOrders(db, user.id) };
  });

  app.get('/api/orders/:id', async (req, reply) => {
    const user = await authHook(req, reply); if (!user) return;
    const { id } = req.params as { id: string };
    try {
      const order = trackOrder(db, user, id);
      const { user_id: _u, ...safe } = order;
      return { ok: true, order: safe };
    } catch (e) { return sendError(reply, e); }
  });

  app.post('/api/orders/:id/cancel', async (req, reply) => {
    const user = await authHook(req, reply); if (!user) return;
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as Record<string, unknown>;
    try {
      const order = cancelOrder(db, user, id, typeof b.reason === 'string' ? b.reason : undefined);
      const { user_id: _u, ...safe } = order;
      return { ok: true, order: safe };
    } catch (e) { return sendError(reply, e); }
  });

  // ---------- Simulator control (for tests/demos) ----------
  app.post('/api/simulator/tick', async () => ({ ok: true, transitions: tickSimulator(db) }));
  app.post('/api/simulator/reset', async () => ({ ok: true, note: 'no-op; the simulator is deterministic by time' }));
}
