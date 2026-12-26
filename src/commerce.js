import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { transaction } from './db.js';
import { UserError, parseAllergens } from './profile.js';

export const HIGH_VALUE = 2000;
export const STATUSES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const CONFIRMATION_MS = 5 * 60_000;
const MAX_KM = 25;
const KM_PER_HOUR = 25;
const ROAD_FACTOR = 1.3; // Roads are longer than a straight line.

export function distanceKm(a, b) {
  const rad = (x) => (x * Math.PI) / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
export const travelMinutes = (user, restaurant) => Math.ceil((distanceKm(user, restaurant) * ROAD_FACTOR * 60) / KM_PER_HOUR);

// The one place that decides whether a person may eat a dish. Every path to an order goes through it.
export function whyBlocked(user, dish, extraAllergens = []) {
  const hit = dish.allergens.filter((a) => user.allergens.includes(a) || extraAllergens.includes(a));
  if (hit.length) return `contains ${hit.join(' and ').replace('_', ' ')}`;
  if (user.diet === 'veg' && dish.veg_type !== 'veg') return `is not vegetarian (${dish.veg_type})`;
  if (user.diet === 'jain' && !(dish.veg_type === 'veg' && dish.jain_friendly)) return 'is not Jain-friendly';
  if (user.diet === 'eggetarian' && dish.veg_type === 'nonveg') return 'contains meat or fish';
  return null;
}

export function createCommerce(db, { stepMs = 20_000, now = Date.now } = {}) {
  const events = new EventEmitter().setMaxListeners(0);
  const toDish = (d) => d && { ...d, jain_friendly: !!d.jain_friendly, allergens: JSON.parse(d.allergens) };
  const toOrder = (o) => ({ order_id: o.id, status: o.status, restaurant_id: o.restaurant_id, items: JSON.parse(o.items), total: o.total, address: o.address, eta_minutes: o.eta_minutes, placed_at: new Date(o.created_at).toISOString() });
  const getRestaurant = (id) => {
    const r = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(id);
    if (!r) throw new UserError('not_found', `There is no restaurant ${id}.`);
    return { ...r, is_open: !!r.is_open };
  };
  const getDish = (id) => {
    const d = toDish(db.prepare('SELECT * FROM dishes WHERE id = ?').get(id));
    if (!d) throw new UserError('not_found', `There is no dish ${id}.`);
    return d;
  };
  const showDish = (d, travel) => ({ id: d.id, name: d.name, price: d.price, veg_type: d.veg_type, jain_friendly: d.jain_friendly, spice_level: d.spice_level, allergens: d.allergens, rating: d.rating, eta_minutes: d.prep_minutes + travel });

  function searchRestaurants(user, f = {}) {
    const avoid = parseAllergens(f.avoid_allergens ?? []);
    const words = (f.query ?? '').toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1 || /\d/.test(w)).map((w) => (w.length > 3 ? w.replace(/s$/, '') : w));
    const cuisine = f.cuisine?.toLowerCase();
    const inName = (d) => words.every((w) => d.name.toLowerCase().includes(w));
    // "chicken biryani" means the dish. Restaurant names count only when no dish has that name.
    const dishNamed = words.length > 0 && db.prepare('SELECT d.name FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city = ?').all(user.city).some(inName);
    const found = [];
    let blocked = 0;
    let blockedExample = null;
    let closed = 0;
    for (const r of db.prepare('SELECT * FROM restaurants WHERE city = ?').all(user.city)) {
      if (cuisine && !r.cuisine.toLowerCase().includes(cuisine)) continue;
      if (f.min_rating && r.rating < f.min_rating) continue;
      const travel = travelMinutes(user, r);
      const label = `${r.name} ${r.cuisine}`.toLowerCase();
      // "Spice House 7" must not match "Spice House 17".
      const inRestaurant = (w) => (/^\d+$/.test(w) ? label.split(' ').includes(w) : label.includes(w));
      const matches = db.prepare('SELECT * FROM dishes WHERE restaurant_id = ?').all(r.id).map(toDish).filter((d) =>
        (dishNamed ? inName(d) : words.every((w) => d.name.toLowerCase().includes(w) || inRestaurant(w)))
        && (!f.veg_only || d.veg_type === 'veg') && (!f.max_price || d.price <= f.max_price)
        && (!f.min_spice || d.spice_level >= f.min_spice) && (!f.max_spice || d.spice_level <= f.max_spice)
        && (!f.max_eta_minutes || d.prep_minutes + travel <= f.max_eta_minutes));
      if (!matches.length) continue;
      if (!r.is_open) { closed++; continue; }
      const safe = matches.filter((d) => {
        const why = whyBlocked(user, d, avoid);
        if (why) { blocked++; blockedExample ??= `${d.name} ${why}`; }
        return !why;
      });
      if (!safe.length) continue;
      safe.sort((a, b) => b.rating - a.rating || a.price - b.price);
      found.push({ id: r.id, name: r.name, cuisine: r.cuisine, rating: r.rating, is_open: true, distance_km: +distanceKm(user, r).toFixed(1), eta_minutes: Math.min(...safe.map((d) => d.prep_minutes)) + travel, dishes: safe.slice(0, 3).map((d) => showDish(d, travel)) });
    }
    found.sort((a, b) => b.dishes[0].rating - a.dishes[0].rating || b.rating - a.rating);
    return { city: user.city, restaurants: found.slice(0, f.limit ?? 5), total_matches: found.length, hidden_for_safety: blocked, hidden_example: blockedExample, closed_matches: closed };
  }

  function getMenu(user, restaurantId) {
    const r = getRestaurant(restaurantId);
    const travel = travelMinutes(user, r);
    const dishes = db.prepare('SELECT * FROM dishes WHERE restaurant_id = ? ORDER BY id').all(r.id).map(toDish).map((d) => {
      const why = whyBlocked(user, d);
      return { ...showDish(d, travel), allowed: !why, blocked_reason: why };
    });
    return { restaurant: { id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, rating: r.rating, open_hours: r.open_hours, is_open: r.is_open }, dishes };
  }

  const cartRows = (userId) => db.prepare('SELECT dish_id, quantity FROM cart_items WHERE user_id = ? ORDER BY rowid').all(userId);
  function viewCart(user) {
    const items = cartRows(user.id).map(({ dish_id, quantity }) => {
      const d = getDish(dish_id);
      return { dish_id, name: d.name, restaurant_id: d.restaurant_id, price: d.price, quantity, line_total: d.price * quantity, spice_level: d.spice_level, allergens: d.allergens, prep_minutes: d.prep_minutes };
    });
    const total = items.reduce((s, i) => s + i.line_total, 0);
    const r = items.length ? getRestaurant(items[0].restaurant_id) : null;
    const eta = r ? Math.max(...items.map((i) => i.prep_minutes)) + travelMinutes(user, r) : null;
    return { restaurant: r && { id: r.id, name: r.name }, items: items.map(({ prep_minutes, restaurant_id, ...i }) => i), total, eta_minutes: eta, budget: user.budget, over_budget: total > user.budget };
  }

  function assertAllowed(user, dish, avoid = []) {
    const why = whyBlocked(user, dish, avoid);
    if (why) throw new UserError('blocked_for_safety', `${dish.name} can't be added: it ${why}.`, { dish_id: dish.id });
  }
  function assertOpen(r) {
    if (!r.is_open) throw new UserError('restaurant_closed', `${r.name} is closed and can't take orders.`);
  }

  function addToCart(user, { dish_id, quantity = 1, replace_cart = false, avoid_allergens = [] }) {
    const dish = getDish(dish_id);
    assertAllowed(user, dish, parseAllergens(avoid_allergens));
    assertOpen(getRestaurant(dish.restaurant_id));
    return transaction(db, () => {
      const rows = cartRows(user.id);
      const other = rows.length && getDish(rows[0].dish_id).restaurant_id !== dish.restaurant_id;
      if (other && !replace_cart) throw new UserError('different_restaurant', 'The cart has food from another restaurant. An order comes from one restaurant. Set replace_cart to true to start again.');
      if (other) db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
      const already = other ? 0 : rows.find((x) => x.dish_id === dish_id)?.quantity ?? 0;
      return setQuantity(user, dish_id, already + quantity);
    });
  }
  function setQuantity(user, dishId, quantity) {
    if (!Number.isInteger(quantity) || quantity < 0 || quantity > 20) throw new UserError('bad_quantity', 'You can order between 1 and 20 of a dish.');
    if (quantity === 0) db.prepare('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?').run(user.id, dishId);
    else db.prepare('INSERT INTO cart_items VALUES (?,?,?) ON CONFLICT DO UPDATE SET quantity = excluded.quantity').run(user.id, dishId, quantity);
    return viewCart(user);
  }
  function updateCart(user, { dish_id, quantity }) {
    if (!cartRows(user.id).some((x) => x.dish_id === dish_id)) throw new UserError('not_in_cart', 'That dish is not in the cart.');
    if (quantity > 0) assertAllowed(user, getDish(dish_id));
    return setQuantity(user, dish_id, quantity);
  }

  // Checked at preview and again at order time, because the profile or restaurant may have changed in between.
  function checkedCart(user, avoid = []) {
    const cart = viewCart(user);
    if (!cart.items.length) throw new UserError('empty_cart', 'The cart is empty.');
    const r = getRestaurant(cart.restaurant.id);
    assertOpen(r);
    if (distanceKm(user, r) > MAX_KM) throw new UserError('too_far', `${r.name} is in ${r.city}, too far to deliver to ${user.city}.`);
    for (const i of cart.items) assertAllowed(user, getDish(i.dish_id), avoid);
    return cart;
  }
  function newConfirmation(user, cart, step) {
    const id = `conf_${randomBytes(18).toString('base64url')}`;
    const expires = now() + CONFIRMATION_MS;
    db.prepare('INSERT INTO confirmations VALUES (?,?,?,?,?,?,0)').run(id, user.id, fingerprint(user, cart), cart.total, step, expires);
    return { confirmation_id: id, expires_at: new Date(expires).toISOString() };
  }
  const fingerprint = (user, cart) => JSON.stringify([user.address, user.city, cart.items.map((i) => [i.dish_id, i.quantity, i.price])]);

  function previewOrder(user, { max_total, avoid_allergens = [] } = {}) {
    const cart = checkedCart(user, parseAllergens(avoid_allergens));
    if (max_total && cart.total > max_total) throw new UserError('over_limit', `The cart is ₹${cart.total}, above the ₹${max_total} limit for this request.`);
    const warnings = [];
    if (cart.over_budget) warnings.push(`This is ₹${cart.total - user.budget} over the usual budget of ₹${user.budget}.`);
    if (cart.total > HIGH_VALUE) warnings.push(`This is above ₹${HIGH_VALUE}, so it needs a second yes.`);
    return { ...cart, address: user.address, warnings, needs_second_confirmation: cart.total > HIGH_VALUE, ...newConfirmation(user, cart, 1), next_step: 'Show this to the user. Call place_order only after they say yes.' };
  }

  function placeOrder(user, { confirmation_id, accept_over_budget = false }) {
    return transaction(db, () => {
      const c = db.prepare('SELECT * FROM confirmations WHERE id = ? AND user_id = ?').get(String(confirmation_id), user.id);
      if (!c || c.used) throw new UserError('invalid_confirmation', 'That confirmation id is not valid. Call preview_order and ask the user again.');
      if (c.expires_at <= now()) throw new UserError('expired_confirmation', 'That confirmation has expired. Call preview_order and ask the user again.');
      const cart = checkedCart(user);
      if (c.cart !== fingerprint(user, cart)) throw new UserError('cart_changed', 'The cart or address changed after the preview. Call preview_order and ask the user again.');
      if (cart.over_budget && !accept_over_budget) throw new UserError('over_budget', `₹${cart.total} is over the user's ₹${user.budget} budget. Ask them, then set accept_over_budget to true.`);
      db.prepare('UPDATE confirmations SET used = 1 WHERE id = ?').run(c.id);
      if (cart.total > HIGH_VALUE && c.step === 1)
        return { placed: false, order: null, needs_second_confirmation: true, message: `₹${cart.total} is above ₹${HIGH_VALUE}. Ask the user once more, then call place_order with this new confirmation id.`, ...newConfirmation(user, cart, 2) };
      const id = `ORD-${randomBytes(6).toString('hex').toUpperCase()}`;
      const items = cart.items.map(({ dish_id, name, price, quantity }) => ({ dish_id, name, price, quantity }));
      db.prepare('INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?,?)').run(id, user.id, cart.restaurant.id, JSON.stringify(items), cart.total, user.address, cart.eta_minutes, 'PLACED', now() + stepMs, now());
      db.prepare('DELETE FROM cart_items WHERE user_id = ?').run(user.id);
      return { placed: true, order: findOrder(user, id), needs_second_confirmation: false, message: 'Order placed.', confirmation_id: null, expires_at: null };
    });
  }

  function findOrder(user, id) {
    const o = id ? db.prepare('SELECT * FROM orders WHERE id = ? AND user_id = ?').get(id, user.id)
      : db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(user.id);
    if (!o) throw new UserError('not_found', id ? `You have no order ${id}.` : 'You have no orders yet.');
    return toOrder(o);
  }
  function cancelOrder(user, id) {
    const o = findOrder(user, id);
    const done = db.prepare("UPDATE orders SET status = 'CANCELLED', next_at = NULL WHERE id = ? AND status IN ('PLACED','ACCEPTED')").run(o.order_id);
    if (!done.changes) throw new UserError('too_late', o.status === 'CANCELLED' ? 'This order is already cancelled.' : `This order is ${o.status.toLowerCase().replaceAll('_', ' ')}, so it can't be cancelled.`);
    const out = findOrder(user, o.order_id);
    events.emit(user.id, out);
    return out;
  }
  function usualOrder(user, restaurant) {
    const rows = db.prepare("SELECT o.*, r.name AS restaurant FROM orders o JOIN restaurants r ON r.id = o.restaurant_id WHERE o.user_id = ? AND o.status != 'CANCELLED' ORDER BY o.created_at DESC LIMIT 50").all(user.id)
      .filter((o) => !restaurant || o.restaurant.toLowerCase().includes(restaurant.toLowerCase()));
    const counts = new Map();
    for (const o of rows) for (const i of JSON.parse(o.items)) {
      const c = counts.get(i.dish_id) ?? { dish_id: i.dish_id, name: i.name, restaurant: o.restaurant, times_ordered: 0 };
      c.times_ordered++; counts.set(i.dish_id, c);
    }
    return { usual: [...counts.values()].sort((a, b) => b.times_ordered - a.times_ordered).slice(0, 3) };
  }

  // The order simulator: moves every order that is due to its next step.
  function advanceOrders() {
    for (const o of db.prepare('SELECT * FROM orders WHERE next_at <= ?').all(now())) {
      const next = STATUSES[STATUSES.indexOf(o.status) + 1];
      db.prepare('UPDATE orders SET status = ?, next_at = ? WHERE id = ?').run(next, next === 'DELIVERED' ? null : now() + stepMs, o.id);
      events.emit(o.user_id, toOrder({ ...o, status: next }));
    }
  }

  return { events, searchRestaurants, getMenu, viewCart, addToCart, updateCart, previewOrder, placeOrder, trackOrder: findOrder, cancelOrder, usualOrder, advanceOrders };
}
