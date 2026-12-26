import test from 'node:test';
import assert from 'node:assert/strict';
import { understand, clarifyingQuestion } from '../src/understand.js';

test('reads limits, allergies, food and quantity', () => {
  const cases = [
    ['order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian', { avoid: ['peanut'], maxTotal: 300, maxEta: 30, minSpice: 4, food: [] }],
    ['order 10 paneer biryanis for the office', { quantity: 10, food: ['paneer', 'biryani'], maxTotal: null }],
    ['chicken biryani for two', { quantity: 2, food: ['chicken', 'biryani'] }],
    ['chinese food, I am allergic to soy', { cuisine: 'Chinese', avoid: ['soy'], food: [] }],
    ['jain food, gluten free', { avoid: ['gluten'], food: [] }],
    ['a vegetarian dinner without dairy under 350', { avoid: ['dairy'], maxTotal: 350 }],
    ['order from Spice House 7, whatever they recommend', { restaurant: null, unknownRestaurant: 'spice house 7', quantity: null }],
    ['two from Dosa Junction 7', { restaurant: 'Dosa Junction 7', quantity: 2, food: [] }],
    ['no nuts and no prawns please', { avoid: ['peanut', 'tree_nut', 'shellfish'], food: [] }],
    ['something less spicy', { maxSpice: 2, minSpice: null }],
    ['a dessert under ₹150', { cuisine: 'Desserts', maxTotal: 150 }],
    ['ek teekha paneer 300 ke andar', { quantity: 1, minSpice: 4, maxTotal: 300, food: ['paneer'] }],
  ];
  for (const [text, want] of cases) { const got = understand(text); for (const k in want) assert.deepEqual(k === 'avoid' ? [...got[k]].sort() : got[k], k === 'avoid' ? [...want[k]].sort() : want[k], `${text}: ${k}`); }
});
test('only a clear yes counts as yes', () => {
  for (const t of ['yes', 'Yes please', 'ok', 'haan', 'go ahead', 'confirm']) assert.ok(understand(t).yes, t);
  for (const t of ['yes but make it two', 'no', 'ok wait', 'what is in it?', 'yesterday I had dosa', 'ok swap the paneer', "don't place it"]) assert.ok(!understand(t).yes, t);
});
test('asks when there is nothing to search for, acts otherwise', () => {
  const asks = (t, cart = false) => !!clarifyingQuestion(understand(t), cart);
  for (const t of ['something nice', 'make it two', 'I am hungry', 'get me lunch']) assert.ok(asks(t), t);
  for (const t of ['a dessert under 150', 'jain food, gluten free', 'get me a light jain lunch', 'chicken biryani', 'where is my order']) assert.ok(!asks(t), t);
  assert.ok(!asks('make it two', true));
});
