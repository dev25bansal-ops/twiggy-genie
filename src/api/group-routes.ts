import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { getDb } from '../db/db.js';
import { authenticate } from '../core/auth.js';
import { DomainError, type User } from '../core/types.js';
import {
  addGroupItem, closeGroupCart, createGroupCart, getGroupCart, listOwnerGroupCarts, markGroupOrdered,
  mergeGroupIntoOwnerCart, removeGroupItem, reopenGroupCart,
} from '../core/group.js';
import { getMenu, resolveUserPoint } from '../core/catalog.js';
import { sanitizeUntrustedText } from '../core/sanitize.js';
import { placeOrder, previewOrder } from '../core/orders.js';

type Db = ReturnType<typeof getDb>;

function err(reply: FastifyReply, e: unknown) {
  if (e instanceof DomainError) return reply.code(e.status).send({ ok: false, error_code: e.code, message: e.message, ...(e.details ?? {}) });
  throw e;
}

export function registerGroupRoutes(app: FastifyInstance, db: Db): void {
  const userOf = (req: FastifyRequest): User | null => {
    const auth = req.headers.authorization;
    const cookie = (req as unknown as { cookies?: Record<string, string> }).cookies?.twiggy_token;
    const q = (req.query as Record<string, string | undefined>).token;
    return authenticate(db, auth ?? (cookie ? `Bearer ${cookie}` : q ? `Bearer ${q}` : undefined));
  };
  const requireUser = (req: FastifyRequest, reply: FastifyReply): User | null => {
    const u = userOf(req);
    if (!u) { reply.code(401).send({ ok: false, error_code: 'UNAUTHENTICATED', message: 'Sign in or pass a bearer token.' }); return null; }
    return u;
  };

  // ---------- owner (authenticated) ----------
  app.post('/api/group-carts', async (req, reply) => {
    const user = requireUser(req, reply); if (!user) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    try {
      const res = createGroupCart(db, user, typeof b.restaurant_id === 'string' ? b.restaurant_id : undefined);
      return reply.code(201).send({ ok: true, ...res, group: getGroupCart(db, res.id) });
    } catch (e) { return err(reply, e); }
  });

  app.get('/api/group-carts', async (req, reply) => {
    const user = requireUser(req, reply); if (!user) return;
    return { ok: true, groups: listOwnerGroupCarts(db, user.id) };
  });

  app.get('/api/group-carts/:id', async (req, reply) => {
    const user = requireUser(req, reply); if (!user) return;
    try { return { ok: true, group: getGroupCart(db, (req.params as { id: string }).id) }; } catch (e) { return err(reply, e); }
  });

  app.post('/api/group-carts/:id/items', async (req, reply) => {
    const user = requireUser(req, reply); if (!user) return;
    const b = (req.body ?? {}) as Record<string, unknown>;
    try {
      const g = addGroupItem(db, (req.params as { id: string }).id, { dish_id: String(b.dish_id ?? ''), qty: b.qty === undefined ? 1 : Number(b.qty), contributor: typeof b.contributor === 'string' ? b.contributor : (user.name || user.email.split('@')[0] || 'Host') }, user);
      return { ok: true, group: g };
    } catch (e) { return err(reply, e); }
  });

  app.delete('/api/group-carts/:id/items/:dishId', async (req, reply) => {
    const user = requireUser(req, reply); if (!user) return;
    const p = req.params as { id: string; dishId: string };
    const q = req.query as { contributor?: string };
    try { return { ok: true, group: removeGroupItem(db, p.id, p.dishId, q.contributor) }; } catch (e) { return err(reply, e); }
  });

  app.post('/api/group-carts/:id/close', async (req, reply) => {
    const user = requireUser(req, reply); if (!user) return;
    try { return { ok: true, group: closeGroupCart(db, (req.params as { id: string }).id, user) }; } catch (e) { return err(reply, e); }
  });

  app.post('/api/group-carts/:id/reopen', async (req, reply) => {
    const user = requireUser(req, reply); if (!user) return;
    try { return { ok: true, group: reopenGroupCart(db, (req.params as { id: string }).id, user) }; } catch (e) { return err(reply, e); }
  });

  /** Merge the shared cart into the owner's cart, preview it, then place with the returned confirmation id. */
  app.post('/api/group-carts/:id/merge', async (req, reply) => {
    const user = requireUser(req, reply); if (!user) return;
    try {
      const res = mergeGroupIntoOwnerCart(db, (req.params as { id: string }).id, user);
      const preview = previewOrder(db, user, {});
      return { ok: true, cart: res.cart, skipped: res.skipped, preview };
    } catch (e) { return err(reply, e); }
  });

  app.post('/api/group-carts/:id/place', async (req, reply) => {
    const user = requireUser(req, reply); if (!user) return;
    try {
      const b = (req.body ?? {}) as Record<string, unknown>;
      const order = placeOrder(db, user, String(b.confirmation_id ?? ''));
      markGroupOrdered(db, (req.params as { id: string }).id);
      return { ok: true, order };
    } catch (e) { return err(reply, e); }
  });

  // ---------- public (share link — no login required) ----------
  app.get('/api/public/groups/:id', async (req, reply) => {
    try { return { ok: true, group: getGroupCart(db, (req.params as { id: string }).id) }; } catch (e) { return err(reply, e); }
  });

  app.post('/api/public/groups/:id/items', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    try {
      const g = addGroupItem(db, (req.params as { id: string }).id, { dish_id: String(b.dish_id ?? ''), qty: b.qty === undefined ? 1 : Number(b.qty), contributor: typeof b.contributor === 'string' ? b.contributor : 'Guest' }, userOf(req));
      return { ok: true, group: g };
    } catch (e) { return err(reply, e); }
  });

  app.delete('/api/public/groups/:id/items/:dishId', async (req, reply) => {
    const p = req.params as { id: string; dishId: string };
    const q = req.query as { contributor?: string };
    try { return { ok: true, group: removeGroupItem(db, p.id, p.dishId, q.contributor) }; } catch (e) { return err(reply, e); }
  });

  /** Menu for the group page: dishes of the group's restaurant (or a restaurant id when starting one). */
  app.get('/api/public/menu/:restaurantId', async (req, reply) => {
    const { restaurantId } = req.params as { restaurantId: string };
    const q = req.query as { city?: string };
    try {
      const menu = getMenu(db, restaurantId, resolveUserPoint(db, null, { city: q.city }));
      return {
        ok: true,
        restaurant: { ...menu.restaurant, description: sanitizeUntrustedText(menu.restaurant.description, '') },
        dishes: menu.dishes.map((d) => ({ id: d.id, name: d.name, veg_type: d.veg_type, jain_friendly: d.jain_friendly, spice_level: d.spice_level, allergens: d.allergens, price: d.price, rating: d.rating, eta_minutes: d.eta_minutes })),
      };
    } catch (e) { return err(reply, e); }
  });
}
