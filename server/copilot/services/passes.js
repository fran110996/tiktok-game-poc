// =============================================================
// copilot/services/passes.js
// Guest passes: the owner creates a username + password for N hours.
// The time starts at the guest's first login. Guests only get the live
// session page and the photo reader, use the owner's OpenAI key, and
// everything they did is deleted when the pass ends.
//
// Stored as rows of copilot_settings (key = 'guest_pass') under the
// owner's user id, so no new table is needed. Passwords are encrypted
// with the same server secret as the API key.
// =============================================================

const crypto = require('crypto');
const config = require('../config');
const store = require('./store');
const keys = require('./keys');
const live = require('./live');

const TABLE = 'copilot_settings';
const KEY_NAME = 'guest_pass';
const PREFIX = 'guest:';
const PHOTOS_PER_HOUR = Number(process.env.COPILOT_GUEST_PHOTOS_PER_HOUR) || 30;

const passes = new Map(); // id → pass (password decrypted)
let loaded = false;

const isGuestId = (userId) => typeof userId === 'string' && userId.startsWith(PREFIX);
const guestUserId = (pass) => `${PREFIX}${pass.id}`;
const passIdOf = (userId) => (isGuestId(userId) ? userId.slice(PREFIX.length) : null);

function randomFrom(alphabet, n) {
  let out = '';
  const bytes = crypto.randomBytes(n);
  for (let i = 0; i < n; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}
// No 0/O, 1/l/I: easy to read out or type from a LINE message
const newUsername = () => `guest-${randomFrom('abcdefghjkmnpqrstuvwxyz23456789', 5)}`;
const newPassword = () => randomFrom('abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789', 8);

function toRow(p) {
  const { password, rowId, ...rest } = p;
  return JSON.stringify({ ...rest, password_enc: keys.encrypt(password) });
}

function fromRow(row) {
  const data = JSON.parse(row.value);
  const { password_enc, ...rest } = data;
  let password = '';
  try { password = keys.decrypt(password_enc); } catch (err) { password = ''; }
  return { ...rest, password, rowId: row.id };
}

async function load() {
  const rows = await store.list(TABLE, config.userId, { filters: { key: KEY_NAME } });
  passes.clear();
  for (const r of rows) {
    try {
      const p = fromRow(r);
      passes.set(p.id, p);
    } catch (err) {
      // unreadable row: skip
    }
  }
  loaded = true;
}

async function save(p) {
  const value = toRow(p);
  if (p.rowId) {
    await store.update(TABLE, config.userId, p.rowId, { value, updated_at: store.nowIso() });
  } else {
    const row = await store.insert(TABLE, config.userId, { key: KEY_NAME, value, updated_at: store.nowIso() });
    p.rowId = row.id;
  }
}

function state(p, now = Date.now()) {
  if (!p.expires_at) return 'unused';
  return new Date(p.expires_at).getTime() > now ? 'active' : 'expired';
}

function publicView(p) {
  const st = state(p);
  return {
    id: p.id,
    username: p.username,
    password: p.password,
    label: p.label || '',
    hours: p.hours,
    created_at: p.created_at,
    first_login_at: p.first_login_at || null,
    expires_at: p.expires_at || null,
    state: st,
    seconds_left: st === 'active' ? Math.round((new Date(p.expires_at).getTime() - Date.now()) / 1000) : null,
    live: live.forUser(guestUserId(p)).length > 0,
  };
}

async function list() {
  if (!loaded) await load();
  return [...passes.values()]
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    .map(publicView);
}

async function create({ hours, label }) {
  if (!loaded) await load();
  const h = Math.round(Number(hours) * 4) / 4; // quarter hours
  if (!(h >= 0.25 && h <= 24)) throw Object.assign(new Error('Hours must be between 0.25 and 24'), { status: 400 });
  let username = newUsername();
  while ([...passes.values()].some(p => p.username === username)) username = newUsername();
  const p = {
    id: crypto.randomUUID(),
    username,
    password: newPassword(),
    label: String(label || '').trim().slice(0, 120),
    hours: h,
    created_at: store.nowIso(),
    first_login_at: null,
    expires_at: null,
    cleaned: false,
  };
  await save(p);
  passes.set(p.id, p);
  return publicView(p);
}

// Ends a guest's live sessions and deletes everything the guest saved.
async function wipe(p) {
  const uid = guestUserId(p);
  for (const s of live.forUser(uid)) {
    await live.stop(s).catch(() => {});
  }
  const rows = await store.list('copilot_sessions', uid, { columns: 'id' }).catch(() => []);
  for (const r of rows) await store.remove('copilot_sessions', uid, r.id).catch(() => {});
  photoLog.delete(uid);
}

async function remove(id) {
  if (!loaded) await load();
  const p = passes.get(id);
  if (!p) return false;
  passes.delete(id); // logs the guest out right away
  await wipe(p);
  if (p.rowId) await store.remove(TABLE, config.userId, p.rowId);
  return true;
}

async function removeExpired() {
  const expired = [...passes.values()].filter(p => state(p) === 'expired');
  for (const p of expired) await remove(p.id);
  return expired.length;
}

// Guest sign-in. Returns the pass (time starts now if first login) or throws.
async function login(username, password) {
  if (!loaded) await load();
  const name = String(username || '').trim().toLowerCase();
  const p = [...passes.values()].find(x => x.username === name);
  if (!p || !p.password || !safeEqual(p.password, String(password || ''))) return null;
  if (state(p) === 'expired') throw Object.assign(new Error('This guest pass has ended. Please buy a new one.'), { status: 403 });
  if (!p.expires_at) {
    const now = Date.now();
    p.first_login_at = new Date(now).toISOString();
    p.expires_at = new Date(now + p.hours * 3600 * 1000).toISOString();
    await save(p);
  }
  return p;
}

function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

// Used by every request (sync). The cookie already carries the end time;
// this also logs out guests whose pass was deleted.
function isValidGuest(userId) {
  const id = passIdOf(userId);
  if (!id) return true;
  if (!loaded) return true; // DB not read yet: trust the signed end time
  const p = passes.get(id);
  return Boolean(p && state(p) === 'active');
}

function get(userId) {
  const id = passIdOf(userId);
  return id ? passes.get(id) || null : null;
}

// Photo limit per guest (rolling hour)
const photoLog = new Map(); // userId → [timestamps]
function takePhoto(userId) {
  const now = Date.now();
  const list = (photoLog.get(userId) || []).filter(t => now - t < 3600 * 1000);
  if (list.length >= PHOTOS_PER_HOUR) {
    photoLog.set(userId, list);
    const waitMin = Math.ceil((list[0] + 3600 * 1000 - now) / 60000);
    throw Object.assign(new Error(`Photo limit reached (${PHOTOS_PER_HOUR} per hour). You can add more in about ${waitMin} min.`), { status: 429 });
  }
  list.push(now);
  photoLog.set(userId, list);
}

// Every 30 s: end the sessions of passes that just ran out and delete
// their data (the pass stays listed as "Ended" for the owner).
// Also keeps retrying to read the passes if the DB was down at startup.
setInterval(async () => {
  try {
    if (!loaded) { await load(); return; }
    for (const p of passes.values()) {
      if (state(p) === 'expired' && !p.cleaned) {
        await wipe(p);
        p.cleaned = true;
        await save(p).catch(() => {});
      }
    }
  } catch (err) {
    // try again next tick
  }
}, 30 * 1000).unref();

module.exports = {
  load, list, create, remove, removeExpired, login, get, wipe,
  isGuestId, isValidGuest, guestUserId, takePhoto, PHOTOS_PER_HOUR,
  isLoaded: () => loaded,
};
