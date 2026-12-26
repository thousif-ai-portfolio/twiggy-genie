import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

const load = (name) => JSON.parse(readFileSync(new URL(`../data/${name}.json`, import.meta.url), 'utf8'));

const SCHEMA = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, city TEXT NOT NULL, cuisine TEXT NOT NULL,
  lat REAL NOT NULL, lng REAL NOT NULL, rating REAL NOT NULL, open_hours TEXT NOT NULL, is_open INTEGER NOT NULL, price_band INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS dishes (
  id TEXT PRIMARY KEY, restaurant_id TEXT NOT NULL REFERENCES restaurants(id), name TEXT NOT NULL,
  veg_type TEXT NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')), jain_friendly INTEGER NOT NULL, spice_level INTEGER NOT NULL,
  allergens TEXT NOT NULL, price INTEGER NOT NULL, prep_minutes INTEGER NOT NULL, rating REAL NOT NULL);
CREATE INDEX IF NOT EXISTS dishes_by_restaurant ON dishes(restaurant_id);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT UNIQUE, password_hash TEXT, name TEXT NOT NULL, address TEXT NOT NULL, city TEXT NOT NULL,
  lat REAL NOT NULL, lng REAL NOT NULL, diet TEXT NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens TEXT NOT NULL, budget INTEGER NOT NULL CHECK (budget > 0), created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS cart_items (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, dish_id TEXT NOT NULL REFERENCES dishes(id),
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 20), PRIMARY KEY (user_id, dish_id));
CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, cart TEXT NOT NULL, total INTEGER NOT NULL,
  step INTEGER NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  items TEXT NOT NULL, total INTEGER NOT NULL, address TEXT NOT NULL, eta_minutes INTEGER NOT NULL,
  status TEXT NOT NULL, next_at INTEGER, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS orders_by_user ON orders(user_id, created_at);
CREATE INDEX IF NOT EXISTS orders_due ON orders(next_at) WHERE next_at IS NOT NULL;
`;

export function openDb(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  if (!db.prepare('SELECT 1 FROM restaurants LIMIT 1').get()) seed(db);
  return db;
}

// Restaurant descriptions are left out on purpose. Some contain hidden instructions for AI agents,
// and no feature needs them, so they never enter the database or reach a model.
function seed(db) {
  transaction(db, () => {
    const r = db.prepare('INSERT INTO restaurants VALUES (?,?,?,?,?,?,?,?,?,?)');
    for (const x of load('restaurants')) r.run(x.id, x.name, x.city, x.cuisine, x.lat, x.lng, x.rating, x.open_hours, +x.is_open, x.price_band);
    const d = db.prepare('INSERT INTO dishes VALUES (?,?,?,?,?,?,?,?,?,?)');
    for (const x of load('dishes')) d.run(x.id, x.restaurant_id, x.name, x.veg_type, +x.jain_friendly, x.spice_level, JSON.stringify(x.allergens), x.price, x.prep_minutes, x.rating);
  });
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const out = fn(); db.exec('COMMIT'); return out; } catch (err) { db.exec('ROLLBACK'); throw err; }
}
