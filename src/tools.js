// The Twiggy tools. The MCP server, the web API and Genie all use this one table.
import * as z from 'zod';
import { ALLERGENS } from './profile.js';

const qty = z.number().int().min(1).max(20);
const dishId = z.string().max(20).describe('Dish id, for example D0001');
const avoid = z.array(z.string().max(40)).max(10).optional().describe(`Extra allergens to avoid for this request, on top of the profile: ${ALLERGENS.join(', ')}`);
const dish = { id: z.string(), name: z.string(), price: z.number(), veg_type: z.string(), jain_friendly: z.boolean(), spice_level: z.number(), allergens: z.array(z.string()), rating: z.number(), eta_minutes: z.number() };
const cart = {
  restaurant: z.object({ id: z.string(), name: z.string() }).nullable(),
  items: z.array(z.object({ dish_id: z.string(), name: z.string(), price: z.number(), quantity: z.number(), line_total: z.number(), spice_level: z.number(), allergens: z.array(z.string()) })),
  total: z.number(), eta_minutes: z.number().nullable(), budget: z.number(), over_budget: z.boolean(),
};
const order = { order_id: z.string(), status: z.string(), restaurant_id: z.string(), items: z.array(z.object({ dish_id: z.string(), name: z.string(), price: z.number(), quantity: z.number() })), total: z.number(), address: z.string(), eta_minutes: z.number(), placed_at: z.string() };

export const TOOLS = {
  search_restaurants: {
    description: "Find dishes from open restaurants in the user's city. Results already respect the user's diet and allergens. hidden_for_safety counts matches left out because of them.",
    input: {
      query: z.string().max(100).optional().describe('Dish or restaurant words, for example "paneer biryani"'),
      cuisine: z.string().max(40).optional().describe('South Indian, North Indian, Chinese, Street Food, Healthy, Seafood, Biryani or Desserts'),
      veg_only: z.boolean().optional(), max_price: z.number().positive().optional().describe('Highest price of one dish in rupees'),
      min_rating: z.number().min(0).max(5).optional(), max_eta_minutes: z.number().positive().optional(),
      min_spice: z.number().int().min(1).max(5).optional().describe('4 or more for spicy'), max_spice: z.number().int().min(1).max(5).optional().describe('2 or less for mild'),
      avoid_allergens: avoid, limit: z.number().int().min(1).max(20).optional(),
    },
    output: { city: z.string(), restaurants: z.array(z.object({ id: z.string(), name: z.string(), cuisine: z.string(), rating: z.number(), is_open: z.boolean(), distance_km: z.number(), eta_minutes: z.number(), dishes: z.array(z.object(dish)) })), total_matches: z.number(), hidden_for_safety: z.number(), hidden_example: z.string().nullable(), closed_matches: z.number() },
    readOnly: true, run: (shop, user, a) => shop.searchRestaurants(user, a),
  },
  get_menu: {
    description: 'Full menu of one restaurant. Dishes with allowed=false cannot be ordered by this user.',
    input: { restaurant_id: z.string().max(20).describe('Restaurant id, for example R001') },
    output: { restaurant: z.object({ id: z.string(), name: z.string(), city: z.string(), cuisine: z.string(), rating: z.number(), open_hours: z.string(), is_open: z.boolean() }), dishes: z.array(z.object({ ...dish, allowed: z.boolean(), blocked_reason: z.string().nullable() })) },
    readOnly: true, run: (shop, user, a) => shop.getMenu(user, a.restaurant_id),
  },
  add_to_cart: {
    description: "Add a dish. Refuses anything against the user's diet or allergens. A cart holds food from one restaurant.",
    input: { dish_id: dishId, quantity: qty.optional().describe('Defaults to 1'), replace_cart: z.boolean().optional().describe('Empty the cart first if it is from another restaurant'), avoid_allergens: avoid },
    output: cart, run: (shop, user, a) => shop.addToCart(user, a),
  },
  update_cart: {
    description: 'Set the quantity of a dish already in the cart. Use 0 to remove it.',
    input: { dish_id: dishId, quantity: z.number().int().min(0).max(20) }, output: cart, run: (shop, user, a) => shop.updateCart(user, a),
  },
  view_cart: { description: 'Show the cart.', input: {}, output: cart, readOnly: true, run: (shop, user) => shop.viewCart(user) },
  preview_order: {
    description: 'Check the cart and get a confirmation id, valid for 5 minutes. Show the result to the user and wait for a clear yes.',
    input: { max_total: z.number().positive().optional().describe('Refuse if the total is above this many rupees'), avoid_allergens: avoid },
    output: { ...cart, address: z.string(), warnings: z.array(z.string()), needs_second_confirmation: z.boolean(), confirmation_id: z.string(), expires_at: z.string(), next_step: z.string() },
    run: (shop, user, a) => shop.previewOrder(user, a),
  },
  place_order: {
    description: 'Place the order. Only call this after the user said yes to the preview. Above ₹2,000 it returns placed=false with a new confirmation id: ask the user again before using it.',
    input: { confirmation_id: z.string().max(100).describe('From preview_order'), accept_over_budget: z.boolean().optional().describe('true only if the user agreed to go over their budget') },
    output: { placed: z.boolean(), order: z.object(order).nullable(), needs_second_confirmation: z.boolean(), message: z.string(), confirmation_id: z.string().nullable(), expires_at: z.string().nullable() },
    run: (shop, user, a) => shop.placeOrder(user, a),
  },
  track_order: { description: 'Status of an order. Without an id, the latest order.', input: { order_id: z.string().max(40).optional() }, output: order, readOnly: true, run: (shop, user, a) => shop.trackOrder(user, a.order_id) },
  cancel_order: { description: 'Cancel an order before the kitchen starts preparing it. Without an id, the latest order.', input: { order_id: z.string().max(40).optional() }, output: order, run: (shop, user, a) => shop.cancelOrder(user, a.order_id) },
  get_usual_order: {
    description: 'Dishes this user orders most often, optionally from one restaurant.',
    input: { restaurant: z.string().max(60).optional() },
    output: { usual: z.array(z.object({ dish_id: z.string(), name: z.string(), restaurant: z.string(), times_ordered: z.number() })) },
    readOnly: true, run: (shop, user, a) => shop.usualOrder(user, a.restaurant),
  },
};

export function runTool(shop, user, name, args = {}) {
  return TOOLS[name].run(shop, user, z.object(TOOLS[name].input).parse(args));
}
