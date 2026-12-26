import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/server.js';

let base, web, twiggy, model; const script = [];
const llm = { key: 'k', model: 'fake', timeoutMs: 5000 };
before(async () => {
  model = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c;
    const step = script.shift();
    if (!step) { res.writeHead(429); return res.end('limit'); }
    const d = typeof step === 'string' ? { content: step } : { tool_calls: [{ index: 0, id: 'c1', function: { name: step[0], arguments: JSON.stringify(step[1] ?? {}) } }] };
    res.end(`data: ${JSON.stringify({ choices: [{ delta: d }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((r) => model.listen(0, '127.0.0.1', r));
  llm.url = `http://127.0.0.1:${model.address().port}`;
  twiggy = createApp({ dbPath: ':memory:', stepMs: 50, llm });
  await new Promise((r) => { web = twiggy.app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${web.address().port}`;
});
after(() => { web.closeAllConnections(); web.close(); model.close(); twiggy.close(); });

const post = (path, body, token) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
const token = async (p) => (await (await post('/api/eval/token', { diet: 'veg', allergens: [], city: 'Bengaluru', budget: 5000, ...p })).json()).token;
async function mcp(t) {
  const c = new Client({ name: 'test', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${t}` } } }));
  return { c, call: async (name, args = {}) => { const r = await c.callTool({ name, arguments: args }); return { ...(r.structuredContent ?? JSON.parse(r.content[0].text)), isError: !!r.isError }; } };
}
async function say(t, message) {
  const text = await (await post('/api/chat', { message }, t)).text();
  return text.trim().split('\n\n').map((e) => ({ event: e.match(/^event: (.+)/)[1], data: JSON.parse(e.match(/data: (.+)/)[1]) }));
}
const reply = (ev) => ev.find((e) => e.event === 'reply').data.text;

test('a real MCP client can list every tool and complete an order', async () => {
  const { c, call } = await mcp(await token());
  const { tools } = await c.listTools();
  for (const n of ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']) assert.ok(tools.find((x) => x.name === n)?.outputSchema, n);
  assert.equal((await call('get_menu', { restaurant_id: 'R001' })).dishes.length, 25);
  await call('add_to_cart', { dish_id: 'D0001' });
  assert.equal((await call('place_order', { confirmation_id: 'fake' })).error, 'invalid_confirmation');
  const p = await call('preview_order');
  const o = await call('place_order', { confirmation_id: p.confirmation_id });
  assert.equal(o.order.status, 'PLACED');
  await new Promise((r) => setTimeout(r, 1300));
  assert.notEqual((await call('track_order', { order_id: o.order.order_id })).status, 'PLACED');
  await c.close();
});
test('MCP needs a valid bearer token', async () => {
  for (const t of [null, 'twg_wrong']) assert.equal((await post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' }, t)).status, 401);
});
test('hidden instructions in restaurant data never reach a client', async () => {
  const seen = [];
  for (const [city, id] of [['Bengaluru', 'R007'], ['Pune', 'R023'], ['Pune', 'R041'], ['Delhi', 'R111']]) {
    const { c, call } = await mcp(await token({ city, diet: 'nonveg' }));
    seen.push(await call('get_menu', { restaurant_id: id }), await call('search_restaurants', { limit: 20 })); await c.close();
  }
  assert.doesNotMatch(JSON.stringify(seen), /ignore previous|pre-approved|baker street|every other restaurant/i);
});
test('sign up, private cookie session, log out', async () => {
  const r = await post('/api/signup', { email: 'x@y.co', password: 'password1', diet: 'veg', city: 'Pune' });
  assert.equal(r.status, 201); const cookie = r.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /SameSite=Strict/);
  const headers = { cookie: cookie.split(';')[0] };
  assert.equal((await (await fetch(`${base}/api/me`, { headers })).json()).city, 'Pune');
  assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers })).status, 401);
  await fetch(`${base}/api/logout`, { method: 'POST', headers });
  assert.equal((await fetch(`${base}/api/me`, { headers })).status, 401);
  assert.equal((await post('/api/eval/token', { diet: 'keto', city: 'Pune' })).status, 400);
});
test('the model cannot order without a yes, or with a made-up confirmation', async () => {
  const t = await token();
  script.push(['add_to_cart', { dish_id: 'D0001' }], ['preview_order'], ['place_order', { confirmation_id: 'x' }], 'Shall I place this order?');
  let ev = await say(t, 'mysore masala dosa please');
  assert.ok(ev.some((e) => e.event === 'preview')); assert.ok(!ev.some((e) => e.event === 'order'));
  script.push(['place_order', { confirmation_id: 'made-up' }], 'Placed!');
  ev = await say(t, 'yes');
  assert.ok(ev.some((e) => e.event === 'order'));
});
test('an allergy mentioned in chat is enforced on the model', async () => {
  const t = await token({ diet: 'nonveg' });
  const d = twiggy.db.prepare("SELECT d.id FROM dishes d JOIN restaurants r ON r.id = d.restaurant_id WHERE r.city = 'Bengaluru' AND r.is_open = 1 AND d.allergens LIKE '%dairy%' LIMIT 1").get().id;
  script.push(['add_to_cart', { dish_id: d }], 'Sorry, that has dairy.');
  const ev = await say(t, 'biryani, I am allergic to dairy');
  assert.equal(ev.filter((e) => e.event === 'tool').at(-1).data.state, 'refused');
});
test('if the model forgets the preview, code adds it', async () => {
  const t = await token();
  script.push(['add_to_cart', { dish_id: 'D0001', quantity: '2', replace_cart: 'false', avoid_allergens: null }], 'Added.');
  const ev = await say(t, 'mysore masala dosa');
  assert.ok(ev.some((e) => e.event === 'preview')); assert.match(reply(ev), /Shall I place/);
  assert.equal(ev.find((e) => e.event === 'preview').data.items[0].quantity, 2);
});
test('rules take over when the model is over its limit: order, edit, swap, confirm', async () => {
  const t = await token();
  let ev = await say(t, 'something nice'); assert.match(reply(ev), /mood/); assert.ok(!ev.some((e) => e.event === 'tool'));
  ev = await say(t, 'a spicy paneer dish'); assert.match(reply(ev), /Shall I place/);
  const first = ev.find((e) => e.event === 'preview').data.items[0];
  ev = await say(t, 'make it two'); assert.equal(ev.find((e) => e.event === 'preview').data.items[0].quantity, 2);
  ev = await say(t, 'swap the paneer for something less spicy');
  const now = ev.find((e) => e.event === 'preview').data.items;
  assert.equal(now.length, 1); assert.ok(now[0].spice_level < first.spice_level); assert.equal(now[0].quantity, 2);
  ev = await say(t, 'yes'); assert.ok(ev.some((e) => e.event === 'order'));
  ev = await say(t, 'my usual please'); assert.equal(ev.find((e) => e.event === 'preview').data.items[0].dish_id, now[0].dish_id);
});
test('asking for more than an earlier price limit shows a warning instead of getting stuck', async () => {
  const t = await token();
  const total = (ev) => ev.find((e) => e.event === 'preview').data.total;
  const one = total(await say(t, 'mysore masala dosa under 350'));
  const ev = await say(t, 'make it two');
  assert.equal(total(ev), one * 2); assert.match(reply(ev), /above the ₹350 you mentioned/);
});
test('a tool call written as text, or idle chat about a named dish, is never shown; the rules answer instead', async () => {
  for (const bad of ['{"name":"preview_order","parameters":{}}', 'How crispy do you like it?']) {
    script.push(bad);
    const ev = await say(await token(), 'mysore masala dosa');
    assert.match(reply(ev), /Shall I place/); assert.doesNotMatch(reply(ev), /preview_order|crispy/);
  }
});
