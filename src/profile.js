// Turns what people write ("non-veg", "peanuts", "lactose") into the exact values the dataset uses.
export class UserError extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; this.extra = extra; }
}

export const ALLERGENS = ['dairy', 'gluten', 'soy', 'peanut', 'tree_nut', 'egg', 'shellfish'];
const ALLERGEN_WORDS = {
  dairy: ['dairy', 'milk', 'lactose', 'cheese', 'paneer', 'butter', 'curd', 'cream', 'ghee'],
  gluten: ['gluten', 'wheat', 'maida'],
  soy: ['soy', 'soya', 'soybean', 'tofu'],
  peanut: ['peanut', 'groundnut', 'moongfali', 'nut'],
  tree_nut: ['tree nut', 'tree_nut', 'treenut', 'cashew', 'almond', 'pistachio', 'walnut', 'kaju', 'badam', 'nut'],
  egg: ['egg', 'anda'],
  shellfish: ['shellfish', 'prawn', 'shrimp', 'crab', 'lobster'],
};

export function toAllergens(word) {
  const w = String(word).toLowerCase().trim().replace(/[\s-]+/g, ' ').replace(/s$/, '');
  return ALLERGENS.filter((a) => a === w.replace(' ', '_') || ALLERGEN_WORDS[a].includes(w));
}

export function parseAllergens(list = []) {
  if (!Array.isArray(list)) throw new UserError('bad_profile', 'allergens must be a list.');
  return [...new Set(list.flatMap((x) => {
    const found = toAllergens(x);
    // Failing loudly is safer than quietly ignoring an allergy we cannot check.
    if (!found.length) throw new UserError('bad_profile', `We can't check for "${x}". Supported allergens: ${ALLERGENS.join(', ')}.`);
    return found;
  }))];
}

const DIETS = { veg: 'veg', vegetarian: 'veg', vegan: null, jain: 'jain', eggetarian: 'eggetarian', egg: 'eggetarian', nonveg: 'nonveg', nonvegetarian: 'nonveg' };
export function parseDiet(diet) {
  const d = DIETS[String(diet ?? '').toLowerCase().replace(/[^a-z]/g, '')];
  if (!d) throw new UserError('bad_profile', 'diet must be veg, jain, eggetarian or nonveg.');
  return d;
}

// City centres, used until the user shares an exact location.
export const CITIES = {
  Bengaluru: [12.9716, 77.5946], Mumbai: [19.076, 72.8777], Delhi: [28.6139, 77.209],
  Hyderabad: [17.385, 78.4867], Chennai: [13.0827, 80.2707], Pune: [18.5204, 73.8567],
};
const CITY_ALIASES = { bangalore: 'Bengaluru', bombay: 'Mumbai', 'new delhi': 'Delhi', madras: 'Chennai' };
export function parseCity(city) {
  const c = String(city ?? '').trim().toLowerCase();
  const found = CITY_ALIASES[c] ?? Object.keys(CITIES).find((x) => x.toLowerCase() === c);
  if (!found) throw new UserError('bad_profile', `Twiggy delivers in ${Object.keys(CITIES).join(', ')}.`);
  return found;
}

export function parseProfile(p = {}) {
  const city = parseCity(p.city);
  const budget = p.budget == null || p.budget === '' ? 500 : Number(p.budget);
  if (!Number.isFinite(budget) || budget < 1 || budget > 100000) throw new UserError('bad_profile', 'budget must be between 1 and 100000 rupees.');
  const [lat, lng] = CITIES[city];
  return { city, lat, lng, diet: parseDiet(p.diet), allergens: parseAllergens(p.allergens ?? []), budget: Math.round(budget),
    name: String(p.name ?? 'Guest').trim().slice(0, 60) || 'Guest', address: String(p.address ?? '').trim().slice(0, 200) || `City centre, ${city}` };
}
