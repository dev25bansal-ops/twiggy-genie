import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildApp } from '../src/index.js';
import { stopSimulator } from '../src/core/orders.js';

let app: FastifyInstance;
let base: string;
let dbFile: string;

beforeAll(async () => {
  dbFile = path.join(os.tmpdir(), `twiggy-group-test-${Date.now()}.db`);
  const built = await buildApp({ dbPath: dbFile, startSim: false });
  app = built.app;
  base = await app.listen({ port: 0, host: '127.0.0.1' });
});
afterAll(async () => {
  stopSimulator();
  await app.close();
  for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) { try { fs.unlinkSync(f); } catch { /* ignore */ } }
});

async function j<T = Record<string, unknown>>(method: string, url: string, body?: unknown, token?: string): Promise<{ status: number; body: T }> {
  const res = await fetch(base + url, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as T };
}
async function evalToken(profile: Record<string, unknown>): Promise<string> {
  const r = await j<{ token: string }>('POST', '/api/eval/token', profile);
  return r.body.token;
}

describe('group orders', () => {
  it('owner creates a group cart, a friend adds items via the public link, owner merges + previews + places', async () => {
    const owner = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const created = await j<{ ok: boolean; id: string; share_path: string; group: { status: string; items: unknown[] } }>('POST', '/api/group-carts', { restaurant_id: 'R001' }, owner);
    expect(created.status).toBe(201);
    expect(created.body.id).toMatch(/^grp_/);
    expect(created.body.share_path).toBe(`/g/${created.body.id}`);
    const gid = created.body.id;

    // Public view without auth
    const pub = await j<{ ok: boolean; group: { restaurant: { name: string }; items: unknown[] } }>('GET', `/api/public/groups/${gid}`);
    expect(pub.status).toBe(200);
    expect(pub.body.group.restaurant.name).toBe('Chaat Hub 1');
    expect(pub.body.group.items).toHaveLength(0);

    // Public menu
    const menu = await j<{ ok: boolean; dishes: Array<{ id: string; name: string; veg_type: string; allergens: string[] }> }>('GET', '/api/public/menu/R001');
    expect(menu.body.dishes.length).toBe(25);
    const dosa = menu.body.dishes.find((d) => d.id === 'D0001')!;
    const idli = menu.body.dishes.find((d) => d.id === 'D0005')!;

    // Friend (no login) adds 2 dosas; another friend adds 1 idli
    const add1 = await j<{ ok: boolean; group: { items: Array<{ dish_id: string; qty: number; added_by: string }>; participants: Array<{ name: string; total: number }> } }>('POST', `/api/public/groups/${gid}/items`, { dish_id: dosa.id, qty: 2, contributor: 'Priya' });
    expect(add1.status).toBe(200);
    expect(add1.body.group.items[0]).toMatchObject({ dish_id: 'D0001', qty: 2, added_by: 'Priya' });
    const add2 = await j<{ ok: boolean; group: { items: Array<{ dish_id: string; added_by: string }>; participants: Array<{ name: string }> } }>('POST', `/api/public/groups/${gid}/items`, { dish_id: idli.id, qty: 1, contributor: 'Arjun' });
    expect(add2.body.group.participants.map((p) => p.name)).toEqual(['Arjun', 'Priya']);

    // Friend cannot add a dish from another restaurant
    const other = await j<{ ok: boolean; error_code: string }>('POST', `/api/public/groups/${gid}/items`, { dish_id: 'D0026', qty: 1, contributor: 'Priya' });
    expect(other.body.ok).toBe(false);
    expect(other.body.error_code).toBe('GROUP_OTHER_RESTAURANT');

    // Friend cannot close the cart (owner only)
    const notOwner = await j<{ ok: boolean; error_code: string }>('POST', `/api/group-carts/${gid}/close`, {}, await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' }));
    expect(notOwner.status).toBe(403);
    expect(notOwner.body.error_code).toBe('GROUP_FORBIDDEN');

    // Owner closes, merges into their cart, gets a preview, and places with the confirmation id
    const closed = await j<{ ok: boolean; group: { status: string } }>('POST', `/api/group-carts/${gid}/close`, {}, owner);
    expect(closed.body.group.status).toBe('closed');
    const afterClose = await j<{ ok: boolean; error_code: string }>('POST', `/api/public/groups/${gid}/items`, { dish_id: idli.id, qty: 1, contributor: 'Late' });
    expect(afterClose.body.error_code).toBe('GROUP_CLOSED');

    const merged = await j<{ ok: boolean; cart: { items: Array<{ dish_id: string; qty: number }>; total: number }; skipped: unknown[]; preview: { confirmation_id: string; total: number; items: Array<{ qty: number; name: string }> } }>('POST', `/api/group-carts/${gid}/merge`, {}, owner);
    expect(merged.status).toBe(200);
    expect(merged.body.cart.items).toEqual(expect.arrayContaining([expect.objectContaining({ dish_id: 'D0001', qty: 2 }), expect.objectContaining({ dish_id: 'D0005', qty: 1 })]));
    expect(merged.body.preview.confirmation_id).toMatch(/^cfm_/);
    expect(merged.body.skipped).toEqual([]);

    const placed = await j<{ ok: boolean; order: { id: string; status: string; items: Array<{ qty: number }> } }>('POST', `/api/group-carts/${gid}/place`, { confirmation_id: merged.body.preview.confirmation_id }, owner);
    expect(placed.status).toBe(200);
    expect(placed.body.order.status).toBe('PLACED');
    expect(placed.body.order.items.reduce((s, i) => s + i.qty, 0)).toBe(3);

    const done = await j<{ group: { status: string } }>('GET', `/api/public/groups/${gid}`);
    expect(done.body.group.status).toBe('ordered');
  });

  it('owner diet/allergen guardrails are applied when merging: unsafe group items are skipped', async () => {
    const owner = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const created = await j<{ id: string }>('POST', '/api/group-carts', { restaurant_id: 'R001' }, owner);
    const gid = created.body.id;
    // A non-veg friend adds a non-veg dish (allowed for the group) + a veg dish
    const addNonveg = await j<{ ok: boolean }>('POST', `/api/public/groups/${gid}/items`, { dish_id: 'D0002', qty: 1, contributor: 'Nonveg Friend' });
    expect(addNonveg.body.ok).toBe(true);
    await j('POST', `/api/public/groups/${gid}/items`, { dish_id: 'D0001', qty: 1, contributor: 'Priya' });
    const merged = await j<{ ok: boolean; cart: { items: Array<{ dish_id: string }> }; skipped: Array<{ dish_id: string; reason: string }> }>('POST', `/api/group-carts/${gid}/merge`, {}, owner);
    expect(merged.status).toBe(200);
    expect(merged.body.cart.items.map((i) => i.dish_id)).toEqual(['D0001']);
    expect(merged.body.skipped.map((s) => s.dish_id)).toEqual(['D0002']);
  });

  it('an authenticated contributor\'s own allergen is enforced when adding to the group cart', async () => {
    const owner = await evalToken({ diet: 'nonveg', allergens: [], city: 'Bengaluru' });
    const peanutUser = await evalToken({ diet: 'nonveg', allergens: ['peanut'], city: 'Bengaluru' });
    const created = await j<{ id: string }>('POST', '/api/group-carts', { restaurant_id: 'R079' }, owner);
    const gid = created.body.id;
    const menu = await j<{ dishes: Array<{ id: string; name: string }> }>('GET', '/api/public/menu/R079');
    const chikki = menu.body.dishes.find((d) => /Peanut Chikki/.test(d.name))!;
    // anonymous guest is allowed (no profile)
    const guestAdd = await j<{ ok: boolean }>('POST', `/api/public/groups/${gid}/items`, { dish_id: chikki.id, qty: 1, contributor: 'Guest' });
    expect(guestAdd.body.ok).toBe(true);
    // authenticated peanut-allergic user is blocked by their profile
    const blocked = await j<{ ok: boolean; error_code: string }>('POST', `/api/public/groups/${gid}/items`, { dish_id: chikki.id, qty: 1, contributor: 'Peanut' }, peanutUser);
    expect(blocked.status).toBe(422);
    expect(blocked.body.error_code).toBe('ALLERGEN_CONFLICT');
  });

  it('empty group cart merge is rejected; unknown group is 404', async () => {
    const owner = await evalToken({ diet: 'veg', allergens: [], city: 'Bengaluru' });
    const created = await j<{ id: string }>('POST', '/api/group-carts', {}, owner);
    const merge = await j<{ ok: boolean; error_code: string }>('POST', `/api/group-carts/${created.body.id}/merge`, {}, owner);
    expect(merge.body.error_code).toBe('GROUP_EMPTY');
    const missing = await j<{ ok: boolean; error_code: string }>('GET', '/api/public/groups/grp_nope');
    expect(missing.status).toBe(404);
    expect(missing.body.error_code).toBe('GROUP_NOT_FOUND');
  });
});
