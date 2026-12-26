// A small planner without AI. It keeps Genie working when the model is missing or over its limit.
const say = (cart) => cart.items.map((i) => `${i.quantity} × ${i.name}`).join(', ');
const reason = (r) => (r.hidden_for_safety ? ` I left out ${r.hidden_for_safety} ${r.hidden_for_safety === 1 ? 'dish' : 'dishes'} because of your diet or allergies (for example, ${r.hidden_example}).` : '');

export async function planWithRules({ call, said, state, cart }) {
  const { text } = said;
  if (said.yes) {
    if (!state.pending) return cart.items.length ? preview(call, 'Let me check your cart first.') : 'There’s nothing waiting for a yes. What would you like to eat?';
    const out = await call('place_order');
    if (out.error) return `I couldn’t place it: ${out.message}`;
    if (!out.placed) return `This order is above ₹2,000, so please confirm once more. Should I really place it?`;
    return `Done! Order ${out.order.order_id} is placed. It should arrive in about ${out.order.eta_minutes} minutes.`;
  }
  if (/\b(track|where('s| is)|status|kahan)\b/.test(text)) {
    const o = await call('track_order');
    return o.error ? o.message : `Order ${o.order_id} is ${o.status.toLowerCase().replaceAll('_', ' ')}.`;
  }
  if (/\bcancel\b/.test(text) && !(state.pending && !/\border\b/.test(text))) {
    const o = await call('cancel_order');
    return o.error ? o.message : `Order ${o.order_id} is cancelled.`;
  }
  if (said.no) { state.pending = null; return cart.items.length ? 'Okay, I won’t order that. What would you like to change?' : 'Okay. What would you like instead?'; }
  if (/\busual\b/.test(text)) {
    const u = await call('get_usual_order', said.restaurant ? { restaurant: said.restaurant } : {});
    if (!u.usual.length) return 'I don’t know your usual yet, because you have no past orders. What would you like?';
    const added = await call('add_to_cart', { dish_id: u.usual[0].dish_id, quantity: said.quantity ?? 1, replace_cart: true });
    return added.error ? added.message : preview(call, `Your usual from ${u.usual[0].restaurant}.`);
  }

  const words = (n) => n.toLowerCase().split(/[^a-z]+/);
  const mentioned = cart.items.find((i) => said.food.some((f) => words(i.name).includes(f)));
  const target = mentioned ?? cart.items.at(-1);
  if (cart.items.length && /\bremove\b/.test(text)) {
    const c = await call('update_cart', { dish_id: target.dish_id, quantity: 0 });
    if (c.error) return c.message;
    return c.items.length ? preview(call, `Removed ${target.name}.`) : `Removed ${target.name}. Your cart is empty now. What would you like?`;
  }
  if (cart.items.length && /\b(make it|one more|another|quantity)\b/.test(text) && (said.quantity || /\banother\b/.test(text)) && (mentioned || !said.food.length)) {
    const more = /\b(one more|another)\b/.test(text);
    const c = await call('update_cart', { dish_id: target.dish_id, quantity: more ? target.quantity + 1 : said.quantity });
    return c.error ? c.message : preview(call, `Updated ${target.name}.`);
  }
  if (cart.items.length && /\b(swap|replace|change|instead|less spicy|milder)\b/.test(text)) return swap({ call, said, state, target });

  if (said.unknownRestaurant) return `I can’t find “${title(said.unknownRestaurant)}” on Twiggy. Shall I look for something similar, or would you like another restaurant?`;
  return order({ call, said, state });
}

const title = (s) => s.replace(/\b[a-z]/g, (c) => c.toUpperCase());
const pick = (r) => r.restaurants?.[0]?.dishes[0] && { ...r.restaurants[0].dishes[0], restaurant: r.restaurants[0].name };

async function preview(call, intro) {
  const p = await call('preview_order');
  if (p.error) return `${intro} ${p.message}`;
  return `${intro} That’s ${say(p)} from ${p.restaurant.name}, ₹${p.total}, in about ${p.eta_minutes} minutes.${p.warnings.map((w) => ` ${w}`).join('')} Shall I place this order?`;
}

async function order({ call, said, state }) {
  const quantity = said.quantity ?? 1;
  const filters = {
    query: [said.restaurant, ...said.food].filter(Boolean).join(' ') || undefined, cuisine: said.cuisine ?? undefined, min_spice: said.minSpice ?? undefined, max_spice: said.maxSpice ?? undefined,
    max_eta_minutes: said.maxEta ?? undefined, max_price: said.maxTotal ? Math.max(1, said.maxTotal / quantity) : undefined,
  };
  const found = await call('search_restaurants', filters);
  if (found.error) return found.message;
  let best = pick(found);
  let intro = `I found ${best?.name} at ${best?.restaurant}.${reason(found)}`;
  if (!best) {
    const wanted = said.food.join(' ') || (said.cuisine === 'Desserts' ? 'a dessert' : said.cuisine && `${said.cuisine} food`) || 'something';
    // Look for something similar first: "paneer biryani" becomes any biryani, then any paneer dish.
    // Price, time and safety rules are never loosened.
    const similar = said.food.length > 1 ? [...said.food].reverse().map((f) => ({ ...filters, query: [said.restaurant, f].filter(Boolean).join(' ') })) : [];
    if (found.hidden_for_safety) similar.push({ ...filters, query: said.restaurant ?? undefined, cuisine: undefined });
    for (const f of similar) {
      const near = await call('search_restaurants', f);
      best = near.error ? null : pick(near);
      if (best) break;
    }
    if (!best) return nothingFits({ call, found, filters, wanted });
    intro = `I couldn’t find ${wanted} that’s right for you.${reason(found)} Here’s the closest I found.`;
  }
  state.lastFilters = filters;
  const added = await call('add_to_cart', { dish_id: best.id, quantity, replace_cart: true });
  return added.error ? added.message : preview(call, intro);
}

async function nothingFits({ call, found, filters, wanted }) {
  const start = `I couldn’t find ${wanted} that fits everything you asked for.${reason(found)}`;
  if (!filters.max_price && !filters.max_eta_minutes) return `${start} Would you like something else?`;
  const wider = await call('search_restaurants', { ...filters, max_price: undefined, max_eta_minutes: undefined, limit: 20 });
  const options = wider.error ? [] : wider.restaurants.flatMap((r) => r.dishes.map((d) => ({ ...d, restaurant: r.name }))).sort((a, b) => a.price - b.price);
  if (!options.length) return `${start} Would you like something else?`;
  return `${start} The closest is ${options[0].name} at ${options[0].restaurant}: ₹${options[0].price}, about ${options[0].eta_minutes} minutes. Which limit should I change?`;
}

async function swap({ call, said, state, target }) {
  const filters = { ...state.lastFilters, query: undefined, min_spice: undefined, ...(said.cuisine && { cuisine: said.cuisine }) };
  const oldWords = target.name.toLowerCase().split(/[^a-z]+/);
  const wanted = said.food.filter((f) => !oldWords.includes(f));
  if (wanted.length) { filters.query = wanted.join(' '); filters.cuisine = undefined; }
  if (said.maxSpice) filters.max_spice = Math.max(1, Math.min(5, target.spice_level - 1));
  if (said.minSpice) filters.min_spice = said.minSpice;
  if (said.maxTotal) filters.max_price = said.maxTotal / target.quantity;
  const found = await call('search_restaurants', { ...filters, limit: 10 });
  const options = found.error ? [] : found.restaurants.flatMap((r) => r.dishes.map((d) => ({ ...d, restaurant: r.name }))).filter((d) => d.id !== target.dish_id && d.name !== target.name);
  if (!options.length) return `I couldn’t find a safe swap for ${target.name}.${found.error ? '' : reason(found)} I’ve kept your cart as it was.`;
  const added = await call('add_to_cart', { dish_id: options[0].id, quantity: target.quantity, replace_cart: true });
  if (added.error) return added.message;
  if (added.items.some((i) => i.dish_id === target.dish_id)) await call('update_cart', { dish_id: target.dish_id, quantity: 0 });
  return preview(call, `Swapped ${target.name} for ${options[0].name}.`);
}
