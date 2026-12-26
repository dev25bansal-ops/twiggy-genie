import { createHash, randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { nowIso, type getDb } from '../db/db.js';
import type { Address, Allergen, Diet, User, UserProfile } from '../core/types.js';
import { ALLERGENS, DIETS, DomainError } from '../core/types.js';

type Db = ReturnType<typeof getDb>;

interface UserRow {
  id: string;
  email: string | null;
  name: string;
  password_hash: string | null;
  diet: string;
  allergens: string;
  city: string;
  address: string | null;
  budget: number | null;
  is_eval: number;
  created_at: string;
}

/** API tokens are high-entropy random strings, so a fast SHA-256 lookup hash is appropriate. */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function rowToUser(row: UserRow): User {
  return {
    id: row.id,
    email: row.email ?? '',
    name: row.name,
    profile: {
      diet: row.diet as Diet,
      allergens: JSON.parse(row.allergens) as Allergen[],
      city: row.city,
      address: row.address ? (JSON.parse(row.address) as Address) : null,
      budget: row.budget,
    },
    createdAt: row.created_at,
  };
}

export function normalizeAllergens(input: unknown): Allergen[] {
  if (!Array.isArray(input)) return [];
  const out = new Set<Allergen>();
  for (const a of input) {
    if (typeof a !== 'string') continue;
    const norm = a.trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/^tree_?nuts?$/, 'tree_nut').replace(/^nuts?$/, 'tree_nut')
      .replace(/^milk$|^lactose$/, 'dairy').replace(/^nuts$/, 'tree_nut').replace(/^sesame$/, 'sesame') as Allergen;
    if (ALLERGENS.includes(norm)) out.add(norm);
  }
  return [...out];
}

export function normalizeDiet(input: unknown, fallback: Diet = 'veg'): Diet {
  if (typeof input === 'string') {
    const d = input.trim().toLowerCase().replace(/[^a-z]/g, '');
    if (d === 'veg' || d === 'vegetarian') return 'veg';
    if (d === 'jain') return 'jain';
    if (d === 'eggetarian' || d === 'egg' || d === 'eggetarian_only') return 'eggetarian';
    if (d === 'nonveg' || d === 'nonvegetarian' || d === 'non_veg' || d === 'meat') return 'nonveg';
  }
  return fallback;
}

export function geocodeCity(city: string): { lat: number; lng: number } {
  const c: Record<string, [number, number]> = {
    bengaluru: [12.9716, 77.5946], bangalore: [12.9716, 77.5946],
    mumbai: [19.076, 72.8777], delhi: [28.6139, 77.209], newdelhi: [28.6139, 77.209],
    hyderabad: [17.385, 78.4867], chennai: [13.0827, 80.2707], pune: [18.5204, 73.8567],
  };
  const k = city.trim().toLowerCase().replace(/[^a-z]/g, '');
  const hit = c[k] ?? [12.9716, 77.5946];
  return { lat: hit[0], lng: hit[1] };
}

export function createUser(
  db: Db,
  input: {
    email?: string | null;
    name?: string;
    password?: string;
    diet?: string;
    allergens?: unknown;
    city?: string;
    address?: Partial<Address> | null;
    budget?: number | null;
    is_eval?: boolean;
  },
): User {
  const id = `u_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const city = (input.city && input.city.trim()) || 'Bengaluru';
  let address: Address | null = null;
  if (input.address) {
    const coords = geocodeCity(input.address.city ?? city);
    address = {
      label: input.address.label ?? 'Home',
      line1: input.address.line1 ?? `${city} city centre`,
      city: input.address.city ?? city,
      lat: input.address.lat ?? coords.lat,
      lng: input.address.lng ?? coords.lng,
      pincode: input.address.pincode,
    };
  }
  const budget = typeof input.budget === 'number' && Number.isFinite(input.budget) ? input.budget : null;
  db.prepare(
    `INSERT INTO users (id, email, name, password_hash, diet, allergens, city, address, budget, is_eval, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id, input.email ?? null, input.name ?? '', input.password ? bcrypt.hashSync(input.password, 10) : null,
    normalizeDiet(input.diet), JSON.stringify(normalizeAllergens(input.allergens)), city,
    address ? JSON.stringify(address) : null, budget, input.is_eval ? 1 : 0, nowIso(),
  );
  return getUser(db, id)!;
}

export function getUser(db: Db, id: string): User | null {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  return row ? rowToUser(row) : null;
}

export function findUserByEmail(db: Db, email: string): UserRow | null {
  return (db.prepare('SELECT * FROM users WHERE lower(email) = lower(?)').get(email) as UserRow | undefined) ?? null;
}

export function updateProfile(db: Db, userId: string, patch: Partial<{ diet: unknown; allergens: unknown; city: string; address: Partial<Address> | null; budget: number | null; name: string }>): User {
  const user = getUser(db, userId);
  if (!user) throw new DomainError('USER_NOT_FOUND', 'User not found', 404);
  const diet = patch.diet !== undefined ? normalizeDiet(patch.diet, user.profile.diet) : user.profile.diet;
  const allergens = patch.allergens !== undefined ? normalizeAllergens(patch.allergens) : user.profile.allergens;
  const city = patch.city ?? user.profile.city;
  let address = user.profile.address;
  if (patch.address !== undefined) {
    if (patch.address === null) address = null;
    else {
      const c = geocodeCity(patch.address.city ?? city);
      address = { ...(address ?? {}), label: patch.address.label ?? address?.label ?? 'Home', line1: patch.address.line1 ?? address?.line1 ?? `${city} city centre`, city: patch.address.city ?? city, lat: patch.address.lat ?? address?.lat ?? c.lat, lng: patch.address.lng ?? address?.lng ?? c.lng, pincode: patch.address.pincode ?? address?.pincode };
    }
  }
  const budget = patch.budget !== undefined ? patch.budget : user.profile.budget;
  const name = patch.name ?? user.name;
  db.prepare('UPDATE users SET diet=?, allergens=?, city=?, address=?, budget=?, name=? WHERE id=?')
    .run(diet, JSON.stringify(allergens), city, address ? JSON.stringify(address) : null, budget, name, userId);
  return getUser(db, userId)!;
}

/** Issue an opaque bearer token for the MCP server / API. Stored hashed. */
export function issueToken(db: Db, userId: string, opts: { label?: string; ttlMs?: number } = {}): string {
  const token = `twg_${randomBytes(24).toString('hex')}`;
  const expiresAt = opts.ttlMs ? new Date(Date.now() + opts.ttlMs).toISOString() : null;
  db.prepare('INSERT INTO api_tokens (token_hash, user_id, label, created_at, eval_expires_at) VALUES (?, ?, ?, ?, ?)')
    .run(hashToken(token), userId, opts.label ?? 'api', nowIso(), expiresAt);
  return token;
}

export function userFromToken(db: Db, token: string): User | null {
  if (!token) return null;
  const row = db.prepare('SELECT user_id, revoked_at, eval_expires_at FROM api_tokens WHERE token_hash = ?').get(hashToken(token)) as { user_id: string; revoked_at: string | null; eval_expires_at: string | null } | undefined;
  if (!row || row.revoked_at) return null;
  if (row.eval_expires_at && row.eval_expires_at < nowIso()) return null;
  return getUser(db, row.user_id);
}

export function revokeToken(db: Db, token: string): void {
  db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE token_hash = ?').run(nowIso(), hashToken(token));
}

export function signJwt(userId: string): string {
  return jwt.sign({ sub: userId }, config.jwtSecret, { expiresIn: config.jwtExpiry as jwt.SignOptions['expiresIn'] });
}

export function verifyJwt(token: string): string | null {
  try {
    const payload = jwt.verify(token, config.jwtSecret) as jwt.JwtPayload;
    return typeof payload.sub === 'string' ? payload.sub : null;
  } catch {
    return null;
  }
}

export function authenticate(db: Db, authorization: string | undefined): User | null {
  if (!authorization) return null;
  const m = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  if (!m) return null;
  const token = m[1].trim();
  if (token.startsWith('twg_')) return userFromToken(db, token);
  const sub = verifyJwt(token);
  return sub ? getUser(db, sub) : null;
}

export function isDiet(s: string): s is Diet { return DIETS.includes(s as Diet); }
