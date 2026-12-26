// Reads the parts of a message that must never depend on an AI model:
// allergies, price and time limits, and whether the user really said yes.
import { readFileSync } from 'node:fs';
import { toAllergens } from './profile.js';

const SIZE_WORDS = new Set(['veg', 'special', 'large', 'regular', 'combo', 'bowl', 'fry']);
const FOOD = new Set(JSON.parse(readFileSync(new URL('../data/dishes.json', import.meta.url), 'utf8'))
  .flatMap((d) => d.name.toLowerCase().split(/[^a-z]+/)).filter((w) => w.length > 2 && !SIZE_WORDS.has(w)));
const RESTAURANTS = JSON.parse(readFileSync(new URL('../data/restaurants.json', import.meta.url), 'utf8')).map((r) => r.name);
const CUISINES = [
  [/\bsouth indian\b/, 'South Indian'], [/\bnorth indian\b/, 'North Indian'], [/\b(chinese|indo-?chinese)\b/, 'Chinese'],
  [/\b(street food|chaat|snacks?)\b/, 'Street Food'], [/\b(healthy|light|halka|diet food)\b/, 'Healthy'], [/\bsea ?food\b/, 'Seafood'],
  [/\b(desserts?|sweets?|mithai|meetha)\b/, 'Desserts'],
];
const NUMBERS = { one: 1, ek: 1, two: 2, couple: 2, do: 2, three: 3, teen: 3, four: 4, char: 4, five: 5, paanch: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, dozen: 12 };
const NUM = `(\\d{1,3}|${Object.keys(NUMBERS).filter((n) => n !== 'do').join('|')})`;
const toNumber = (w) => NUMBERS[w] ?? Number(w);

export function understand(message) {
  const text = message.toLowerCase().replace(/[’‘]/g, "'").trim();
  let rest = ` ${text} `;
  const take = (re) => { const m = rest.match(re); if (m) rest = rest.replace(re, ' '); return m; };

  const avoid = new Set();
  const collect = (list) => list.split(/,|\band\b|\bor\b|\baur\b|&/).forEach((w) => toAllergens(w.trim()).forEach((a) => avoid.add(a)));
  const WORDS = "((?:[a-z_]+(?: nuts?)?)(?:\\s*(?:,|and|or|aur|&)\\s*(?!no\\b|without\\b|avoid\\b)[a-z_]+(?: nuts?)?)*)";
  for (const m of text.matchAll(new RegExp(`(?:\\bno|\\bwithout(?: any)?|allergic to|allergy to|allergies:?|avoid|can't (?:eat|have)|bina)\\s+${WORDS}`, 'g'))) collect(m[1]);
  for (const m of text.matchAll(/\b([a-z]+(?: nut)?)[\s-]*(?:free|allergy|nahi)\b/g)) collect(m[1]);
  // Food named only to avoid it must not become a search word.
  rest = rest.replace(new RegExp(`(?:\\bno|\\bwithout(?: any)?|allergic to|allergy to|allergies:?|avoid|can't (?:eat|have)|bina)\\s+${WORDS}`, 'g'),
    (phrase) => phrase.split(/([\s,&]+)/).filter((w) => !toAllergens(w).length).join(''))
    .replace(/\b[a-z]+[\s-]*free\b/g, ' ');

  const eta = take(/\b(?:in|within|under|less than|arrives? in)?\s*(\d{1,3})\s*(?:min|mins|minutes|minute)\b/);
  const max = take(/\b(?:under|below|within|less than|max(?:imum)?|upto|up to|not more than|budget(?: of| is)?)\s*(?:₹|rs\.?|inr)?\s*(\d{2,6})\b/) ?? take(/(?:₹|rs\.?\s*)(\d{2,6})\b/) ?? take(/\b(\d{2,6})\s*(?:₹|rs|rupees|rupaye|ke andar)\b/);
  const restaurant = [...RESTAURANTS].sort((a, b) => b.length - a.length).find((n) => new RegExp(`\\b${n.toLowerCase()}\\b`).test(rest)) ?? null;
  if (restaurant) rest = rest.replace(restaurant.toLowerCase(), ' ');
  // A restaurant name that is not in our list, such as "Spice House 7".
  const unknownRestaurant = !restaurant ? take(/\bfrom (?:the )?([a-z']+(?: [a-z']+)? \d{1,3})\b/)?.[1] ?? null : null;

  const mild = take(/\b(less spicy|not (?:too |so |very )?spicy|mild|kam (?:teekha|spicy|mirchi)|milder)\b/);
  const spicy = !mild && take(/\b(spicy|teekha|hot and spicy|extra hot)\b/);
  const cuisine = CUISINES.find(([re]) => re.test(rest))?.[1] ?? null;
  const food = [...new Set((rest.match(/[a-z]+/g) ?? []).map((w) => (FOOD.has(w) ? w : w.replace(/s$/, ''))).filter((w) => FOOD.has(w)))];
  const count = rest.match(new RegExp(`\\b${NUM}\\b`)) ?? rest.match(/\b(do)\b(?= (?:plate|biryani|kar|chahiye|bhej))/);

  const yes = /^(yes|yeah|yep|yup|y|sure|ok(ay)?|confirm(ed)?|haan?|han ji|ji|theek hai|place (it|the order)|go ahead|do it|order it|kar do)\b/.test(text)
    && !/\b(but|not|don't|dont|wait|change|instead|swap|remove|add|make it|nahi|mat)\b/.test(text) && text.length < 60;
  return {
    text, avoid: [...avoid], maxTotal: max ? Number(max[1]) : null, maxEta: eta ? Number(eta[1]) : null, restaurant, unknownRestaurant, cuisine, food,
    minSpice: spicy ? 4 : null, maxSpice: mild ? 2 : null, quantity: count ? toNumber(count[1]) : null, yes,
    no: /^(no|nope|nahi|cancel|stop|don't|not now)\b/.test(text) && !avoid.size && !food.length,
  };
}

// Ask or act? Act when there is at least one thing to search for. Otherwise ask one question.
export function clarifyingQuestion(u, cartHasItems) {
  const editing = /\b(make it|instead|swap|replace|change|remove|another|one more|extra|less|same|usual|track|where|status|cancel|cart|menu)\b/.test(u.text);
  if (/\b(make it|one more|another|swap|replace|remove|instead)\b/.test(u.text) && !cartHasItems && !u.food.length)
    return 'Your cart is empty, so I’m not sure what to change. Which dish would you like?';
  if (editing || u.food.length || u.cuisine || u.restaurant || u.unknownRestaurant || u.maxTotal || u.maxEta || u.minSpice || u.maxSpice || u.avoid.length) return null;
  if (/\b(jain|veg|vegetarian|vegan)\b/.test(u.text) && /\b(food|meal|lunch|dinner|thali)\b/.test(u.text)) return null;
  return 'What are you in the mood for: something spicy, something light, a biryani, or a dessert?';
}
