// =============================================================
// copilot/routes/api.js
// /api/copilot — auth, context profiles, documents, live sessions,
// reply assistant, TTS.
// =============================================================

const express = require('express');
const multer = require('multer');
const path = require('path');
const { Readable } = require('stream');

const config = require('../config');
const auth = require('../services/auth');
const store = require('../services/store');
const ai = require('../services/openai');
const keys = require('../services/keys');
const live = require('../services/live');
const passes = require('../services/passes');
const { generateReply, readScreen, CHANNELS } = require('../services/reply');
const { ALLOWED_EXT, extractText } = require('../services/documents');
const { LANGUAGES } = require('../services/languages');
const { PRESET_TAGS, EVENT_TYPES } = require('../services/contacts');
const { handle, httpError } = require('./util');

const router = express.Router();
const docUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const audioUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024 } });
const imageUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// ---------------------------------------------------------------
// Auth (login/status are the only public endpoints)
// ---------------------------------------------------------------
router.post('/auth/login', handle(async (req, res) => {
  if (!auth.isConfigured()) throw httpError(503, 'Login is not configured. Set COPILOT_USER_EMAIL and COPILOT_USER_PASSWORD on the server.');
  // Behind Render's proxy the real client IP is the last X-Forwarded-For entry
  const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',').pop().trim();
  if (auth.rateLimited(ip)) throw httpError(429, 'Too many attempts. Try again in 15 minutes.');
  const { email, password } = req.body || {};
  if (auth.checkCredentials(email, password)) {
    auth.setSessionCookie(req, res, config.userId);
    return { ok: true };
  }
  // Guest pass (username + password created by the owner)
  let pass = null;
  try {
    pass = await passes.login(email, password);
  } catch (err) {
    if (err.status) throw httpError(err.status, err.message);
    throw httpError(503, 'Could not check the guest pass right now. Please try again in a minute.');
  }
  if (!pass) throw httpError(401, 'Wrong username or password');
  auth.setSessionCookie(req, res, passes.guestUserId(pass), new Date(pass.expires_at).getTime());
  return { ok: true, guest: true };
}));

// Public keep-alive (daily GitHub Action): wakes the server and touches the DB
router.get('/health', handle(async () => {
  const db = await store.ping();
  return { ok: true, db: db.ok ? 'ok' : 'unreachable' };
}));

router.post('/auth/logout', (req, res) => {
  auth.clearSessionCookie(res);
  res.json({ ok: true });
});

router.use(auth.requireApiAuth);

router.get('/auth/me', handle(async (req) => {
  if (!req.copilotUser.guest) return { email: config.userEmail, user_id: req.copilotUser.userId, guest: false };
  const p = passes.get(req.copilotUser.userId);
  return {
    guest: true,
    email: p ? p.username : 'Guest',
    label: p?.label || '',
    hours: p?.hours || null,
    expires_at: p?.expires_at || null,
    photos_per_hour: passes.PHOTOS_PER_HOUR,
  };
}));

// Guests only get the live session and the photo reader. Everything else
// (history, contacts, documents, settings, reply assistant…) is owner-only.
const GUEST_ALLOWED = [
  ['GET', /^\/auth\/me$/],
  ['GET', /^\/meta$/],
  ['POST', /^\/sessions$/],
  ['GET', /^\/sessions\/[^/]+$/],
  ['POST', /^\/sessions\/[^/]+\/(audio|analyze|stop)$/],
  ['PUT', /^\/sessions\/[^/]+\/languages$/],
  ['PUT', /^\/sessions\/[^/]+\/lines\/[^/]+$/],
  ['POST', /^\/read-screen$/],
  ['POST', /^\/tts$/],
];
router.use((req, res, next) => {
  if (!req.copilotUser.guest) return next();
  if (GUEST_ALLOWED.some(([m, re]) => m === req.method && re.test(req.path))) return next();
  res.status(403).json({ error: 'Not available with a guest pass' });
});

// ---------------------------------------------------------------
// Guest passes (owner only — guests are stopped above)
// ---------------------------------------------------------------
router.get('/passes', handle(async () => passes.list()));
router.post('/passes', handle(async (req) => {
  try {
    return await passes.create({ hours: req.body?.hours, label: req.body?.label });
  } catch (err) {
    throw httpError(err.status || 500, err.message);
  }
}));
router.delete('/passes/expired', handle(async () => ({ ok: true, removed: await passes.removeExpired() })));
router.delete('/passes/:id', handle(async (req) => ({ ok: await passes.remove(req.params.id) })));

router.get('/meta', handle(async () => ({
  languages: LANGUAGES,
  channels: CHANNELS,
  tags: PRESET_TAGS,
  event_types: EVENT_TYPES,
  storage: (await store.status()).mode,
  ai_configured: Boolean(keys.getKey()),
  demo: keys.isDemo(),
  models: { llm: config.llmModel, transcribe: config.transcribeModel, tts: config.ttsModel },
  timezone: config.timezone,
})));

const uid = (req) => req.copilotUser.userId;

// ---------------------------------------------------------------
// Context profiles
// ---------------------------------------------------------------
router.get('/contexts', handle(async (req) => store.list('copilot_contexts', uid(req), { order: { column: 'updated_at', ascending: false } })));

router.post('/contexts', handle(async (req) => {
  const name = String(req.body?.name || '').trim().slice(0, 200);
  const text = String(req.body?.text || '').slice(0, 10000);
  if (!name) throw httpError(400, 'Name is required');
  return store.insert('copilot_contexts', uid(req), { name, text, updated_at: store.nowIso() });
}));

router.put('/contexts/:id', handle(async (req) => {
  const patch = { updated_at: store.nowIso() };
  if (req.body?.name !== undefined) patch.name = String(req.body.name).trim().slice(0, 200);
  if (req.body?.text !== undefined) patch.text = String(req.body.text).slice(0, 10000);
  const row = await store.update('copilot_contexts', uid(req), req.params.id, patch);
  if (!row) throw httpError(404, 'Not found');
  return row;
}));

router.delete('/contexts/:id', handle(async (req) => ({ ok: await store.remove('copilot_contexts', uid(req), req.params.id) })));

// ---------------------------------------------------------------
// Documents
// ---------------------------------------------------------------
router.get('/documents', handle(async (req) => store.list('copilot_documents', uid(req), {
  columns: 'id,file_name,mime_type,size_bytes,char_count,created_at',
  order: { column: 'created_at', ascending: false },
})));

router.get('/documents/:id', handle(async (req) => {
  const d = await store.get('copilot_documents', uid(req), req.params.id);
  if (!d) throw httpError(404, 'Not found');
  return { ...d, text: undefined, preview: (d.text || '').slice(0, 3000) };
}));

router.post('/documents', (req, res, next) => {
  docUpload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'File is larger than 10 MB' : err.message });
    next();
  });
}, handle(async (req) => {
  if (!req.file) throw httpError(400, 'No file uploaded');
  // multer gives latin1-decoded names; restore UTF-8 (Thai file names etc.)
  const fileName = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
  const ext = path.extname(fileName).toLowerCase();
  if (!ALLOWED_EXT.includes(ext)) throw httpError(400, 'Only PDF, DOCX, TXT and MD files are supported');
  let text;
  try {
    text = await extractText(fileName, req.file.buffer);
  } catch (err) {
    throw httpError(400, `Could not read the file: ${err.message}`);
  }
  if (!text) throw httpError(400, 'No text found in this file (scanned PDFs without text are not supported)');
  const row = await store.insert('copilot_documents', uid(req), {
    file_name: fileName.slice(0, 255),
    mime_type: req.file.mimetype,
    size_bytes: req.file.size,
    char_count: text.length,
    text,
  });
  return { id: row.id, file_name: row.file_name, size_bytes: row.size_bytes, char_count: row.char_count, created_at: row.created_at };
}));

router.delete('/documents/:id', handle(async (req) => ({ ok: await store.remove('copilot_documents', uid(req), req.params.id) })));

// ---------------------------------------------------------------
// Sessions (meeting + reply history)
// ---------------------------------------------------------------
router.get('/sessions', handle(async (req) => {
  const filters = {};
  if (req.query.kind) filters.kind = String(req.query.kind);
  if (req.query.contact_id) filters.contact_id = String(req.query.contact_id);
  const rows = await store.list('copilot_sessions', uid(req), {
    filters,
    columns: 'id,kind,title,contact_id,started_at,ended_at,status,summaries',
    order: { column: 'started_at', ascending: false },
    limit: Math.min(Number(req.query.limit) || 100, 500),
  });
  return rows.map(r => ({ ...r, live: Boolean(live.get(r.id, uid(req))) }));
}));

router.get('/sessions/:id', handle(async (req) => {
  const s = live.get(req.params.id, uid(req));
  if (s) return live.snapshot(s);
  if (req.copilotUser.guest) throw httpError(404, 'This session has ended');
  const row = await store.get('copilot_sessions', uid(req), req.params.id);
  if (!row) throw httpError(404, 'Not found');
  return { ...row, live: false };
}));

router.post('/sessions', handle(async (req) => {
  if (req.copilotUser.guest) {
    // One live session per guest pass: a new Start ends the previous one
    for (const old of live.forUser(uid(req))) await live.stop(old).catch(() => {});
    const body = { ...(req.body || {}), context_id: null, contact_id: null, document_ids: [] };
    return live.start(uid(req), body);
  }
  return live.start(uid(req), req.body || {});
}));

router.post('/sessions/:id/audio', (req, res, next) => {
  audioUpload.single('audio')(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.message });
    next();
  });
}, handle(async (req) => {
  const s = live.get(req.params.id, uid(req));
  if (!s) throw httpError(404, 'Session is not live');
  if (!req.file || req.file.size < 1000) return { ok: true, skipped: true };
  const line = await live.addAudio(s, {
    source: ['me', 'them', 'room'].includes(req.body.source) ? req.body.source : 'them',
    buffer: req.file.buffer,
    mimeType: req.file.mimetype || 'audio/webm',
    t: req.body.t,
  });
  return { ok: true, line };
}));

// Change the language pair of any box during a live session
router.put('/sessions/:id/languages', handle(async (req) => {
  const s = live.get(req.params.id, uid(req));
  if (!s) throw httpError(404, 'Session is not live');
  return { ok: true, languages: await live.setLanguages(s, req.body?.languages || {}) };
}));

// Correct who said a transcript line (live or saved session)
router.put('/sessions/:id/lines/:lineId', handle(async (req) => {
  const who = req.body?.speaker;
  if (!['me', 'them', 'unknown'].includes(who)) throw httpError(400, 'speaker must be me, them or unknown');
  const s = live.get(req.params.id, uid(req));
  if (s) {
    const line = live.correctSpeaker(s, req.params.lineId, who);
    if (!line) throw httpError(404, 'Line not found');
    return { ok: true, line };
  }
  const row = await store.get('copilot_sessions', uid(req), req.params.id);
  if (!row) throw httpError(404, 'Not found');
  const transcript = row.transcript || [];
  const line = transcript.find(l => l.id === req.params.lineId);
  if (!line) throw httpError(404, 'Line not found');
  live.applySpeaker(line, who);
  await store.update('copilot_sessions', uid(req), row.id, { transcript });
  return { ok: true, line };
}));

router.post('/sessions/:id/analyze', handle(async (req) => {
  const s = live.get(req.params.id, uid(req));
  if (!s) throw httpError(404, 'Session is not live');
  live.analyze(s, { force: true }).catch(() => {});
  return { ok: true };
}));

router.post('/sessions/:id/stop', handle(async (req) => {
  const s = live.get(req.params.id, uid(req));
  if (!s) throw httpError(404, 'Session is not live');
  const out = await live.stop(s);
  // Guests: nothing is kept after Stop (the summary is only shown once)
  if (req.copilotUser.guest) await store.remove('copilot_sessions', uid(req), s.id).catch(() => {});
  return out;
}));

router.put('/sessions/:id', handle(async (req) => {
  const patch = {};
  if (req.body?.title !== undefined) patch.title = String(req.body.title).slice(0, 300);
  if (req.body?.contact_id !== undefined) patch.contact_id = req.body.contact_id || null;
  const row = await store.update('copilot_sessions', uid(req), req.params.id, patch);
  if (!row) throw httpError(404, 'Not found');
  return { ok: true };
}));

router.delete('/sessions/:id', handle(async (req) => {
  if (live.get(req.params.id, uid(req))) throw httpError(400, 'Stop the session before deleting it');
  return { ok: await store.remove('copilot_sessions', uid(req), req.params.id) };
}));

// ---------------------------------------------------------------
// Reply assistant
// ---------------------------------------------------------------
router.post('/reply', handle(async (req) => generateReply(uid(req), req.body || {})));

// Read my screen (image upload: screen frame, screenshot or phone photo)
router.post('/read-screen', (req, res, next) => {
  imageUpload.fields([{ name: 'image', maxCount: 1 }, { name: 'preview', maxCount: 1 }])(req, res, (err) => {
    if (err) return res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Image is larger than 10 MB' : err.message });
    req.file = req.files?.image?.[0];
    next();
  });
}, handle(async (req) => {
  if (!req.file) throw httpError(400, 'No image uploaded');
  if (!/^image\/(png|jpe?g|webp|gif)$/i.test(req.file.mimetype)) throw httpError(400, 'Use a PNG, JPG, WEBP or GIF image');
  if (req.copilotUser.guest) {
    try { passes.takePhoto(uid(req)); } catch (err) { throw httpError(err.status || 429, err.message); }
  }
  let docIds = [];
  try { docIds = JSON.parse(req.body.document_ids || '[]'); } catch (err) { docIds = []; }

  // Taken during a live session (on any device following it): every device
  // in the session sees the photo and its result, and boxes 2/3 use it.
  const s = req.body.session_id ? live.get(req.body.session_id, uid(req)) : null;
  let item = null;
  if (s) {
    const prev = req.files?.preview?.[0];
    const shown = prev && /^image\/(jpe?g|png|webp)$/i.test(prev.mimetype) && prev.size <= 1024 * 1024 ? prev : req.file;
    item = live.beginScreen(s, {
      image: shown.size <= 3 * 1024 * 1024 ? `data:${shown.mimetype};base64,${shown.buffer.toString('base64')}` : null,
      by: req.body.device || null,
    });
  }
  try {
    const result = await readScreen(uid(req), {
      image: req.file.buffer,
      mimeType: req.file.mimetype,
      context_id: req.body.context_id || null,
      contact_id: req.body.contact_id || null,
      note: req.body.note || '',
      my_language: req.body.my_language || 'en',
      reply_language: req.body.reply_language || 'auto',
      document_ids: Array.isArray(docIds) ? docIds : [],
    });
    if (req.copilotUser.guest && result.id) {
      // Guests: the result is not kept in a history
      await store.remove('copilot_sessions', uid(req), result.id).catch(() => {});
      result.id = null;
    }
    if (item) live.finishScreen(s, item, result);
    return item ? { ...result, screen_id: item.id } : result;
  } catch (err) {
    if (item) live.failScreen(s, item, err.message);
    throw err;
  }
}));

// ---------------------------------------------------------------
// Text to speech (earphone playback)
// ---------------------------------------------------------------
router.post('/tts', handle(async (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text) throw httpError(400, 'No text');
  let upstream;
  try {
    upstream = await ai.speech(text);
  } catch (err) {
    if (err.demo) return res.status(503).json({ error: err.message, demo: true });
    throw err;
  }
  res.set('Content-Type', 'audio/mpeg');
  res.set('Cache-Control', 'no-store');
  Readable.fromWeb(upstream.body).pipe(res);
}));

// ---------------------------------------------------------------
// Settings: OpenAI API key (stored encrypted on the server, only a
// masked version is ever sent back to the browser)
// ---------------------------------------------------------------
router.get('/settings', handle(async () => ({
  openai: keys.status(),
  models: { llm: config.llmModel, transcribe: config.transcribeModel, tts: config.ttsModel, reply: config.replyModel },
  storage: (await store.status()).mode,
})));

router.put('/settings/openai-key', handle(async (req) => {
  const key = String(req.body?.key || '').trim();
  if (!/^sk-[A-Za-z0-9_\-]{20,}$/.test(key)) throw httpError(400, 'That does not look like an OpenAI API key (it starts with "sk-").');
  const check = await keys.test(key);
  if (!check.ok) throw httpError(400, `OpenAI rejected this key: ${check.error}`);
  await keys.save(uid(req), key);
  return { ok: true, openai: keys.status() };
}));

router.delete('/settings/openai-key', handle(async (req) => {
  await keys.save(uid(req), null);
  return { ok: true, openai: keys.status() };
}));

router.post('/settings/test', handle(async () => keys.test()));

module.exports = router;
