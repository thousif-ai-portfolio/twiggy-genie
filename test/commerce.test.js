import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createUsers } from '../src/users.js';
import { createCommerce, whyBlocked, STATUSES } from '../src/commerce.js';

const setup = () => {
  const db = openDb(); let time = Date.now();
  const users = createUsers(db); const shop = createCommerce(db, { stepMs: 1000, now: () => time });
  return { db, users, shop, skip: (ms) => { time += ms; }, user: (p) => users.createTestUser({ diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 5000, ...p }) };
};
const code = (fn) => { try { fn(); } catch (e) { return e.code; } return 'no error'; };
const dish = (db, where) => db.prepare(`SELECT d.* FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE ${where} LIMIT 1`).get();

test('no profile can ever add a dish it must not eat (all 3,000 dishes)', () => {
  const { db, shop, user } = setup();
  const all = db.prepare('SELECT d.*, r.is_open FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id').all();
  for (const p of [{ diet: 'veg', allergens: ['peanut'] }, { diet: 'jain', allergens: ['gluten'] }, { diet: 'eggetarian', allergens: ['dairy'] }, { diet: 'nonveg', allergens: ['shellfish', 'egg'] }]) {
    const u = user(p);
    for (const d of all) {
      const bad = JSON.parse(d.allergens).some((a) => p.allergens.includes(a)) || (p.diet === 'veg' && d.veg_type !== 'veg') || (p.diet === 'jain' && !(d.jain_friendly && d.veg_type === 'veg')) || (p.diet === 'eggetarian' && d.veg_type === 'nonveg');
      assert.equal(!!whyBlocked(u, { ...d, allergens: JSON.parse(d.allergens) }), bad, d.id);
      if (bad && d.id.endsWith('7')) assert.equal(code(() => shop.addToCart(u, { dish_id: d.id })), 'blocked_for_safety');
    }
  }
});
test('search returns only safe, open, matching dishes', () => {
  const { shop, user } = setup();
  const u = user({ diet: 'veg', allergens: ['peanut'] });
  const out = shop.searchRestaurants(u, { max_price: 300, min_spice: 4, max_eta_minutes: 40, min_rating: 3.5, limit: 20 });
  assert.ok(out.restaurants.length);
  for (const r of out.restaurants) { assert.ok(r.is_open && r.rating >= 3.5); for (const d of r.dishes) assert.ok(d.price <= 300 && d.spice_level >= 4 && d.eta_minutes <= 40 && d.veg_type === 'veg' && !d.allergens.includes('peanut')); }
  const prawns = shop.searchRestaurants(user({ allergens: ['shellfish'], city: 'Chennai' }), { query: 'prawn curry' });
  assert.equal(prawns.restaurants.length, 0); assert.ok(prawns.hidden_for_safety > 0);
});
test('an order needs a fresh confirmation for the same cart and user', () => {
  const { shop, user, skip } = setup();
  const u = user(); const other = user();
  shop.addToCart(u, { dish_id: 'D0001' });
  assert.equal(code(() => shop.placeOrder(u, { confirmation_id: 'conf_made_up' })), 'invalid_confirmation');
  const p = shop.previewOrder(u);
  assert.equal(code(() => shop.placeOrder(other, p)), 'invalid_confirmation');
  shop.addToCart(u, { dish_id: 'D0001' });
  assert.equal(code(() => shop.placeOrder(u, p)), 'cart_changed');
  const late = shop.previewOrder(u); skip(5 * 60_000);
  assert.equal(code(() => shop.placeOrder(u, late)), 'expired_confirmation');
  const ok = shop.previewOrder(u);
  assert.equal(shop.placeOrder(u, ok).order.status, 'PLACED');
  assert.equal(code(() => shop.placeOrder(u, ok)), 'invalid_confirmation');
  assert.equal(shop.viewCart(u).items.length, 0);
});
test('orders above 2,000 rupees need two confirmations', () => {
  const { shop, user } = setup(); const u = user({ budget: 100000 });
  shop.addToCart(u, { dish_id: 'D0001', quantity: 10 });
  const first = shop.placeOrder(u, shop.previewOrder(u));
  assert.equal(first.placed, false); assert.equal(code(() => shop.trackOrder(u)), 'not_found');
  assert.equal(shop.placeOrder(u, first).placed, true);
});
test('going over budget must be accepted', () => {
  const { shop, user } = setup(); const u = user({ budget: 100 });
  shop.addToCart(u, { dish_id: 'D0001' });
  const p = shop.previewOrder(u);
  assert.equal(p.warnings.length, 1);
  assert.equal(code(() => shop.placeOrder(u, p)), 'over_budget');
  assert.equal(shop.placeOrder(u, { ...p, accept_over_budget: true }).placed, true);
  shop.addToCart(u, { dish_id: 'D0001' });
  assert.equal(code(() => shop.previewOrder(u, { max_total: 300 })), 'over_limit');
});
test('closed and far away restaurants cannot take orders', () => {
  const { db, shop, user } = setup(); const u = user();
  assert.equal(code(() => shop.addToCart(u, { dish_id: dish(db, 'r.is_open = 0').id })), 'restaurant_closed');
  shop.addToCart(u, { dish_id: 'D0001' });
  const p = shop.previewOrder(u);
  db.prepare("UPDATE restaurants SET is_open = 0 WHERE id = 'R001'").run();
  assert.equal(code(() => shop.placeOrder(u, p)), 'restaurant_closed');
  const far = user({ city: 'Delhi' });
  db.prepare("UPDATE restaurants SET is_open = 1 WHERE id = 'R001'").run();
  shop.addToCart(far, { dish_id: 'D0001' });
  assert.equal(code(() => shop.previewOrder(far)), 'too_far');
});
test('a changed profile is checked again before ordering', () => {
  const { db, users, shop, user } = setup(); const u = user();
  const d = dish(db, "r.city = 'Bengaluru' AND r.is_open = 1 AND d.allergens LIKE '%dairy%'");
  shop.addToCart(u, { dish_id: d.id }); const p = shop.previewOrder(u);
  assert.equal(code(() => shop.placeOrder(users.updateProfile(u.id, { allergens: ['dairy'] }), p)), 'blocked_for_safety');
});
test('the simulator walks through every status, and late cancels fail', () => {
  const { shop, user, skip } = setup(); const u = user(); const seen = ['PLACED'];
  shop.events.on(u.id, (o) => seen.push(o.status));
  shop.addToCart(u, { dish_id: 'D0001' }); shop.placeOrder(u, shop.previewOrder(u));
  for (let i = 0; i < 6; i++) { skip(1000); shop.advanceOrders(); if (i === 1) assert.equal(code(() => shop.cancelOrder(u)), 'too_late'); }
  assert.deepEqual(seen, STATUSES);
  shop.addToCart(u, { dish_id: 'D0001' }); shop.placeOrder(u, shop.previewOrder(u));
  assert.equal(shop.cancelOrder(u).status, 'CANCELLED');
  assert.equal(code(() => shop.cancelOrder(u)), 'too_late');
  assert.equal(shop.usualOrder(u).usual[0].dish_id, 'D0001');
});
test('one restaurant per cart, quantity limits, private carts and orders', () => {
  const { db, shop, user } = setup(); const u = user(); const other = user();
  shop.addToCart(u, { dish_id: 'D0001' });
  const d2 = dish(db, "r.city = 'Bengaluru' AND r.is_open = 1 AND r.id != 'R001'").id;
  assert.equal(code(() => shop.addToCart(u, { dish_id: d2 })), 'different_restaurant');
  assert.equal(shop.addToCart(u, { dish_id: d2, replace_cart: true }).items.length, 1);
  assert.equal(code(() => shop.updateCart(u, { dish_id: d2, quantity: 21 })), 'bad_quantity');
  assert.equal(shop.viewCart(other).items.length, 0);
  const o = shop.placeOrder(u, shop.previewOrder(u)).order;
  assert.equal(code(() => shop.trackOrder(other, o.order_id)), 'not_found');
});
test('accounts: passwords, tokens and profile words', async () => {
  const { users } = setup();
  const u = await users.signUp({ email: 'A@b.co', password: 'longenough', diet: 'Non-Veg', city: 'bangalore', allergens: ['Peanuts', 'lactose'] });
  assert.deepEqual([u.diet, u.city, u.allergens, u.password_hash], ['nonveg', 'Bengaluru', ['peanut', 'dairy'], undefined]);
  await assert.rejects(users.signUp({ email: 'a@b.co', password: 'longenough', diet: 'veg', city: 'Pune' }), { code: 'email_taken' });
  await assert.rejects(users.logIn({ email: 'a@b.co', password: 'wrong-password' }), { code: 'bad_login' });
  assert.equal((await users.logIn({ email: 'a@b.co', password: 'longenough' })).id, u.id);
  const t = users.createToken(u.id);
  assert.equal(users.userFromToken(t).id, u.id); users.deleteToken(t); assert.equal(users.userFromToken(t), null);
  assert.throws(() => users.createTestUser({ diet: 'veg', city: 'Pune', allergens: ['kryptonite'] }), { code: 'bad_profile' });
});
test('food words match dishes before restaurant names', () => {
  const { shop, user } = setup();
  const u = user({ city: 'Hyderabad' });
  for (const r of shop.searchRestaurants(u, { query: 'biryani', limit: 20 }).restaurants) for (const d of r.dishes) assert.match(d.name, /Biryani/);
  const seven = shop.searchRestaurants(user(), { query: 'Dosa Junction 7', limit: 20 }).restaurants;
  assert.deepEqual(seven.map((r) => r.id), ['R007']);
});
