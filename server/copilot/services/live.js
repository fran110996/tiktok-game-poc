// =============================================================
// copilot/services/live.js
// Live meeting assistant: audio chunks → transcript lines (Me/Them)
// → translation → periodic analysis (Panel 2: what they ask for,
// Panel 3: suggested replies & solutions). Updates are pushed over
// the Socket.io namespace /copilot to room `session:<id>`.
// =============================================================

const crypto = require('crypto');
const config = require('../config');
const store = require('./store');
const { confirmLinks } = require('./links');
const ai = require('./openai');
const { languageName, LANGUAGES } = require('./languages');
const { loadBackground, backgroundBlock } = require('./background');
const { HONESTY_RULES, DRAFT_RULES, SOURCES_SCHEMA, mergeSources, stripCitationMarkup } = require('./prompts');

const ANALYSIS_INTERVAL_MS = 20000; // panel 3 (may use web search)
const PANEL2_DEBOUNCE_MS = 1500;     // panel 2: shortly after each new line
const PANEL2_MIN_GAP_MS = 4000;
const PERSIST_INTERVAL_MS = 60000;
const IDLE_STOP_MS = 30 * 60 * 1000; // tab closed without Stop → auto-stop after 30 min of no audio
const MAX_SCREENS = 30;          // photos/screens kept per live session
const SCREEN_IMAGES_KEPT = 3;    // only the newest photos keep their image (in memory, never saved)

// Phrases transcription models tend to produce on silence/noise.
const SILENCE_HALLUCINATIONS = [
  /^thank(s| you)( so much)? for watching[.!]*$/i,
  /^(please )?subscribe[.!]*$/i,
  /^subtitles? by/i,
  /^you[.!]*$/i,
  /^bye[.!]*$/i,
  /^ขอบคุณ(ที่รับชม|ครับ|ค่ะ)?[.!]*$/,
  /^字幕/,
];

const QUESTION_HINT = /\?|？|ไหม|มั้ย|อะไร|เท่าไร|เท่าไหร่|ยังไง|อย่างไร|หรือเปล่า|เมื่อไร|เมื่อไหร่|ที่ไหน|吗|呢|か[。？]?$|\b(how|what|when|where|why|which|who|can you|could you|do you|is there|are there|would you)\b/i;

const PANEL2_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    request: { type: 'string' },
    actions: { type: 'array', items: { type: 'string' } },
    open_questions: { type: 'array', items: { type: 'string' } },
    // Same content in the box's translation language ("" / [] when none)
    request_tr: { type: 'string' },
    actions_tr: { type: 'array', items: { type: 'string' } },
    open_questions_tr: { type: 'array', items: { type: 'string' } },
    uncertain: { type: 'boolean' },
    uncertainty_note: { type: 'string' },
  },
  required: ['request', 'actions', 'open_questions', 'request_tr', 'actions_tr', 'open_questions_tr', 'uncertain', 'uncertainty_note'],
};

const PANEL3_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    replies: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { say: { type: 'string' }, meaning: { type: 'string' } },
        required: ['say', 'meaning'],
      },
    },
    solution: { type: 'string' },
    solution_tr: { type: 'string' },
    uncertain: { type: 'boolean' },
    uncertainty_note: { type: 'string' },
    sources: SOURCES_SCHEMA,
  },
  required: ['replies', 'solution', 'solution_tr', 'uncertain', 'uncertainty_note', 'sources'],
};

const SUMMARY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    summary: { type: 'string' },
    key_points: { type: 'array', items: { type: 'string' } },
    next_steps: { type: 'array', items: { type: 'string' } },
  },
  required: ['summary', 'key_points', 'next_steps'],
};

const TRANSLATE_ROOM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    language: { type: 'string', description: 'ISO-639-1 code of the original text' },
    translation: { type: 'string', description: 'Translation into the target language, or empty string if the text is already in it' },
    speaker: { type: 'string', enum: ['me', 'them', 'unknown'] },
  },
  required: ['language', 'translation', 'speaker'],
};

const TRANSLATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    language: { type: 'string', description: 'ISO-639-1 code of the original text' },
    translation: { type: 'string', description: 'Translation into the target language, or empty string if the text is already in it' },
  },
  required: ['language', 'translation'],
};

// Language pair per box, chosen by the user:
//   t_spoken / t_target  — box 1: language spoken (hint) / translate into
//   p2_main / p2_tr      — box 2: explain in / also show in
//   p3_main / p3_tr      — box 3: reply in ('auto' = the language they speak) / meaning in
// 'auto' and 'none' are allowed where it makes sense.
function normalizeLangs(l = {}, { my = 'en', their = 'auto' } = {}) {
  const pick = (v, extra) => (extra.includes(v) || LANGUAGES[v] ? v : null);
  return {
    t_spoken: pick(l.t_spoken, ['auto']) || (LANGUAGES[their] ? their : 'auto'),
    t_target: pick(l.t_target, ['none']) || my,
    p2_main: pick(l.p2_main, []) || my,
    p2_tr: pick(l.p2_tr, ['none']) || 'none',
    p3_main: pick(l.p3_main, ['auto']) || 'auto',
    p3_tr: pick(l.p3_tr, ['none']) || my,
  };
}

class LiveSessions {
  constructor() {
    this.nsp = null;
    this.sessions = new Map();
  }

  attach(nsp) {
    this.nsp = nsp;
  }

  emit(session, event, payload) {
    if (this.nsp) this.nsp.to(`session:${session.id}`).emit(event, payload);
  }

  get(id, userId) {
    const s = this.sessions.get(id);
    return s && s.userId === userId ? s : null;
  }

  // Live sessions of one user (guest passes: end them when the pass ends)
  forUser(userId) {
    return [...this.sessions.values()].filter(s => s.userId === userId);
  }

  snapshot(s) {
    return {
      id: s.id,
      kind: 'meeting',
      live: true,
      title: s.title,
      contact_id: s.settings.contact_id || null,
      settings: s.settings,
      started_at: s.startedAt,
      transcript: s.transcript,
      panel2: s.panel2,
      panel3: s.panel3,
      screens: this.screensForClient(s),
      status: s.status,
    };
  }

  // Photos / screens shared into the session (newest images only)
  screensForClient(s) {
    const list = s.screens || [];
    return list.map((sc, i) => (i >= list.length - SCREEN_IMAGES_KEPT ? sc : { ...sc, image: null }));
  }

  // Text-only copy for saving (images are never stored)
  screensForStore(s) {
    return (s.screens || []).filter(sc => sc.status === 'done').map(({ image, ...rest }) => rest);
  }

  // Number of things boxes 2/3 can react to (spoken lines + read photos)
  itemCount(s) {
    return s.transcript.length + (s.screens || []).filter(sc => sc.status === 'done').length;
  }

  // A photo/screen arrives from any device in the session: show it right
  // away on every device, then the result once it has been read.
  beginScreen(s, { image, by }) {
    s.lastActivity = Date.now();
    const item = { id: crypto.randomUUID(), t: Date.now(), status: 'reading', image: image || null, by: by || null, result: null };
    s.screens.push(item);
    if (s.screens.length > MAX_SCREENS) s.screens.shift();
    s.screens.forEach((sc, i) => { if (i < s.screens.length - SCREEN_IMAGES_KEPT) sc.image = null; });
    this.emit(s, 'copilot:screen', item);
    return item;
  }

  finishScreen(s, item, result) {
    item.status = 'done';
    item.result = {
      id: result.id || null,
      content_type: result.content_type,
      extracted_text: result.extracted_text,
      detected_language: result.detected_language,
      translation: result.translation,
      summary: result.summary,
      key_points: result.key_points,
      wants: result.wants,
      drafts: result.drafts,
      uncertain: result.uncertain,
      uncertainty_note: result.uncertainty_note,
      sources: result.sources,
    };
    this.emit(s, 'copilot:screen', item);
    if (s.status !== 'live') return;
    // Boxes 2 and 3 now take the photo into account
    s.lineVersion = (s.lineVersion || 0) + 1;
    this.requestPanel2(s, { now: true });
    this.runPanel3(s).catch(() => {});
  }

  failScreen(s, item, message) {
    item.status = 'error';
    item.error = message;
    this.emit(s, 'copilot:screen', item);
  }

  // ---------------------------------------------------------------
  async start(userId, input) {
    const settings = {
      languages: normalizeLangs(input.languages, { my: input.my_language || 'en', their: input.their_language || 'auto' }),
      context_id: input.context_id || null,
      context_text: (input.context_text || '').slice(0, 5000),
      document_ids: Array.isArray(input.document_ids) ? input.document_ids.slice(0, 20) : [],
      contact_id: input.contact_id || null,
      sources: input.sources || {},
      // 'meeting': mic = Me + shared audio = Them. 'room': one microphone hears
      // both people (in-person conversation, phone); speakers are guessed.
      mode: input.mode === 'room' ? 'room' : 'meeting',
    };
    // Older fields kept in step for history and other features
    settings.my_language = settings.languages.p2_main;
    settings.their_language = settings.languages.t_spoken;
    const bg = await loadBackground(userId, settings);
    const startedAt = new Date().toISOString();
    const title = (input.title || '').trim()
      || `${settings.mode === 'room' ? 'Conversation' : 'Meeting'}${bg.contact ? ` with ${bg.contact.name}` : ''} — ${new Date().toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: config.timezone })}`;

    const row = await store.insert('copilot_sessions', userId, {
      kind: 'meeting',
      title,
      contact_id: settings.contact_id,
      context_id: settings.context_id,
      settings,
      started_at: startedAt,
      ended_at: null,
      transcript: [],
      summaries: {},
      suggestions: [],
      status: 'live',
    });

    const s = {
      id: row.id,
      userId,
      title,
      settings,
      bg,
      startedAt,
      transcript: [],
      panel2: null,
      panel3: null,
      screens: [],
      suggestionsLog: [],
      status: 'live',
      lastAnalysisAt: 0,
      lineVersion: 0, // bumps on label corrections so panel 2 re-reads
      detectedTheirLanguage: null,
      lastActivity: Date.now(),
    };
    s.analysisTimer = setInterval(() => this.runPanel3(s).catch(() => {}), ANALYSIS_INTERVAL_MS);
    s.persistTimer = setInterval(() => {
      if (Date.now() - s.lastActivity > IDLE_STOP_MS) this.stop(s).catch(() => {});
      else this.persist(s).catch(() => {});
    }, PERSIST_INTERVAL_MS);
    this.sessions.set(s.id, s);
    return this.snapshot(s);
  }

  // ---------------------------------------------------------------
  async addAudio(s, { source, buffer, mimeType, t }) {
    if (s.status !== 'live') return null;
    s.lastActivity = Date.now();
    const isRoom = source === 'room';
    const isMe = source === 'me';
    // The chosen spoken language is a hint for their speech (and the room);
    // my own speech is auto-detected.
    const L = this.langs(s);
    const lang = isMe || L.t_spoken === 'auto' ? undefined : L.t_spoken;
    const prevText = s.transcript.filter(l => l.source === source).slice(-3).map(l => l.text).join(' ');

    let text;
    try {
      text = await ai.transcribe(buffer, { mimeType, language: lang, prompt: prevText, source, sessionKey: s.id });
    } catch (err) {
      this.emit(s, 'copilot:error', { message: `Transcription failed: ${err.message}` });
      throw err;
    }
    if (!text || text.length < 2 || SILENCE_HALLUCINATIONS.some(rx => rx.test(text.trim()))) return null;

    const line = {
      id: crypto.randomUUID(),
      t: Number(t) || Date.now(),
      source: isRoom ? 'room' : isMe ? 'me' : 'them',
      text,
      translation: '',
      language: lang || null,
    };
    if (isRoom) line.speaker = 'unknown';
    this.insertLine(s, line);
    this.emit(s, 'copilot:line', line);

    await this.translateLine(s, line);
    line.translated = true;
    this.emit(s, 'copilot:line', line);

    this.requestPanel2(s);
    if (!isMe && line.speaker !== 'me' && (QUESTION_HINT.test(text) || QUESTION_HINT.test(line.translation)) && Date.now() - s.lastAnalysisAt > 5000) {
      this.runPanel3(s).catch(() => {});
    }
    return line;
  }

  // Translate a line into box 1's target language (skipped if it is already
  // in it, or if the target is 'none'); in-person lines also get a guess of
  // who is speaking.
  async translateLine(s, line) {
    const L = this.langs(s);
    const isRoom = line.source === 'room';
    const noTarget = L.t_target === 'none';
    if (noTarget && !isRoom) {
      line.translation = '';
      return;
    }
    try {
      const target = noTarget ? null : languageName(L.t_target);
      const roomHint = isRoom
        ? `\nThe text comes from ONE microphone that hears both ME (the user) and THEM (the other person). Guess "speaker": "me" or "them" from the content, the conversation so far and what you know about me; use "unknown" if unclear.\nAbout me: ${(s.bg.contextText || '(no context)').slice(0, 600)}\nRecent conversation:\n${this.transcriptText(s, 1200)}`
        : '';
      const out = await ai.respond({
        system: target
          ? `You are a professional interpreter. Detect the language of the text and translate it into ${target}. Keep the meaning, names and numbers exactly. If the text is already in ${target}, return an empty translation.${roomHint} Output only JSON.`
          : `Detect the language of the text. Return an empty translation.${roomHint} Output only JSON.`,
        input: line.text,
        schema: isRoom ? TRANSLATE_ROOM_SCHEMA : TRANSLATE_SCHEMA,
        schemaName: 'translation',
        maxOutputTokens: 600,
        temperature: 0,
      });
      line.language = (out.json.language || line.language || '').slice(0, 5).toLowerCase() || null;
      line.translation = noTarget ? '' : (out.json.translation || '').trim();
      if (isRoom && !line.corrected) line.speaker = ['me', 'them'].includes(out.json.speaker) ? out.json.speaker : 'unknown';
      if (line.source !== 'me' && line.speaker !== 'me' && line.language) s.detectedTheirLanguage = line.language;
    } catch (err) {
      // Transcript line stays without translation
    }
  }

  langs(s) {
    if (!s.settings.languages) s.settings.languages = normalizeLangs({}, { my: s.settings.my_language, their: s.settings.their_language });
    return s.settings.languages;
  }

  // Change one or more language choices during a live session.
  async setLanguages(s, input = {}) {
    const before = { ...this.langs(s) };
    const next = normalizeLangs({ ...before, ...input });
    s.settings.languages = next;
    s.settings.my_language = next.p2_main;
    s.settings.their_language = next.t_spoken;
    this.emit(s, 'copilot:langs', next);
    store.update('copilot_sessions', s.userId, s.id, { settings: s.settings }).catch(() => {});

    if (before.t_target !== next.t_target) {
      // Re-translate the last lines so box 1 shows the new language right away
      const recent = s.transcript.slice(-8);
      Promise.all(recent.map(async (l) => {
        await this.translateLine(s, l);
        this.emit(s, 'copilot:line', l);
      })).catch(() => {});
    }
    if (before.p2_main !== next.p2_main || before.p2_tr !== next.p2_tr) this.requestPanel2(s, { now: true, force: true });
    if (before.p3_main !== next.p3_main || before.p3_tr !== next.p3_tr || (before.t_spoken !== next.t_spoken && next.p3_main === 'auto')) {
      this.runPanel3(s, { force: true }).catch(() => {});
    }
    return next;
  }

  // Manual correction of a speaker label. Meeting lines switch source
  // (me/them); in-person lines set the speaker. Marked as corrected.
  applySpeaker(line, who) {
    if (line.source === 'room') line.speaker = who;
    else if (who !== 'unknown') line.source = who;
    line.corrected = true;
    return line;
  }

  correctSpeaker(s, lineId, who) {
    const line = s.transcript.find(l => l.id === lineId);
    if (!line) return null;
    this.applySpeaker(line, who);
    s.lineVersion = (s.lineVersion || 0) + 1;
    this.emit(s, 'copilot:line', line);
    this.requestPanel2(s);
    return line;
  }

  insertLine(s, line) {
    const idx = s.transcript.findIndex(l => l.t > line.t);
    if (idx === -1) s.transcript.push(line);
    else s.transcript.splice(idx, 0, line);
  }

  transcriptText(s, maxChars = 8000) {
    const photos = (s.screens || []).filter(sc => sc.status === 'done' && sc.result).map((sc) => {
      const r = sc.result;
      const ts = new Date(sc.t).toISOString().slice(11, 19);
      const text = (r.extracted_text || '').replace(/\s+/g, ' ').slice(0, 900);
      return { t: sc.t, text: `[${ts}] PHOTO (${r.content_type}) I took of a screen/slide: ${r.summary}${r.wants?.length ? ` | It asks: ${r.wants.join('; ')}` : ''}${text ? ` | Text on it: ${text}` : ''}` };
    });
    const spoken = s.transcript.map(l => {
      const ts = new Date(l.t).toISOString().slice(11, 19);
      const who = l.source === 'room'
        ? (l.corrected && l.speaker !== 'unknown'
          ? (l.speaker === 'me' ? 'ME' : 'THEM')
          : `VOICE (${l.speaker === 'me' ? 'probably ME' : l.speaker === 'them' ? 'probably THEM' : 'speaker unknown'})`)
        : l.source === 'me' ? 'ME' : 'THEM';
      return { t: l.t, text: `[${ts}] ${who}: ${l.text}${l.translation ? `  (translation: ${l.translation})` : ''}` };
    });
    const lines = [...spoken, ...photos].sort((a, b) => a.t - b.t).map(x => x.text);
    let out = '';
    for (let i = lines.length - 1; i >= 0; i--) {
      if (out.length + lines[i].length > maxChars) break;
      out = `${lines[i]}\n${out}`;
    }
    return out.trim();
  }

  // The language the other person speaks (chosen, else detected)
  theirLanguageCode(s) {
    const L = this.langs(s);
    if (L.t_spoken !== 'auto') return L.t_spoken;
    return s.detectedTheirLanguage || L.p2_main;
  }

  // ---------------------------------------------------------------
  // Panels 2 and 3 run independently: panel 2 (no web search, fast model,
  // short transcript) refreshes a few seconds after every new line; panel 3
  // (may search the web) every ~20 s or when a question is detected.
  // ---------------------------------------------------------------
  async analyze(s, { force = false } = {}) {
    this.requestPanel2(s, { now: true, force });
    await this.runPanel3(s, { force });
  }

  context(s) {
    const L = this.langs(s);
    const mine = languageName(L.p2_main);
    const replyCode = L.p3_main === 'auto' ? this.theirLanguageCode(s) : L.p3_main;
    const trOf = (code, main) => (code === 'none' || code === main ? null : languageName(code));
    return {
      mine,
      p2Tr: trOf(L.p2_tr, L.p2_main),
      replyLang: languageName(replyCode, mine),
      p3Tr: trOf(L.p3_tr, replyCode),
      background: backgroundBlock(s.bg, this.transcriptText(s, 1500)),
      roomNote: (s.settings.mode === 'room'
        ? '\nThis is an in-person conversation recorded by one microphone: lines are labelled VOICE with a guessed speaker, and the guess can be wrong. Use the content to tell who is asking.'
        : '')
        + ((s.screens || []).some(sc => sc.status === 'done')
          ? '\nLines marked PHOTO are photos I took of a screen, slide or document during the session (e.g. the stage screen at a seminar). Use their content too: what it says and what it asks the audience to do.'
          : ''),
    };
  }

  setBusy(s) {
    this.emit(s, 'copilot:analyzing', { on: Boolean(s.p2Busy || s.p3Busy) });
  }

  // Debounced: at most one call in flight, at least PANEL2_MIN_GAP_MS apart.
  requestPanel2(s, { now = false, force = false } = {}) {
    if (s.status !== 'live' && !force) return;
    if (!this.itemCount(s)) return;
    if (s.p2Busy) { s.p2Rerun = true; return; }
    clearTimeout(s.p2Timer);
    const wait = now ? 0 : Math.max(PANEL2_DEBOUNCE_MS, PANEL2_MIN_GAP_MS - (Date.now() - (s.p2StartedAt || 0)));
    s.p2Timer = setTimeout(() => this.runPanel2(s, { force }).catch(() => {}), wait);
  }

  async runPanel2(s, { force = false } = {}) {
    if (s.p2Busy || !this.itemCount(s)) return;
    if (!force && this.itemCount(s) === s.p2Count && s.p2Version === s.lineVersion) return;
    s.p2Busy = true;
    s.p2StartedAt = Date.now();
    s.p2Count = this.itemCount(s);
    s.p2Version = s.lineVersion;
    this.setBusy(s);
    const { mine, p2Tr, background, roomNote } = this.context(s);
    try {
      const out = await ai.respond({
        system: `You assist ME (the user) live during a sales/business meeting. "THEM" is the other side.${roomNote}
When you write, call me "you" and the other side "they" (or their name); never write the labels ME or THEM.
Identify what THEM is asking for or wants. Write in ${mine}.
- "request": one line summarising their main request right now.
- "actions": concrete actions they are asking ME to do (checklist items, short).
- "open_questions": their questions that have not been answered yet.
Use empty arrays when nothing applies. If the transcript is too short or unclear, say so in "request" and set uncertain=true.
${p2Tr
    ? `- "request_tr", "actions_tr", "open_questions_tr": exactly the same content translated into ${p2Tr}: same meaning, same number of items, same order.`
    : '- "request_tr": "" and "actions_tr", "open_questions_tr": [] (no translation wanted).'}
${HONESTY_RULES}`,
        input: `BACKGROUND:\n${background}\n\nTRANSCRIPT (oldest → newest):\n${this.transcriptText(s, 4000)}`,
        schema: PANEL2_SCHEMA,
        schemaName: 'requests',
        maxOutputTokens: 500,
        temperature: 0.2,
      });
      s.panel2 = { ...out.json, at: new Date().toISOString() };
      this.emit(s, 'copilot:panel2', s.panel2);
    } catch (err) {
      this.emit(s, 'copilot:error', { message: `Panel 2 update failed: ${err.message}` });
    } finally {
      s.p2Busy = false;
      this.setBusy(s);
      if (s.p2Rerun) {
        s.p2Rerun = false;
        this.requestPanel2(s);
      }
    }
  }

  async runPanel3(s, { force = false } = {}) {
    if (s.status !== 'live' && !force) return;
    if (!this.itemCount(s)) return;
    if (!force && this.itemCount(s) === s.p3Count) return;
    if (s.p3Busy) { s.p3Rerun = true; return; }
    s.p3Busy = true;
    s.lastAnalysisAt = Date.now();
    s.p3Count = this.itemCount(s);
    this.setBusy(s);
    const { replyLang, p3Tr, background, roomNote } = this.context(s);
    try {
      const out = await ai.respond({
        system: `You assist ME (the user) live during a sales/business meeting. "THEM" is the other side.${roomNote}
When you write, call me "you" and the other side "they" (or their name); never write the labels ME or THEM.
Suggest what I can say right now and the best answer/solution.
- "replies": 1–3 short replies I can say now (1–2 sentences each). "say" is written in ${replyLang}. ${p3Tr ? `"meaning" is the exact ${p3Tr} translation of "say" (same meaning, nothing added).` : '"meaning" is "".'}
- "solution": a concise answer or solution in ${replyLang} using my context, my documents and the conversation (max ~120 words). ${p3Tr ? `"solution_tr": the same solution translated into ${p3Tr}.` : '"solution_tr": "".'}
- Use web search only when a factual question cannot be answered from the background (e.g. public facts, market info, regulations, competitor info). Never search for my own private prices or policies — if they are not in my documents, say they must be confirmed.
- "sources": every web page you relied on (title + url). Empty array if none.
${DRAFT_RULES}
${HONESTY_RULES}`,
        input: `BACKGROUND:\n${background}\n\nTRANSCRIPT (oldest → newest):\n${this.transcriptText(s, 6000)}`,
        schema: PANEL3_SCHEMA,
        schemaName: 'suggestions',
        webSearch: true,
        maxOutputTokens: 1200,
        temperature: 0.4,
      });
      const j = out.json;
      s.panel3 = {
        replies: (j.replies || []).slice(0, 3),
        solution: stripCitationMarkup(j.solution),
        solution_tr: stripCitationMarkup(j.solution_tr || ''),
        uncertain: j.uncertain,
        uncertainty_note: j.uncertainty_note,
        sources: mergeSources(j.sources, out.sources),
        searched: out.searched,
        at: new Date().toISOString(),
      };
      await confirmLinks(s.panel3.sources, 4000);
      if (s.panel3.sources.some(src => !src.verified)) s.panel3.uncertain = true;
      s.suggestionsLog.push(s.panel3);
      this.emit(s, 'copilot:panel3', s.panel3);
    } catch (err) {
      this.emit(s, 'copilot:error', { message: `Panel 3 update failed: ${err.message}` });
    } finally {
      s.p3Busy = false;
      this.setBusy(s);
      if (s.p3Rerun) {
        s.p3Rerun = false;
        setTimeout(() => this.runPanel3(s).catch(() => {}), 1000);
      }
    }
  }

  async persist(s, extra = {}) {
    await store.update('copilot_sessions', s.userId, s.id, {
      transcript: s.transcript,
      summaries: { ...(s.summaries || {}), panel2: s.panel2, screens: this.screensForStore(s) },
      suggestions: s.suggestionsLog.slice(-50),
      ...extra,
    });
  }

  // ---------------------------------------------------------------
  async stop(s) {
    if (s.status !== 'live') return null;
    s.status = 'stopping';
    clearInterval(s.analysisTimer);
    clearTimeout(s.p2Timer);
    clearInterval(s.persistTimer);
    this.emit(s, 'copilot:status', { status: 'stopping' });

    s.summaries = { panel2: s.panel2 };
    if (this.itemCount(s)) {
      try {
        const out = await ai.respond({
          system: `Summarise this meeting for ME (the user) in ${languageName(this.langs(s).p2_main)}. "summary": 3–5 sentences. "key_points": what was discussed/agreed. "next_steps": follow-ups for me. ${HONESTY_RULES}`,
          input: this.transcriptText(s, 20000),
          schema: SUMMARY_SCHEMA,
          schemaName: 'summary',
          maxOutputTokens: 900,
          temperature: 0.2,
        });
        s.summaries.final = out.json;
      } catch (err) {
        s.summaries.final = null;
      }
    }

    const endedAt = new Date().toISOString();
    await this.persist(s, { ended_at: endedAt, status: 'ended' });
    s.status = 'ended';
    this.sessions.delete(s.id);
    this.emit(s, 'copilot:status', { status: 'ended', summaries: s.summaries });
    return { id: s.id, ended_at: endedAt, summaries: s.summaries };
  }
}

module.exports = new LiveSessions();
