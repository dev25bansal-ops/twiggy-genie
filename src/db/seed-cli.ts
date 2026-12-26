import { closeDb, getDb } from './db.js';
import { seedCatalog } from './seed.js';
import { config } from '../config.js';

const db = getDb();
const res = seedCatalog(db);
console.log(`Seeded ${res.restaurants} restaurants and ${res.dishes} dishes into ${config.dbPath}`);
closeDb();
