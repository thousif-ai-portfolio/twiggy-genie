import express from 'express';
import { ZodError } from 'zod';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { createUsers } from './users.js';
import { createCommerce } from './commerce.js';
import { runTool } from './tools.js';
import { handleMcp } from './mcp.js';
import { chat, newChat } from './genie.js';
import { llmFromEnv } from './model.js';
import { UserError } from './profile.js';

const HTTP_STATUS = { bad_login: 401, not_found: 404, email_taken: 409, too_late: 409, cart_changed: 409, slow_down: 429 };

export function createApp({ dbPath, stepMs, llm = llmFromEnv() } = {}) {
  const db = openDb(dbPath);
  const users = createUsers(db);
  const shop = createCommerce(db, { stepMs });
  const chats = new Map(); // Chat history lives in memory. Orders and profiles are in the database.
  const app = express();
  app.set('trust proxy', 1).disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({ 'x-content-type-options': 'nosniff', 'referrer-policy': 'same-origin', 'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'" });
    next();
  });
  app.use(express.json({ limit: '50kb' }));

  const hits = new Map();
  setInterval(() => hits.clear(), 60_000).unref();
  const limit = (name, max) => (req, res, next) => {
    const key = `${name}:${req.user?.id ?? req.ip}`;
    hits.set(key, (hits.get(key) ?? 0) + 1);
    next(hits.get(key) > max ? new UserError('slow_down', 'Too many requests. Wait a minute and try again.') : undefined);
  };
  const cookie = { httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production', path: '/' };
  const bearer = (req) => req.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1];
  const sessionToken = (req) => bearer(req) ?? req.get('cookie')?.match(/(?:^|;\s*)twiggy=([^;]+)/)?.[1];
  const signedIn = (req, res, next) => {
    req.user = users.userFromToken(sessionToken(req));
    if (!req.user) return res.status(401).json({ error: 'signed_out', message: 'Please log in.' });
    next();
  };
  const publicUser = ({ id, name, email, address, city, diet, allergens, budget }) => ({ id, name, email, address, city, diet, allergens, budget });
  const startSession = (res, user, status) => res.status(status).cookie('twiggy', users.createToken(user.id), { ...cookie, maxAge: 45 * 864e5 }).json(publicUser(user));

  app.get('/health', (req, res) => res.json({ ok: true, ai: llm?.model ?? 'rules only' }));
  app.post('/api/signup', limit('auth', 20), async (req, res) => startSession(res, await users.signUp(req.body ?? {}), 201));
  app.post('/api/login', limit('auth', 20), async (req, res) => startSession(res, await users.logIn(req.body ?? {}), 200));
  app.post('/api/logout', signedIn, (req, res) => { users.deleteToken(sessionToken(req)); chats.delete(req.user.id); res.clearCookie('twiggy', cookie).json({ ok: true }); });
  app.get('/api/me', signedIn, (req, res) => res.json(publicUser(req.user)));
  app.put('/api/me', signedIn, (req, res) => res.json(publicUser(users.updateProfile(req.user.id, req.body ?? {}))));
  app.post('/api/token', signedIn, limit('token', 10), (req, res) => res.status(201).json({ token: users.createToken(req.user.id) }));
  // Required by the Round 2 brief: gives automated tests a fresh user with this profile.
  app.post('/api/eval/token', limit('eval', 120), (req, res) => res.json({ token: users.createToken(users.createTestUser(req.body ?? {}).id) }));

  const numbers = (q) => Object.fromEntries(Object.entries(q).map(([k, v]) => [k, k === 'avoid_allergens' ? String(v).split(',') : k === 'veg_only' ? v === 'true' : /^(max|min)_|^limit$/.test(k) ? Number(v) : v]));
  const rest = (method, path, tool, args) => app[method](path, signedIn, limit('api', 240), (req, res) => res.json(runTool(shop, req.user, tool, args(req))));
  rest('get', '/api/restaurants', 'search_restaurants', (r) => numbers(r.query));
  rest('get', '/api/restaurants/:id/menu', 'get_menu', (r) => ({ restaurant_id: r.params.id }));
  rest('get', '/api/cart', 'view_cart', () => ({}));
  rest('post', '/api/cart/items', 'add_to_cart', (r) => r.body);
  rest('put', '/api/cart/items/:id', 'update_cart', (r) => ({ dish_id: r.params.id, quantity: r.body?.quantity }));
  rest('post', '/api/orders/preview', 'preview_order', (r) => r.body);
  rest('post', '/api/orders', 'place_order', (r) => r.body);
  rest('get', '/api/orders/latest', 'track_order', () => ({}));
  rest('get', '/api/orders/:id', 'track_order', (r) => ({ order_id: r.params.id }));
  rest('post', '/api/orders/:id/cancel', 'cancel_order', (r) => ({ order_id: r.params.id }));

  const stream = (res) => {
    res.set({ 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' }).flushHeaders();
    return (event, data) => { if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
  };
  app.post('/api/chat', signedIn, limit('chat', 30), async (req, res) => {
    const message = typeof req.body?.message === 'string' ? req.body.message.trim().slice(0, 500) : '';
    if (!message) throw new UserError('bad_input', 'Type a message first.');
    if (chats.size > 1000) chats.delete(chats.keys().next().value);
    const state = chats.get(req.user.id) ?? newChat();
    chats.set(req.user.id, state);
    if (state.busy) throw new UserError('slow_down', 'Genie is still answering your last message.');
    state.busy = true;
    const emit = stream(res);
    try { await chat({ shop, getUser: () => users.getUser(req.user.id), state, message, emit, llm }); } catch (err) {
      console.error(err); emit('failed', { message: 'Something went wrong. Please try again.' });
    } finally { state.busy = false; res.end(); }
  });
  app.get('/api/events', signedIn, (req, res) => {
    const emit = stream(res);
    const onOrder = (o) => emit('order', o);
    shop.events.on(req.user.id, onOrder);
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => { clearInterval(ping); shop.events.off(req.user.id, onOrder); });
  });

  // MCP accepts only a bearer token, never the website cookie.
  app.all('/mcp', (req, res, next) => {
    req.user = users.userFromToken(bearer(req));
    if (!req.user) return res.status(401).set('www-authenticate', 'Bearer realm="twiggy"').json({ jsonrpc: '2.0', error: { code: -32001, message: 'Send a valid bearer token. See the README.' }, id: null });
    next();
  }, limit('mcp', 300), (req, res) => {
    if (req.method !== 'POST') return res.status(405).set('allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Use POST.' }, id: null });
    return handleMcp(shop, () => users.getUser(req.user.id), req, res);
  });

  app.use(express.static(fileURLToPath(new URL('../public', import.meta.url))));
  app.use((req, res) => res.status(404).json({ error: 'not_found', message: 'Not found.' }));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof UserError) return res.status(HTTP_STATUS[err.code] ?? 400).json({ error: err.code, message: err.message });
    if (err instanceof ZodError) return res.status(400).json({ error: 'bad_input', message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    if (err.status >= 400 && err.status < 500) return res.status(err.status).json({ error: 'bad_input', message: 'The request could not be read.' });
    console.error(err);
    res.status(500).json({ error: 'server_error', message: 'Something went wrong. Please try again.' });
  });

  const simulator = setInterval(() => shop.advanceOrders(), 1000).unref();
  return { app, db, users, shop, llm, close: () => { clearInterval(simulator); db.close(); } };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.PORT ?? 3000);
  const { app, llm } = createApp({ dbPath: process.env.DB_PATH ?? 'twiggy.db', stepMs: Number(process.env.STEP_SECONDS ?? 20) * 1000 });
  app.listen(port, () => console.log(`Twiggy is on http://localhost:${port} (Genie: ${llm ? llm.model : 'rules only, no LLM_API_KEY'})`));
}
