import { randomBytes, randomUUID, scrypt, createHash, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { parseProfile, UserError } from './profile.js';

const scryptAsync = promisify(scrypt);
const TOKEN_DAYS = 45;
const sha = (t) => createHash('sha256').update(t).digest('hex');

async function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return `${salt}:${(await scryptAsync(password, salt, 64)).toString('hex')}`;
}
async function passwordMatches(password, stored) {
  const [salt] = stored.split(':');
  return timingSafeEqual(Buffer.from(await hashPassword(password, salt)), Buffer.from(stored));
}
const DUMMY = `${'0'.repeat(32)}:${'0'.repeat(128)}`;

export function createUsers(db) {
  const toUser = (u) => u && { ...u, allergens: JSON.parse(u.allergens), password_hash: undefined };
  const getUser = (id) => toUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id));

  function insert(profile, email = null, passwordHash = null) {
    const p = parseProfile(profile);
    const id = randomUUID();
    db.prepare('INSERT INTO users VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, email, passwordHash, p.name, p.address, p.city, p.lat, p.lng, p.diet, JSON.stringify(p.allergens), p.budget, Date.now());
    return getUser(id);
  }

  return {
    getUser,
    async signUp({ email, password, ...profile }) {
      const e = String(email ?? '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || e.length > 200) throw new UserError('bad_input', 'Enter a valid email address.');
      if (typeof password !== 'string' || password.length < 8 || password.length > 200) throw new UserError('bad_input', 'Use a password of at least 8 characters.');
      const hash = await hashPassword(password);
      if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(e)) throw new UserError('email_taken', 'That email already has an account. Log in instead.');
      return insert(profile, e, hash);
    },
    async logIn({ email, password }) {
      const row = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email ?? '').trim().toLowerCase());
      // A wrong email takes as long as a wrong password, so accounts can't be discovered by timing.
      const ok = await passwordMatches(String(password ?? '').slice(0, 200), row?.password_hash ?? DUMMY);
      if (!row || !ok) throw new UserError('bad_login', 'The email or password is wrong.');
      return toUser(row);
    },
    createTestUser: (profile) => insert(profile),
    updateProfile(userId, changes) {
      const u = getUser(userId);
      const p = parseProfile({ ...u, ...changes });
      db.prepare('UPDATE users SET name=?, address=?, city=?, lat=?, lng=?, diet=?, allergens=?, budget=? WHERE id=?')
        .run(p.name, p.address, p.city, p.lat, p.lng, p.diet, JSON.stringify(p.allergens), p.budget, userId);
      return getUser(userId);
    },
    // Only a hash is stored, so a leaked database does not leak working tokens.
    createToken(userId) {
      const token = `twg_${randomBytes(32).toString('base64url')}`;
      db.prepare('INSERT INTO tokens VALUES (?,?,?)').run(sha(token), userId, Date.now() + TOKEN_DAYS * 864e5);
      return token;
    },
    userFromToken(token) {
      const row = token && db.prepare('SELECT user_id FROM tokens WHERE hash = ? AND expires_at > ?').get(sha(token), Date.now());
      return row ? getUser(row.user_id) : null;
    },
    deleteToken: (token) => { db.prepare('DELETE FROM tokens WHERE hash = ?').run(sha(token)); },
  };
}
