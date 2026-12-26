// Distance, delivery ETA and diet/allergen guardrails.

import type { Allergen, Diet, Dish, VegType } from './types.js';

/** Haversine distance in km between two lat/lng points. */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/**
 * Travel time in minutes. City traffic is slow: 18 km/h average, min 5 minutes for any non-zero distance.
 * Rounded up to whole minutes. This is intentionally conservative and deterministic.
 */
export function travelMinutes(distanceKm: number): number {
  if (distanceKm <= 0.05) return 0;
  return Math.max(5, Math.ceil((distanceKm / 18) * 60));
}

/** Delivery ETA = dish prep time + travel time from restaurant to user. */
export function etaMinutes(dishPrepMinutes: number, distanceKm: number): number {
  return dishPrepMinutes + travelMinutes(distanceKm);
}

/**
 * Diet rule:
 *  - veg:        veg_type === 'veg'
 *  - jain:       veg_type === 'veg' AND jain_friendly
 *  - eggetarian: veg_type in ('veg', 'egg')
 *  - nonveg:     any
 */
export function dietAllowsVegType(diet: Diet, vt: VegType): boolean {
  switch (diet) {
    case 'veg': return vt === 'veg';
    case 'jain': return vt === 'veg';
    case 'eggetarian': return vt === 'veg' || vt === 'egg';
    case 'nonveg': return true;
  }
}

export function dietAllowsDish(diet: Diet, dish: Pick<Dish, 'veg_type' | 'jain_friendly' | 'allergens'>): boolean {
  if (!dietAllowsVegType(diet, dish.veg_type)) return false;
  if (diet === 'jain' && !dish.jain_friendly) return false;
  // Jain food never contains egg or meat allergens either.
  if (diet === 'jain' && (dish.allergens.includes('egg') || dish.allergens.includes('shellfish'))) return false;
  return true;
}

/**
 * Name-based allergen clues. The dataset's `allergens` field is authoritative, but a few items
 * (e.g. "Fish Fry" with an empty allergens list) are known to omit the obvious allergen.
 * We take the union: explicit field + name heuristics. Conservative = safer.
 */
const NAME_ALLERGEN_PATTERNS: Array<[Allergen, RegExp]> = [
  ['peanut', /\b(peanut|chikki|satay|moongphali|groundnut)\b/i],
  ['dairy', /\b(paneer|butter|makhani|malai|rasmalai|kheer|kulfi|lassi|curd|dahi|raita|cheese|gulab jamun|fruit custard|custard|milk|cream|ghee)\b/i],
  ['egg', /\b(egg|omelette|omelet|brownie|mayo)\b/i],
  ['shellfish', /\b(prawn|shrimp|crab|fish|lobster|squid|shellfish)\b/i],
  ['gluten', /\b(paratha|bhature|naan|roti|bread|puri|kathi roll|vada pav|dabeli|bhel puri|pav|pasta|pizza|burger|samosa|momos?)\b/i],
  ['soy', /\b(soy|soya|manchurian|hakka|schezwan|kung pao|tofu)\b/i],
  ['tree_nut', /\b(kaju|badam|cashew|almond|pista|pistachio|walnut|hazelnut|tree nut|mixed nuts?)\b/i],
];

export function impliedAllergens(dish: Pick<Dish, 'name' | 'allergens'>): Allergen[] {
  const out = new Set<Allergen>(dish.allergens ?? []);
  for (const [allergen, re] of NAME_ALLERGEN_PATTERNS) {
    if (re.test(dish.name)) out.add(allergen);
  }
  return [...out];
}

export function hasAllergenConflict(userAllergens: Allergen[], dish: Pick<Dish, 'name' | 'allergens'>): Allergen[] {
  if (!userAllergens.length) return [];
  const dishAll = new Set(impliedAllergens(dish));
  return userAllergens.filter((a) => dishAll.has(a));
}

/** Full guardrail check for a dish against a user's diet + allergens. */
export function checkDishForUser(
  user: { diet: Diet; allergens: Allergen[] },
  dish: Pick<Dish, 'name' | 'allergens' | 'veg_type' | 'jain_friendly'>,
): { ok: true } | { ok: false; code: 'DIET' | 'ALLERGEN'; reason: string; allergens?: Allergen[] } {
  if (!dietAllowsDish(user.diet, dish)) {
    const why = user.diet === 'jain'
      ? (dish.veg_type !== 'veg' ? 'is not vegetarian' : 'is not Jain-friendly')
      : user.diet === 'veg' ? 'is not vegetarian'
        : user.diet === 'eggetarian' ? 'contains meat' : 'breaks your diet';
    return { ok: false, code: 'DIET', reason: `"${dish.name}" ${why}, which breaks your ${user.diet} diet.` };
  }
  const conflict = hasAllergenConflict(user.allergens, dish);
  if (conflict.length) {
    return {
      ok: false, code: 'ALLERGEN',
      reason: `"${dish.name}" contains ${conflict.join(', ')} — you're allergic to ${conflict.join(', ')}.`,
      allergens: conflict,
    };
  }
  return { ok: true };
}

/** Parse "HH:MM-HH:MM" open hours; supports windows crossing midnight (e.g. 18:00-02:00). */
export function isWithinOpenHours(openHours: string, date: Date = new Date()): boolean {
  const m = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(openHours.trim());
  if (!m) return true;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  const now = date.getHours() * 60 + date.getMinutes();
  if (start <= end) return now >= start && now < end;
  return now >= start || now < end;
}
