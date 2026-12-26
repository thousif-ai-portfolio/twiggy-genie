// Genie, Twiggy's own agent. It is an MCP client: it can only do what the MCP tools allow.
// Two planners share the same guards: an AI model, and simple rules for when no model is available.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from './mcp.js';
import { understand, clarifyingQuestion } from './understand.js';
import { planWithRules } from './rules.js';
import { planWithModel } from './model.js';

const CHANGES = new Set(['add_to_cart', 'update_cart', 'place_order', 'cancel_order']);
export const newChat = () => ({ history: [], avoid: [], maxTotal: null, pending: null, lastFilters: null, busy: false });

export async function chat({ shop, getUser, state, message, emit, llm }) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(shop, getUser);
  const client = new Client({ name: 'genie', version: '1.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

  const said = understand(message);
  state.avoid = [...new Set([...state.avoid, ...said.avoid])]; // An allergy mentioned once counts for the whole chat.
  if (said.maxTotal) state.maxTotal = said.maxTotal;
  const mayPlace = said.yes && state.pending; // Yes only counts for a preview shown before this message.
  const run = { calls: 0, changed: false, previewed: false, placed: false, usage: { input: 0, output: 0 }, planner: null };

  const cart = shop.viewCart(getUser());
  // "Make it two" after "under 300" is a new wish: show the new total with a warning instead of refusing it.
  const asksForMore = cart.items.length > 0 && !said.maxTotal && /\b(make it|one more|another)\b/.test(said.text);

  // Every tool call, from either planner, passes through here.
  async function call(name, args = {}) {
    args = tidy(args);
    if (name === 'search_restaurants' || name === 'add_to_cart' || name === 'preview_order') args.avoid_allergens = [...new Set([...(args.avoid_allergens ?? []), ...state.avoid])];
    if (name === 'preview_order') { delete args.max_total; if (state.maxTotal && !asksForMore) args.max_total = state.maxTotal; }
    let out;
    if (name === 'place_order' && (!mayPlace || run.placed)) {
      out = { error: 'needs_yes', message: 'Not placed. Show the preview and wait for the user to say yes.' };
    } else {
      // The confirmation id comes from our own record, never from the model.
      if (name === 'place_order') { args = { confirmation_id: state.pending.id, accept_over_budget: state.pending.overBudget }; run.placed = true; }
      const id = ++run.calls;
      emit('tool', { id, name, args, state: 'running' });
      const r = await client.callTool({ name, arguments: args });
      out = r.structuredContent ?? parse(r.content?.[0]?.text);
      if (name === 'preview_order' && !out.error && state.maxTotal && out.total > state.maxTotal) out.warnings.push(`This is above the ₹${state.maxTotal} you mentioned.`);
      emit('tool', { id, name, state: out.error ? 'refused' : 'done', result: summary(name, out) });
    }
    if (!out.error) {
      if (CHANGES.has(name)) run.changed = true;
      if (name === 'add_to_cart' || name === 'update_cart') { state.pending = null; run.previewed = false; run.previewError = null; emit('cart', out); }
      if (name === 'preview_order') { state.pending = { id: out.confirmation_id, overBudget: out.over_budget }; run.previewed = true; emit('preview', out); }
      if (name === 'place_order') {
        state.pending = out.placed ? null : { id: out.confirmation_id, overBudget: true };
        if (out.placed) { state.maxTotal = null; emit('order', out.order); emit('cart', await call('view_cart')); }
      }
    } else if (name === 'place_order' && out.error !== 'needs_yes') state.pending = null;
    else if (name === 'preview_order') run.previewError = out.message;
    return out;
  }

  try {
    let reply = said.yes ? null : clarifyingQuestion(said, cart.items.length > 0);
    if (reply) run.planner = 'question';
    if (!reply && llm) {
      try {
        const answer = await planWithModel({ llm, client, call, state, message, user: getUser(), cart, emit, usage: run.usage });
        // Naming a dish is enough to act on. If the model only chatted, the rules do the search.
        const named = said.food.length || said.cuisine || said.restaurant;
        if (!run.calls && named && !cart.items.length && !message.includes('?')) throw new Error('named a dish but nothing was searched');
        reply = answer;
        run.planner = 'model';
      } catch (err) {
        console.warn('Model unavailable, using rules:', err.message);
        emit('reset', {});
        if (run.changed) reply = 'I had trouble finishing that. Your cart shows exactly what I changed. What would you like to do next?';
      }
    }
    if (!reply) { reply = await planWithRules({ call, said, state, cart }); run.planner = 'rules'; }
    // The user must always see a real preview after the cart changes, even if the planner forgot.
    const now = shop.viewCart(getUser());
    if (run.changed && now.items.length && !run.previewed && !state.pending) {
      const p = run.previewError ? { error: true, message: run.previewError } : await call('preview_order');
      if (!p.error) reply += ' Shall I place this order?';
      else if (!reply.includes(p.message)) reply += ` ${p.message}`;
    }
    state.history.push({ role: 'user', content: message }, { role: 'assistant', content: reply });
    state.history = state.history.slice(-16);
    emit('reply', { text: reply, planner: run.planner });
    return { reply, ...run };
  } finally { await client.close(); await server.close(); }
}

// Smaller models often send "300" or "true" as text, or null for a field they don't need.
const tidy = (args) => Object.fromEntries(Object.entries(args).filter(([, v]) => v !== null && v !== '')
  .map(([k, v]) => [k, k !== 'query' && typeof v === 'string' && /^(true|false|\d+(\.\d+)?)$/.test(v) ? JSON.parse(v) : v]));
const parse = (t) => { try { return JSON.parse(t); } catch { return { error: 'bad_input', message: String(t ?? 'The tool failed.').slice(0, 300) }; } };
function summary(name, out) {
  if (out.error) return out.message;
  if (name === 'search_restaurants') return `${out.total_matches} places found${out.hidden_for_safety ? `, ${out.hidden_for_safety} dishes hidden for your diet or allergies` : ''}`;
  if (name === 'get_menu') return `${out.dishes.length} dishes at ${out.restaurant.name}`;
  if (name === 'place_order') return out.message;
  if (name === 'track_order' || name === 'cancel_order') return `${out.order_id}: ${out.status}`;
  if (name === 'get_usual_order') return out.usual.map((u) => u.name).join(', ') || 'No past orders';
  return `₹${out.total}, ${out.items.length} ${out.items.length === 1 ? 'dish' : 'dishes'}`;
}
