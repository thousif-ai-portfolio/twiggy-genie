const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
const rupees = (n) => `₹${n.toLocaleString('en-IN')}`;
const STATUS = { PLACED: 'Placed', ACCEPTED: 'Accepted', PREPARING: 'Being prepared', OUT_FOR_DELIVERY: 'Out for delivery', DELIVERED: 'Delivered' };
const STEP = { search_restaurants: 'Searching restaurants', get_menu: 'Reading a menu', add_to_cart: 'Adding to the cart', update_cart: 'Changing the cart', view_cart: 'Checking the cart', preview_order: 'Preparing your preview', place_order: 'Placing the order', track_order: 'Checking your order', cancel_order: 'Cancelling the order', get_usual_order: 'Looking at past orders' };
let me = null; let feed = null; let signingUp = true; let latest = null;

async function api(path, body, method = body ? 'POST' : 'GET') {
  const res = await fetch(path, { method, headers: body && { 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
    .catch(() => { throw new Error('Can’t reach Twiggy. Check your connection and try again.'); });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message ?? 'Something went wrong. Please try again.');
  return data;
}

for (const id of ['signup-fields', 'profile-fields']) $(id).append($('fields').content.cloneNode(true));
const readForm = (form) => { const f = new FormData(form); return { ...Object.fromEntries(f), allergens: f.getAll('allergens') }; };
function onSubmit(form, action) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const error = form.querySelector('.error'); const button = form.querySelector('.primary');
    error.textContent = ''; button.disabled = true;
    try { await action(readForm(form)); } catch (err) { error.textContent = err.message; } finally { button.disabled = false; }
  });
}

function showAuth(signup) {
  signingUp = signup;
  $('auth-title').textContent = signup ? 'Create your account' : 'Log in';
  $('signup-fields').hidden = !signup;
  for (const i of $('signup-fields').querySelectorAll('input, select')) i.disabled = !signup;
  $('auth-form').querySelector('.primary').textContent = signup ? 'Sign up' : 'Log in';
  $('auth-form').password.autocomplete = signup ? 'new-password' : 'current-password';
  $('auth-switch').textContent = signup ? 'I already have an account' : 'Create an account';
  $('auth-form').querySelector('.error').textContent = '';
  $('auth').hidden = false; $('shop').hidden = true; $('nav').hidden = true;
}
$('auth-switch').onclick = () => showAuth(!signingUp);
onSubmit($('auth-form'), async (data) => { me = await api(signingUp ? '/api/signup' : '/api/login', data); $('auth-form').reset(); await openShop(); });

async function openShop() {
  $('auth').hidden = true; $('shop').hidden = false; $('nav').hidden = false;
  $('log').replaceChildren(); $('order').hidden = true; latest = null;
  addMessage(`Hi ${me.name}! Tell me what you feel like eating. I’ll check it against your diet and allergies, and I won’t order until you say yes.`);
  ideas(suggestions());
  showCart(await api('/api/cart'));
  api('/api/orders/latest').then(showOrder).catch(() => {}); // A new user has no orders.
  feed?.close(); feed = new EventSource('/api/events');
  feed.addEventListener('order', (e) => {
    const o = JSON.parse(e.data);
    showOrder(o);
    if (o.status === 'OUT_FOR_DELIVERY' || o.status === 'DELIVERED') addMessage(o.status === 'DELIVERED' ? 'Your order has been delivered. Enjoy!' : 'Your order is out for delivery.');
  });
  $('message').focus();
}

function suggestions() {
  const h = new Date().getHours();
  const meal = h < 11 ? 'idli sambar for breakfast' : h < 16 ? 'a light lunch under 300' : h < 19 ? 'an evening snack under 200' : 'a spicy dinner under 400';
  return [meal, 'kuch meetha 200 ke andar', 'my usual'];
}
function ideas(list) { $('ideas').replaceChildren(...list.map((t) => el('button', { type: 'button', textContent: t, onclick: () => send(t) }))); }

function addMessage(text, mine = false) {
  const m = el('div', { className: `msg${mine ? ' me' : ''}`, textContent: text });
  $('log').append(m); m.scrollIntoView({ block: 'end' }); return m;
}

function showCart(c) {
  if (!c.items.length) return $('cart').replaceChildren(el('p', { className: 'muted', textContent: 'Empty. Ask Genie for something tasty.' }));
  $('cart').replaceChildren(
    el('p', { className: 'muted', textContent: `${c.restaurant.name}, about ${c.eta_minutes} minutes` }),
    ...c.items.map((i) => el('div', { className: 'line' }, el('span', { textContent: `${i.quantity} × ${i.name}` }), el('span', { textContent: rupees(i.line_total) }))),
    el('div', { className: 'line total' }, el('span', { textContent: 'Total' }), el('span', { textContent: rupees(c.total) })),
    ...(c.over_budget ? [el('p', { className: 'warn', textContent: `Over your usual budget of ${rupees(c.budget)}.` })] : []));
}
function showOrder(o) {
  if (latest && latest.order_id !== o.order_id && o.placed_at < latest.placed_at) return;
  latest = o; $('order').hidden = false;
  const steps = Object.keys(STATUS);
  $('order').replaceChildren(el('h2', { textContent: 'Your order' }), el('p', { className: 'muted', textContent: `${o.order_id}, ${rupees(o.total)}. To ${o.address}` }),
    o.status === 'CANCELLED' ? el('p', { textContent: 'Cancelled' }) : el('ol', {}, ...steps.map((s) => el('li', { className: s === o.status ? 'now' : '', textContent: STATUS[s] }))),
    ...(['PLACED', 'ACCEPTED'].includes(o.status) ? [el('button', { type: 'button', textContent: 'Cancel order', onclick: () => send('cancel my order') })] : []));
}

let sending = false; let byVoice = false;
async function send(text) {
  text = text.trim();
  if (!text || sending) return;
  sending = true; const spoken = byVoice; byVoice = false; window.speechSynthesis?.cancel(); $('message').value = ''; ideas([]); addMessage(text, true);
  const steps = el('ul', { className: 'steps' }); $('log').append(steps);
  let bubble = null; let next = []; const rows = new Map();
  const on = {
    tool(t) {
      const row = rows.get(t.id) ?? steps.appendChild(el('li'));
      rows.set(t.id, row); row.dataset.name ??= STEP[t.name] ?? t.name; row.className = t.state;
      row.textContent = t.result ? `${row.dataset.name}: ${t.result}` : row.dataset.name;
      if (t.args) row.title = JSON.stringify(t.args);
    },
    text(t) { bubble ??= addMessage(''); bubble.textContent += t.text; },
    reset() { bubble?.remove(); bubble = null; },
    cart: showCart,
    preview(p) { showCart(p); next = ['Yes, place it', 'No']; },
    order(o) { showOrder(o); next = []; },
    reply(r) { bubble ??= addMessage(''); bubble.textContent = r.text; if (spoken) say(r.text); if (/confirm once more/.test(r.text)) next = ['Yes, place it', 'No']; },
    failed(f) { on.reset(); addMessage(f.message); },
  };
  try {
    const res = await fetch('/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: text }) });
    if (!res.ok) throw new Error((await res.json()).message);
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const events = buffer.split('\n\n'); buffer = events.pop();
      for (const e of events) { const [, name, data] = e.match(/^event: (\w+)\ndata: (.*)$/s) ?? []; if (name) on[name]?.(JSON.parse(data)); }
      $('log').scrollTop = $('log').scrollHeight;
    }
    ideas(next);
    $('log').scrollTop = $('log').scrollHeight;
  } catch (err) { addMessage(err.message || 'Something went wrong. Please try again.'); $('message').value = text; } finally { sending = false; $('message').focus(); }
}
$('composer').onsubmit = (e) => { e.preventDefault(); send($('message').value); };

// A message that was spoken gets a spoken answer. A typed one stays silent.
function say(text) {
  if (!window.speechSynthesis) return;
  speechSynthesis.cancel();
  speechSynthesis.speak(Object.assign(new SpeechSynthesisUtterance(text.replaceAll('×', '').replace(/₹\s?(\d[\d,]*\d|\d)/g, '$1 rupees')), { lang: 'en-IN' }));
}

const Speech = window.SpeechRecognition ?? window.webkitSpeechRecognition;
if (Speech) {
  $('mic').hidden = false;
  $('mic').onclick = () => {
    const r = Object.assign(new Speech(), { lang: 'en-IN' });
    $('mic').textContent = 'Listening'; $('mic').disabled = true;
    r.onresult = (e) => { $('message').value = e.results[0][0].transcript; byVoice = true; }; // The user can check it before sending.
    r.onerror = (e) => { if (e.error !== 'aborted') addMessage(e.error === 'not-allowed' ? 'Allow the microphone in your browser to speak.' : 'I didn’t catch that. Please try again.'); };
    r.onend = () => { $('mic').textContent = 'Speak'; $('mic').disabled = false; $('message').focus(); };
    window.speechSynthesis?.cancel(); // Don't let Genie's own voice into the microphone.
    r.start();
  };
}

$('open-profile').onclick = () => {
  const f = $('profile-form');
  for (const k of ['name', 'city', 'address', 'diet', 'budget']) f.elements[k].value = me[k];
  for (const c of f.querySelectorAll('[name=allergens]')) c.checked = me.allergens.includes(c.value);
  f.querySelector('.error').textContent = ''; $('profile').showModal();
};
onSubmit($('profile-form'), async (data) => { me = await api('/api/me', data, 'PUT'); $('profile').close(); });
$('open-connect').onclick = () => { $('mcp-url').value = `${location.origin}/mcp`; $('mcp-token').value = ''; $('connect').showModal(); };
$('make-token').onclick = async () => {
  const error = $('connect').querySelector('.error'); error.textContent = '';
  try { $('mcp-token').value = (await api('/api/token', {})).token; $('mcp-token').select(); } catch (err) { error.textContent = err.message; }
};
for (const b of document.querySelectorAll('[data-close]')) b.onclick = () => b.closest('dialog').close();
$('logout').onclick = async () => { await api('/api/logout', {}).catch(() => {}); feed?.close(); me = null; showAuth(false); };

try { me = await api('/api/me'); await openShop(); } catch { showAuth(true); }
