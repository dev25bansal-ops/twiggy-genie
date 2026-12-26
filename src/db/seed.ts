import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { config } from '../config.js';
import type { Dish, Restaurant } from '../core/types.js';

export function loadDataset(dataDir: string = config.dataDir): { restaurants: Restaurant[]; dishes: Dish[] } {
  const restaurants = JSON.parse(fs.readFileSync(path.join(dataDir, 'restaurants.json'), 'utf8')) as Restaurant[];
  const dishes = JSON.parse(fs.readFileSync(path.join(dataDir, 'dishes.json'), 'utf8')) as Dish[];
  return { restaurants, dishes };
}

/** Idempotent: inserts restaurants and dishes if missing. */
export function seedCatalog(db: DatabaseSync, dataDir: string = config.dataDir): { restaurants: number; dishes: number } {
  const { restaurants, dishes } = loadDataset(dataDir);
  const insR = db.prepare(
    `INSERT INTO restaurants (id, name, city, cuisine, description, lat, lng, rating, open_hours, is_open, price_band)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name=excluded.name, city=excluded.city, cuisine=excluded.cuisine,
       description=excluded.description, lat=excluded.lat, lng=excluded.lng, rating=excluded.rating,
       open_hours=excluded.open_hours, is_open=excluded.is_open, price_band=excluded.price_band`,
  );
  const insD = db.prepare(
    `INSERT INTO dishes (id, restaurant_id, name, veg_type, jain_friendly, spice_level, allergens, price, prep_minutes, rating)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET restaurant_id=excluded.restaurant_id, name=excluded.name,
       veg_type=excluded.veg_type, jain_friendly=excluded.jain_friendly, spice_level=excluded.spice_level,
       allergens=excluded.allergens, price=excluded.price, prep_minutes=excluded.prep_minutes, rating=excluded.rating`,
  );
  db.exec('BEGIN');
  try {
    for (const r of restaurants) {
      insR.run(r.id, r.name, r.city, r.cuisine, r.description, r.lat, r.lng, r.rating, r.open_hours, r.is_open ? 1 : 0, r.price_band);
    }
    for (const d of dishes) {
      insD.run(d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly ? 1 : 0, d.spice_level, JSON.stringify(d.allergens ?? []), d.price, d.prep_minutes, d.rating);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { restaurants: restaurants.length, dishes: dishes.length };
}
