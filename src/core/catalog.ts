import type { getDb } from '../db/db.js';
import type { Allergen, Dish, DishSearchFilters, DishWithEta, Restaurant, RestaurantSearchResult, SearchFilters, VegType } from './types.js';
import { DomainError } from './types.js';
import { checkDishForUser, dietAllowsDish, etaMinutes, haversineKm, impliedAllergens, isWithinOpenHours, travelMinutes } from './geo.js';

type Db = ReturnType<typeof getDb>;

interface RestRow {
  id: string; name: string; city: string; cuisine: string; description: string;
  lat: number; lng: number; rating: number; open_hours: string; is_open: number; price_band: number;
}
interface DishRow {
  id: string; restaurant_id: string; name: string; veg_type: string; jain_friendly: number;
  spice_level: number; allergens: string; price: number; prep_minutes: number; rating: number;
}

const CITY_ALIASES: Record<string, string> = {
  bangalore: 'Bengaluru', bengaluru: 'Bengaluru', blr: 'Bengaluru',
  bombay: 'Mumbai', mumbai: 'Mumbai',
  newdelhi: 'Delhi', delhi: 'Delhi', ncr: 'Delhi',
  hyderabad: 'Hyderabad', hyd: 'Hyderabad',
  madras: 'Chennai', chennai: 'Chennai',
  pune: 'Pune',
};

export function normalizeCityName(city: string | null | undefined): string {
  if (!city) return '';
  const k = city.trim().toLowerCase().replace(/[^a-z]/g, '');
  if (CITY_ALIASES[k]) return CITY_ALIASES[k];
  return city.trim().replace(/\b\w/g, (c) => c.toUpperCase());
}

function rowToRestaurant(r: RestRow): Restaurant {
  return { ...r, is_open: !!r.is_open };
}
export function rowToDish(d: DishRow): Dish {
  return { ...d, veg_type: d.veg_type as VegType, jain_friendly: !!d.jain_friendly, allergens: JSON.parse(d.allergens) as Allergen[] };
}
function round1(n: number): number { return Math.round(n * 10) / 10; }

export function getRestaurant(db: Db, id: string): Restaurant | null {
  const row = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(id) as unknown as RestRow | undefined;
  return row ? rowToRestaurant(row) : null;
}

export function getDish(db: Db, id: string): Dish | null {
  const row = db.prepare('SELECT * FROM dishes WHERE id = ?').get(id) as unknown as DishRow | undefined;
  return row ? rowToDish(row) : null;
}

export function listRestaurants(db: Db): Restaurant[] {
  return (db.prepare('SELECT * FROM restaurants ORDER BY id').all() as unknown as RestRow[]).map(rowToRestaurant);
}

export function listCuisines(db: Db, city?: string): string[] {
  const c = city ? normalizeCityName(city) : undefined;
  const rows = c
    ? db.prepare('SELECT DISTINCT cuisine FROM restaurants WHERE lower(city) = lower(?) ORDER BY cuisine').all(c) as unknown as Array<{ cuisine: string }>
    : db.prepare('SELECT DISTINCT cuisine FROM restaurants ORDER BY cuisine').all() as unknown as Array<{ cuisine: string }>;
  return rows.map((r) => r.cuisine);
}

export function listCities(db: Db): string[] {
  return (db.prepare('SELECT DISTINCT city FROM restaurants ORDER BY city').all() as unknown as Array<{ city: string }>).map((r) => r.city);
}

export function cityCentre(db: Db, city: string): { lat: number; lng: number } {
  const c = normalizeCityName(city);
  const row = db.prepare('SELECT AVG(lat) AS lat, AVG(lng) AS lng FROM restaurants WHERE lower(city) = lower(?)').get(c) as unknown as { lat: number | null; lng: number | null } | undefined;
  if (row && row.lat != null && row.lng != null) return { lat: row.lat, lng: row.lng };
  return { lat: 12.9716, lng: 77.5946 };
}

export function resolveUserPoint(
  db: Db,
  user: { profile: { city: string; address: { lat?: number; lng?: number; city?: string } | null } } | null,
  override?: { lat?: number; lng?: number; city?: string },
): { lat: number; lng: number; city: string } {
  const city = normalizeCityName(override?.city ?? user?.profile.city ?? 'Bengaluru');
  const addr = user?.profile.address;
  const lat = override?.lat ?? addr?.lat;
  const lng = override?.lng ?? addr?.lng;
  if (typeof lat === 'number' && typeof lng === 'number') return { lat, lng, city: normalizeCityName(addr?.city ?? city) };
  return { ...cityCentre(db, city), city };
}

export function searchRestaurants(
  db: Db,
  filters: SearchFilters,
  userPoint: { lat: number; lng: number },
  user?: { diet?: string; allergens?: Allergen[] } | null,
): RestaurantSearchResult[] {
  const all = listRestaurants(db);
  const dishesByRest = new Map<string, Dish[]>();
  const dishRows = db.prepare('SELECT * FROM dishes').all() as unknown as DishRow[];
  for (const d of dishRows) {
    const dish = rowToDish(d);
    const arr = dishesByRest.get(dish.restaurant_id) ?? [];
    arr.push(dish);
    dishesByRest.set(dish.restaurant_id, arr);
  }

  const q = filters.query?.trim().toLowerCase();
  const cityFilter = filters.city ? normalizeCityName(filters.city).toLowerCase() : undefined;
  const results: RestaurantSearchResult[] = [];

  for (const r of all) {
    if (cityFilter && r.city.toLowerCase() !== cityFilter) continue;
    if (filters.cuisine && r.cuisine.toLowerCase() !== filters.cuisine.toLowerCase()) continue;
    if (filters.min_rating != null && r.rating < filters.min_rating) continue;
    if (filters.open_now === true && !r.is_open) continue;
    if (q) {
      const hay = `${r.name} ${r.cuisine} ${r.city}`.toLowerCase();
      const descHay = r.description.toLowerCase();
      const tokens = q.split(/\s+/).filter(Boolean);
      const inName = hay.includes(q);
      const allTokens = tokens.every((t) => hay.includes(t) || descHay.includes(t));
      if (!inName && !allTokens) continue;
    }

    const distance = haversineKm(userPoint.lat, userPoint.lng, r.lat, r.lng);
    const menu = dishesByRest.get(r.id) ?? [];
    let matching = menu;
    if (user?.diet) matching = matching.filter((d) => dietAllowsDish(user.diet as never, d));
    if (filters.jain) matching = matching.filter((d) => d.jain_friendly && d.veg_type === 'veg');
    if (filters.veg_only) matching = matching.filter((d) => d.veg_type === 'veg');
    if (filters.exclude_allergens?.length) {
      const ex = new Set(filters.exclude_allergens);
      matching = matching.filter((d) => !impliedAllergens(d).some((a) => ex.has(a)));
    }
    if (filters.max_price != null) matching = matching.filter((d) => d.price <= filters.max_price!);
    if (filters.max_eta != null) matching = matching.filter((d) => etaMinutes(d.prep_minutes, distance) <= filters.max_eta!);

    const restricted = !!(user?.diet || filters.veg_only || filters.jain || filters.exclude_allergens?.length || filters.max_price != null || filters.max_eta != null);
    if (restricted && matching.length === 0) continue;

    const etaSource = matching.length ? matching : menu;
    const minEta = etaSource.length ? Math.min(...etaSource.map((d) => etaMinutes(d.prep_minutes, distance))) : Infinity;
    const minPrice = etaSource.length ? Math.min(...etaSource.map((d) => d.price)) : 0;

    results.push({ ...r, distance_km: round1(distance), min_eta_minutes: minEta, min_price: minPrice, matching_dishes_count: matching.length });
  }

  results.sort((a, b) => {
    if (a.is_open !== b.is_open) return a.is_open ? -1 : 1;
    if (b.rating !== a.rating) return b.rating - a.rating;
    if (a.min_eta_minutes !== b.min_eta_minutes) return a.min_eta_minutes - b.min_eta_minutes;
    return a.distance_km - b.distance_km;
  });
  return results.slice(0, Math.max(1, Math.min(filters.limit ?? 10, 50)));
}

export function getMenu(
  db: Db,
  restaurantId: string,
  userPoint: { lat: number; lng: number },
  opts: { diet?: string; allergens?: Allergen[]; only_safe?: boolean; jain?: boolean; max_eta?: number } = {},
): { restaurant: Restaurant; distance_km: number; dishes: Array<Dish & { eta_minutes: number; safe_for_user?: boolean; safety_notes?: string[] }> } {
  const r = getRestaurant(db, restaurantId);
  if (!r) throw new DomainError('RESTAURANT_NOT_FOUND', `Restaurant ${restaurantId} not found`, 404);
  const rows = db.prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY id').all(restaurantId) as unknown as DishRow[];
  const distance = haversineKm(userPoint.lat, userPoint.lng, r.lat, r.lng);
  let dishes = rows.map(rowToDish).map((d) => {
    const out: Dish & { eta_minutes: number; safe_for_user?: boolean; safety_notes?: string[] } = { ...d, eta_minutes: etaMinutes(d.prep_minutes, distance) };
    if (opts.diet) {
      const verdict = checkDishForUser({ diet: opts.diet as never, allergens: opts.allergens ?? [] }, d);
      out.safe_for_user = verdict.ok;
      out.safety_notes = verdict.ok ? [] : [verdict.reason];
    }
    return out;
  });
  if (opts.only_safe && opts.diet) dishes = dishes.filter((d) => d.safe_for_user);
  if (opts.jain) dishes = dishes.filter((d) => d.jain_friendly && d.veg_type === 'veg');
  if (opts.max_eta != null) dishes = dishes.filter((d) => d.eta_minutes <= opts.max_eta!);
  return { restaurant: r, distance_km: round1(distance), dishes };
}

export function searchDishes(
  db: Db,
  filters: DishSearchFilters,
  userPoint: { lat: number; lng: number },
  user?: { diet?: string; allergens?: Allergen[] } | null,
): DishWithEta[] {
  const rest = new Map(listRestaurants(db).map((r) => [r.id, r]));
  const rows = db.prepare('SELECT * FROM dishes').all() as unknown as DishRow[];
  const cityFilter = filters.city ? normalizeCityName(filters.city).toLowerCase() : undefined;
  const q = filters.query?.trim().toLowerCase();
  const qTokens = q ? q.split(/\s+/).filter((t) => t.length > 1) : [];
  const diet = filters.veg_type ? null : (user?.diet ?? null);
  const allergens = filters.exclude_allergens ?? user?.allergens ?? [];
  const out: DishWithEta[] = [];

  for (const row of rows) {
    const d = rowToDish(row);
    const r = rest.get(d.restaurant_id);
    if (!r) continue;
    if (cityFilter && r.city.toLowerCase() !== cityFilter) continue;
    if (filters.cuisine && r.cuisine.toLowerCase() !== filters.cuisine.toLowerCase()) continue;
    if (filters.veg_type) {
      if (d.veg_type !== filters.veg_type) continue;
    } else if (diet) {
      if (!dietAllowsDish(diet as never, d)) continue;
    }
    if (filters.jain && !(d.jain_friendly && d.veg_type === 'veg')) continue;
    if (filters.max_price != null && d.price > filters.max_price) continue;
    if (filters.min_price != null && d.price < filters.min_price) continue;
    if (filters.max_spice != null && d.spice_level > filters.max_spice) continue;
    if (filters.min_spice != null && d.spice_level < filters.min_spice) continue;
    if (filters.min_rating != null && d.rating < filters.min_rating) continue;
    if (allergens.length) {
      const dishAll = new Set(impliedAllergens(d));
      if (allergens.some((a) => dishAll.has(a))) continue;
    }
    if (q) {
      const name = d.name.toLowerCase();
      if (!name.includes(q) && !qTokens.every((t) => name.includes(t))) continue;
    }
    const distance = haversineKm(userPoint.lat, userPoint.lng, r.lat, r.lng);
    const eta = etaMinutes(d.prep_minutes, distance);
    if (filters.max_eta_minutes != null && eta > filters.max_eta_minutes) continue;
    out.push({ ...d, restaurant_name: r.name, restaurant_city: r.city, restaurant_rating: r.rating, restaurant_is_open: r.is_open, eta_minutes: eta, distance_km: round1(distance) });
  }
  out.sort((a, b) => (Number(b.restaurant_is_open) - Number(a.restaurant_is_open)) || (b.rating - a.rating) || (a.eta_minutes - b.eta_minutes));
  return out.slice(0, Math.max(1, Math.min(filters.limit ?? 20, 100)));
}

export { isWithinOpenHours, travelMinutes };
