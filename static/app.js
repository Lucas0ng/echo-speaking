'use strict';
/* 回声 · 本地版前端 */

/* ================= helpers ================= */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
function h(tag, props, ...kids) {
  const e = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) { if (k == null || k === false) continue; e.append(k.nodeType ? k : document.createTextNode(String(k))); }
  return e;
}
const SVG = {
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="5" width="4" height="14" rx="1"/><rect x="13.5" y="5" width="4" height="14" rx="1"/></svg>',
  speak: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" fill="currentColor" stroke="none"/><path d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11"/></svg>',
  star: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M12 4l2.4 5 5.4.6-4 3.7 1.1 5.4L12 16l-4.9 2.7 1.1-5.4-4-3.7 5.4-.6z"/></svg>',
  starOn: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 4l2.4 5 5.4.6-4 3.7 1.1 5.4L12 16l-4.9 2.7 1.1-5.4-4-3.7 5.4-.6z"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
  mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="9" y="3.5" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v2.5"/></svg>',
  stop: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="6.5" width="11" height="11" rx="2"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  send: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 11.5L20 4l-5.5 16-3-6.5z"/></svg>',
  left: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 6l-6 6 6 6"/></svg>',
  right: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 6l6 6-6 6"/></svg>',
};
const put = (el, ...kids) => el.append(...kids.filter(k => k != null && k !== false)); // Element.append would print "null"
const reput = (el, ...kids) => el.replaceChildren(...kids.flat(9).filter(k => k != null && k !== false));
function ic(name) { const s = h('span', { class: 'ic', 'aria-hidden': 'true' }); s.innerHTML = SVG[name]; return s; }
const z2 = n => String(n).padStart(2, '0');
const ymd = d => d.getFullYear() + '-' + z2(d.getMonth() + 1) + '-' + z2(d.getDate());
const today = () => ymd(new Date());
const fmt = s => (isFinite(s) ? z2(Math.floor(s / 60)) + ':' + z2(Math.floor(s % 60)) : '--:--');
const esc = s => String(s ?? '');

/* ================= api ================= */
async function api(path, opts = {}) {
  let r;
  try { r = await fetch(path, opts); }
  catch {
    // the Mac app (Kaikou.swift) restarts a stopped server by itself; start.command runs it in a terminal window
    throw new Error(window.webkit?.messageHandlers?.kaikou
      ? 'The background service stopped. Echo is restarting it. Wait about 15 seconds and try again.'
      : 'Cannot reach the local service. Make sure the Echo terminal window is still open.');
  }
  let j = null; try { j = await r.json(); } catch {}
  if (!r.ok) throw new Error(j?.error || ('Request failed (' + r.status + ')'));
  return j;
}
const post = (p, body) => api(p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const extOf = b => (/mp4|m4a|aac/.test(b.type) ? '.m4a' : /ogg/.test(b.type) ? '.ogg' : '.webm');
/* think: false turns off DeepSeek's hidden reasoning for short fixed-format tasks (cheaper, faster).
   cache: answers are kept on disk and never paid for twice; cacheOnly: resolve undefined unless already cached. */
async function aiText(prompt, { json = true, messages = null, temperature, think, cache, cacheOnly } = {}) {
  const j = await post('/api/ai/text', { json, messages: messages || [{ role: 'user', content: prompt }], temperature, think, cache, cache_only: cacheOnly });
  if (j.miss) return undefined;
  return json ? j.json : j.text;
}
async function aiAudio(blob, prompt) {
  const fd = new FormData(); fd.append('audio', blob, 'rec' + extOf(blob)); fd.append('prompt', prompt); fd.append('want_json', '1');
  return (await api('/api/ai/audio', { method: 'POST', body: fd })).json;
}
/* arch = { kind, line, meta } archives the recording on the server (audio + transcript + fluency metrics).
   arch = { cloud: true } asks for cloud recognition without archiving (no word timings are then available). */
async function sttFull(blob, ref = '', arch = null) {
  const fd = new FormData(); fd.append('audio', blob, 'rec' + extOf(blob)); fd.append('ref', ref);
  if (arch?.cloud) fd.append('cloud', '1');
  if (arch?.kind) { fd.append('kind', arch.kind); fd.append('line', arch.line || 'daily'); fd.append('meta', JSON.stringify(arch.meta || {})); }
  const j = await api('/api/stt', { method: 'POST', body: fd });
  if (arch?.kind) RECS.dirty = true;
  return j;
}
async function stt(blob, ref = '', arch = null) { return (await sttFull(blob, ref, arch)).text; }
const LEARNER = "The learner is an adult whose first language is Chinese, practising English in an English-only app. "
  + "Their goal is to speak and understand English easily at work and in daily life. They are NOT preparing for an exam: never mention exams, test scores, examiners or IELTS bands, and give advice for real conversations. "
  + "Write everything for the learner in simple, clear English using common words. Never use Chinese or any translation, not even in brackets. When something needs explaining, use simpler words, an everyday scene, a short example or a comparison with a word they know. English examples are natural, spoken and modern.";

/* ================= state ================= */
const S = { days: {}, lessons: {}, srs: {}, cards: {}, errs: {}, pron: { tests: [], drills: {} }, shadow: {}, repairs: [], chatTasks: [], rb: { n: 0, unit: 0, log: [], cur: null }, words: {}, wmeta: {}, profile: null, dict: null, redo: [], prefs: { cur: 1, voice: '', ttsRate: 0.95, autoSpeak: true, level: 'normal', rate: 1, blind: false } };
let LESSONS = [], N = 0, STATUS = {}, CFG = null;
/* Nothing is saved until the stored progress has loaded: saving the empty starting state would wipe it. */
let saveT, stateLoaded = false, saveWarned = false;
function save() {
  if (!stateLoaded) return;
  clearTimeout(saveT);
  saveT = setTimeout(() => post('/api/state', S).then(() => { saveWarned = false; })
    .catch(e => { if (!saveWarned) { saveWarned = true; alertBox('Your progress was not saved: ' + e.message); } }), 400);
}
function day(d = today()) { return S.days[d] || (S.days[d] = {}); }
function lessonRec(n) { return S.lessons[n] || (S.lessons[n] = {}); }
function markDay(flag) { const d = day(); if (flag === 'ch') d.ch = (d.ch || 0) + 1; else d[flag] = true; save(); renderHeader(); }
/* Only speaking marks a step done: shadowing 5 sentences, saying the chunk sentence, or talking on the topic. */
function markLesson(n, step) {
  const L = lessonRec(n);
  if (L.skip) delete L.skip[step];
  (L.d ||= {})[step] = today(); // last day each step was spoken; the next day's warm-up retells the last talk
  if (!L[step]) { L[step] = true; if (lessonDone(n) && !L.at) L.at = today(); }
  markDay(step);
}
/* Moving on without speaking is a skip, kept apart from done: it never counts towards the lesson or the habit dots. */
function skipLesson(n, step) { const L = lessonRec(n); if (!L[step]) { (L.skip ||= {})[step] = today(); save(); } }
const DAY_FLAGS = ['sh', 'ph', 'sp', 'rv', 'rt', 'bl', 'er', 'pr', 'so', 'wu', 'rb', 'wd', 'dt'];
const active = d => { const v = S.days[d]; return !!(v && (v.ch || DAY_FLAGS.some(k => v[k]))); };
const FLAG_ZH = { wu: 'Warm-up', sh: 'Shadowing', ph: 'Phrases', sp: 'Speaking', ch: 'AI Chat', rt: '4/3/2 Retell', so: 'Talk to Yourself', rv: 'Review', er: 'Fix-it List', pr: 'Sounds', bl: 'Baseline', rb: 'Lesson', wd: 'Words', dt: 'Dictation' };
const lastActiveDay = () => Object.keys(S.days).filter(d => d < today() && active(d)).sort().pop() || null;
const daysAgo = d => Math.round((new Date(today() + 'T12:00:00') - new Date(d + 'T12:00:00')) / 864e5);
const relDay = d => { const n = daysAgo(d); return n === 1 ? 'yesterday' : n + ' days ago'; };
const dayWhat = d => Object.keys(FLAG_ZH).filter(k => S.days[d]?.[k]).slice(0, 2).map(k => FLAG_ZH[k]).join(', ');
const level = d => { const v = S.days[d]; if (!v) return 0; return Math.min(3, DAY_FLAGS.filter(k => v[k]).length + (v.ch ? 1 : 0)); };
/* A lesson without a BBC phrase (feed not downloaded) is done after shadowing and speaking. */
const lessonDone = n => { const r = S.lessons[n], L = LESSONS[n - 1]; return !!(r && r.sh && r.sp && (r.ph || (L && !L.b))); };
const lessonsDone = () => Object.keys(S.lessons).filter(k => lessonDone(+k)).length;

/* ================= text to speech ================= */
let VOICES = [];
const voiceName = v => String(v.name || '').replace(/\s*\([^)]*[\u3400-\u9fff][^)]*\)+/g, '').trim(); // macOS adds the language in the system language
function loadVoices() { try { VOICES = speechSynthesis.getVoices().filter(v => /^en[-_]/i.test(v.lang)); } catch { VOICES = []; } }
try { loadVoices(); speechSynthesis.onvoiceschanged = () => { loadVoices(); if (TAB === 'settings') renderSettings(); else if (TAB === 'pron') renderPron(); }; } catch {}
function pickVoice() {
  return VOICES.find(v => v.voiceURI === S.prefs.voice)
    || VOICES.find(v => /en-US/i.test(v.lang) && /(Samantha|Ava|Allison|Zoe|Evan|Nathan)/i.test(v.name))
    || VOICES.find(v => /en-(US|GB)/i.test(v.lang)) || VOICES[0];
}
let speakingBtn = null, sayAudio = null, sayTok = 0;
const TTS_CLIPS = new Map(); // voice + text -> blob URL, kept for this page session
function sayDone(btn, tok) {
  if (tok !== sayTok) return;
  btn?.classList.remove('speaking');
  if (speakingBtn === btn) speakingBtn = null;
}
function stopSay() {
  sayTok++;
  if (sayAudio) { try { sayAudio.pause(); } catch {} sayAudio = null; }
  speakingBtn?.classList.remove('speaking');
  speakingBtn = null;
}
function systemSay(text, btn, tok, rate) {
  if (!('speechSynthesis' in window) || tok !== sayTok) { sayDone(btn, tok); return; }
  const parts = text.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) || [text];
  let i = 0;
  const next = () => {
    if (tok !== sayTok) return;
    if (i >= parts.length) { sayDone(btn, tok); return; }
    const u = new SpeechSynthesisUtterance(parts[i++].trim());
    const v = pickVoice(); if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'en-US';
    u.rate = (rate || 1) * S.prefs.ttsRate; u.onend = next; u.onerror = () => sayDone(btn, tok);
    speechSynthesis.speak(u);
  };
  next();
}
async function playTTS(text, btn, tok, rate, voiceOpt) {
  const voice = voiceOpt || STATUS.tts?.voice || '';
  const key = voice + '\n' + text, cached = TTS_CLIPS.get(key);
  let url = cached;
  if (!url) {
    let r;
    try { r = await fetch('/api/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, voice }) }); }
    catch { throw new Error('tts'); }
    if (tok !== sayTok) return;
    if (!r.ok) throw new Error('tts');
    const blob = await r.blob();
    if (tok !== sayTok) return;
    if (!blob.size) throw new Error('tts');
    url = URL.createObjectURL(blob); TTS_CLIPS.set(key, url);
  }
  if (tok !== sayTok) return;
  const a = new Audio(url);
  a.preservesPitch = true;
  a.playbackRate = (rate || 1) * (S.prefs.ttsRate || 1);
  sayAudio = a;
  a.onended = () => { if (sayAudio === a) { sayAudio = null; sayDone(btn, tok); } };
  try { await a.play(); }
  catch (e) { if (sayAudio === a) sayAudio = null; throw e; }
}
/* opts.rate: 0.75 for Slow; opts.voice: a Bailian voice id (dictation rotates voices); opts.onend: called when it finishes. */
function say(text, btn, opts = {}) {
  if (!text) return;
  const same = !!btn && speakingBtn === btn;
  pauseAll(); // stops the previous clip/Audio and invalidates any request still in flight
  try { speechSynthesis.cancel(); } catch {}
  if (same) return;
  const tok = ++sayTok;
  speakingBtn = btn || null; btn?.classList.add('speaking');
  if (STATUS.tts?.on) {
    playTTS(text, btn, tok, opts.rate, opts.voice).catch(() => { // any failure: silently fall back to the system voice
      if (tok !== sayTok) return;
      if (sayAudio) { try { sayAudio.pause(); } catch {} sayAudio = null; }
      systemSay(text, btn, tok, opts.rate);
    });
  } else systemSay(text, btn, tok, opts.rate);
}
function sayBtn(text, label = 'Listen') { const b = h('button', { class: 'btn ghost icon-btn', title: label, 'aria-label': label }, ic('speak')); b.onclick = () => say(text, b); return b; }

/* ================= chunks (spaced repetition) ================= */
const findChunk = en => Object.entries(S.srs).find(([, v]) => v.en.toLowerCase() === en.trim().toLowerCase());
/* clip = { path, s, e }: where the sentence is in a lesson file, so review can play the original instead of TTS. */
function addChunk(en, zh, src, clip) {
  en = en.trim(); if (!en) return null;
  const ex = findChunk(en); if (ex) { if (zh && !ex[1].zh) { ex[1].zh = zh; save(); } return ex[0]; }
  const id = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  S.srs[id] = { en, zh: zh || '', src: src || '', t: Date.now(), due: Date.now(), ivl: 0, ease: 2.5, reps: 0, ...(clip ? { clip } : {}) };
  save(); updateBadge(); return id;
}
function chunkBtn(en, zh, src, clip) {
  const b = h('button', { class: 'btn ghost icon-btn' });
  const paint = () => { const on = !!findChunk(en); b.replaceChildren(ic(on ? 'starOn' : 'star')); b.title = on ? 'In Phrases (tap to remove)' : 'Add to Phrases'; b.setAttribute('aria-label', b.title); };
  b.onclick = () => { const f = findChunk(en); if (f) { delete S.srs[f[0]]; save(); updateBadge(); } else addChunk(en, zh, src, clip); paint(); };
  paint(); return b;
}
const dueList = () => Object.entries(S.srs).filter(([, v]) => v.due <= Date.now()).sort((a, b) => a[1].due - b[1].due);
function schedule(v, g) {
  v = { ...v }; const DAY = 864e5; const d0 = new Date(); d0.setHours(4, 0, 0, 0); if (Date.now() < d0.getTime()) d0.setDate(d0.getDate() - 1);
  if (g === 0) { v.reps = 0; v.ivl = 0; v.ease = Math.max(1.3, v.ease - 0.2); v.due = Date.now() + 10 * 60e3; return v; }
  if (g === 1) { v.ivl = Math.max(1, Math.round((v.ivl || 1) * 1.2)); v.ease = Math.max(1.3, v.ease - 0.15); }
  else if (g === 2) v.ivl = v.reps === 0 ? 1 : v.reps === 1 ? 3 : Math.round(Math.max(1, v.ivl) * v.ease);
  else { v.ivl = v.reps === 0 ? 3 : Math.round(Math.max(1, v.ivl) * v.ease * 1.3); v.ease += 0.15; }
  v.reps++; v.due = d0.getTime() + v.ivl * DAY; return v;
}
const ivlText = v => (v.ivl === 0 ? '10 min' : v.ivl + (v.ivl === 1 ? ' day' : ' days'));
function updateBadge() {
  const n = dueList().length, b = $('#dueBadge'); b.textContent = n; b.hidden = !n;
  const en = errDueList().length, eb = $('#errBadge'); if (eb) { eb.textContent = en; eb.hidden = !en; }
}

/* ================= audio: lesson files, recorder ================= */
const AUDS = new Map();
function aud(path) {
  if (!AUDS.has(path)) { const a = new Audio('/api/media?path=' + encodeURIComponent(path)); a.preload = 'metadata'; AUDS.set(path, a); }
  return AUDS.get(path);
}
let segTok = 0, mine = null;
function pauseAll(except) {
  for (const a of [...AUDS.values(), ...$$('audio')]) if (a !== except) a.pause();
  if (mine && mine !== except) mine.pause();
  stopSay(); // also invalidates an in-flight /api/tts request and clears the button highlight
}
document.addEventListener('play', e => {
  segTok++;
  for (const a of [...AUDS.values(), ...$$('audio')]) if (a !== e.target) a.pause();
  if (mine) mine.pause();
  if (sayAudio !== e.target) stopSay(); // another sound started: invalidate a TTS request that is still in flight
  try { speechSynthesis.cancel(); } catch {}
}, true);
const NATIVE = new Map();
function nativeAudio(path) { if (!NATIVE.has(path)) NATIVE.set(path, h('audio', { class: 'native', controls: true, preload: 'metadata', src: '/api/media?path=' + encodeURIComponent(path) })); return NATIVE.get(path); }
function stopEverything() { segTok++; pauseAll(); try { speechSynthesis.cancel(); } catch {} }
function playSeg(a, s, e) {
  const tok = ++segTok; pauseAll(a); try { speechSynthesis.cancel(); } catch {}
  a.playbackRate = S.prefs.rate;
  return new Promise(res => {
    const go = () => {
      a.currentTime = Math.max(0, s - 0.06);
      a.play().then(() => {
        const tick = () => {
          if (tok !== segTok || a.paused) return res(false);
          if (a.currentTime >= e + 0.1) { a.pause(); return res(true); }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }).catch(() => res(false));
    };
    if (a.readyState >= 1) go(); else a.addEventListener('loadedmetadata', go, { once: true });
  });
}
function playBlobUrl(url) {
  const tok = ++segTok; pauseAll(); try { speechSynthesis.cancel(); } catch {}
  mine = new Audio(url);
  return new Promise(res => { mine.onended = () => res(tok === segTok); mine.onerror = () => res(false); mine.play().catch(() => res(false)); });
}
/* Cards can remember where their sentence sits in a lesson file (clip = { path, s, e }). */
const hasClip = v => !!(v?.clip && v.clip.path && v.clip.s != null && v.clip.e != null);
function playChunkOriginal(v) {
  if (hasClip(v)) return playSeg(aud(v.clip.path), v.clip.s, v.clip.e);
  say(v.en);
}
function clipBtn(v, label = 'Original', cls = 'btn') {
  return h('button', { class: cls, onclick: () => playSeg(aud(v.clip.path), v.clip.s, v.clip.e) }, label);
}
const Rec = {
  stream: null, mr: null, done: null, owner: null,
  async start(owner) {
    if (this.mr) { this.mr.stop(); await this.done; }
    if (!this.stream || !this.stream.active) {
      try { this.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); }
      catch { throw new Error('Cannot use the microphone. Allow the microphone in the address bar, and in System Settings > Privacy & Security > Microphone.'); }
    }
    stopEverything();
    const mime = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'].find(m => window.MediaRecorder?.isTypeSupported?.(m));
    const mr = new MediaRecorder(this.stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    mr.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
    this.done = new Promise(res => { mr.onstop = () => { this.mr = null; this.owner = null; res(new Blob(chunks, { type: mr.mimeType || 'audio/webm' })); }; });
    this.mr = mr; this.owner = owner; mr.start();
  },
  stop() { if (this.mr && this.mr.state !== 'inactive') this.mr.stop(); return this.done; },
  /* Stops the current recording once the speaker has talked and then stayed quiet for `quiet` s, or after `max` s. */
  autoStop(max, quiet = 1.5) {
    const mr = this.mr; if (!mr) return;
    const cap = setTimeout(() => { if (this.mr === mr) this.stop(); }, max * 1000);
    try {
      this.ctx ||= new AudioContext(); this.ctx.resume?.();
      const src = this.ctx.createMediaStreamSource(this.stream), an = this.ctx.createAnalyser(); an.fftSize = 1024; src.connect(an);
      const buf = new Float32Array(an.fftSize), t0 = performance.now(); let floor = Infinity, spoke = 0, lastLoud = 0;
      const iv = setInterval(() => {
        const now = performance.now();
        if (this.mr !== mr) { clearInterval(iv); clearTimeout(cap); src.disconnect(); return; }
        an.getFloatTimeDomainData(buf); let s = 0; for (const v of buf) s += v * v; const rms = Math.sqrt(s / buf.length);
        if (now - t0 < 300) { floor = Math.min(floor, rms); return; } // room noise before the first word
        if (rms > Math.max(0.02, floor * 3)) { spoke += 50; lastLoud = now; }
        if (spoke >= 300 && now - lastLoud > quiet * 1000) this.stop();
      }, 50);
    } catch { /* no Web Audio: the cap still stops it */ }
  },
  isOn(owner) { return !!this.mr && (owner == null || this.owner === owner); },
};

/* ================= recordings archive & fluency metrics ================= */
const RECS = { list: [], dirty: true, ok: false };
async function loadRecs() {
  if (!RECS.dirty) return RECS.list;
  try { RECS.list = (await api('/api/recordings')).recordings; RECS.dirty = false; RECS.ok = true; } catch {}
  return RECS.list;
}
const recAudio = id => '/api/recordings/' + encodeURIComponent(id) + '/audio';
const KIND_ZH = { talk: 'Speaking', baseline: 'Baseline', r432: '4/3/2 Retell', solo: 'Talk to Yourself', chat: 'AI Chat', shadow: 'Shadowing', chunk: 'Phrase', review: 'Review', pron: 'Sounds', course: 'Lesson', dictation: 'Dictation', words: 'Words' };
const CURVE_KINDS = ['talk', 'baseline', 'r432', 'solo'];
const METRICS = [
  { k: 'wpm', zh: 'Speed', unit: 'wpm', better: 'up', digits: 0, tip: 'Words per minute, not counting um and uh. Pauses count as time.' },
  { k: 'fillers_per100', zh: 'Fillers', unit: 'per 100 words', better: 'down', digits: 1, tip: 'How many um, uh and er you say in every 100 words.' },
  { k: 'mlr', zh: 'Run length', unit: 'words', better: 'up', digits: 1, tip: 'How many words you say in a row before you stop (a pause of 0.25 s or more, or an um, counts as a stop).' },
];
// Curves use free monologues only; rounds 2–3 of a 4/3/2 set repeat round 1, so they would inflate the trend.
// The warm-up retells a talk from before, so it is left out too.
const inCurve = r => r.metrics?.reliable && CURVE_KINDS.includes(r.kind) && !(r.kind === 'r432' && r.meta?.round !== 1) && !r.meta?.warmup;
function metricsView(m, base) {
  if (!m) return null;
  return h('div', { class: 'metrics' },
    h('div', { class: 'metric-row' }, METRICS.map(x => {
      const v = m[x.k] || 0, d = base ? v - (base[x.k] || 0) : 0, shown = Math.abs(d) >= 0.5 * 10 ** -x.digits;
      const good = x.better === 'up' ? d > 0 : d < 0;
      return h('div', { class: 'metric', title: x.tip }, h('b', { text: v.toFixed(x.digits) }),
        base && shown ? h('small', { class: good ? 'up' : 'down', text: (d > 0 ? '+' : '−') + Math.abs(d).toFixed(x.digits) }) : null,
        h('span', { text: x.zh + ' · ' + x.unit }));
    })),
    m.reliable ? null : h('p', { class: m.garbled ? 'err' : 'hint', text: m.garbled ? GARBLED_ZH : 'Under 20 words, so the numbers are not reliable. This one is left out of the curves.' }));
}
const GARBLED_ZH = 'The recognition result repeated itself or looked wrong (this sometimes happens). The numbers are not counted and this one is left out of the curves. Just say it again.';
/* one countdown at a time; stops the recording when the limit is reached */
const TMR = { owner: null, elapsed: 0, limit: 0 };
async function timedRec(owner, limit, rerender) {
  if (Rec.isOn(owner)) { Rec.stop(); return null; }
  try { await Rec.start(owner); } catch (e) { alertBox(e.message); return null; }
  Object.assign(TMR, { owner, elapsed: 0, limit });
  const iv = setInterval(() => { TMR.elapsed++; paintTimer(); if (TMR.elapsed >= limit) Rec.stop(); }, 1000);
  rerender();
  const blob = await Rec.done; clearInterval(iv); if (TMR.owner === owner) TMR.owner = null;
  return blob.size < 800 ? null : blob;
}
function timerView(owner, limit) {
  const on = TMR.owner === owner;
  return h('div', { class: 'timer-inline' + (on ? ' on' : '') }, h('b', { class: 'tmr-num', text: fmt(on ? Math.max(0, limit - TMR.elapsed) : limit) }),
    h('div', { class: 'bar' }, h('i', { class: 'tmr-bar', style: 'width:' + (on ? Math.min(100, TMR.elapsed / limit * 100) : 0) + '%' })));
}
function paintTimer() {
  $$('.timer-inline.on .tmr-num').forEach(e => { e.textContent = fmt(Math.max(0, TMR.limit - TMR.elapsed)); });
  $$('.timer-inline.on .tmr-bar').forEach(e => { e.style.width = Math.min(100, TMR.elapsed / TMR.limit * 100) + '%'; });
}
const recDot = () => h('span', { class: 'rec-dot', style: 'background:#fff' });
/* Fixed benchmark tasks. Never edit the wording or length: month-to-month comparison only works on the identical task. */
const BASELINES = [
  { id: 'intro', line: 'daily', title: 'Daily · Introduce yourself', en: 'Introduce yourself: who you are, what you study, and what a normal day looks like for you.', secs: 60 },
  { id: 'research', line: 'academic', title: 'Academic · Explain your research', en: 'Explain your research to a smart friend from another field: the problem, how you study it, and what you have found so far.', secs: 60 },
];
const BASE_EVERY = 28; // days between benchmark recordings
const baseRecs = b => RECS.list.filter(r => r.kind === 'baseline' && r.meta?.bid === b.id).sort((x, y) => x.t - y.t);
function baseDue(b) { const rs = baseRecs(b); return !rs.length || Date.now() - rs[rs.length - 1].t >= BASE_EVERY * 864e5; }

/* ================= word matching ================= */
const nt = t => t.toLowerCase().replace(/[’‘]/g, "'").replace(/[^a-z0-9']/g, '');
function lev(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
// one letter off in a long word is a spelling variant (EELTSCAST), not a missed word; "car" for "career" still misses
const near = (a, b) => a === b || (Math.min(a.length, b.length) >= 5 && lev(a, b) <= 1);
const WEAK = 0.5; // Whisper's own word probability below this means it guessed: the word was probably not said clearly
/* heardWords: [[word, start, end, probability], ...] from /api/stt; without them every heard word counts as clear */
function align(refText, heardText, heardWords) {
  const toks = refText.split(/\s+/).filter(Boolean);
  const R = toks.map(nt);
  const Hw = (heardWords?.length ? heardWords.map(w => ({ t: nt(w[0]), p: w[3] ?? 1 })) : heardText.split(/\s+/).map(t => ({ t: nt(t), p: 1 }))).filter(x => x.t);
  const H = Hw.map(x => x.t);
  const idx = R.map((w, i) => (w ? i : -1)).filter(i => i >= 0);
  const r = idx.map(i => R[i]);
  const n = r.length, m = H.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = near(r[i], H[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const hit = new Array(toks.length).fill(null); let i = 0, j = 0;
  while (i < n && j < m) { if (near(r[i], H[j])) { hit[idx[i]] = Hw[j].p < WEAK ? 'weak' : true; i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) i++; else j++; }
  for (const k of idx) if (hit[k] == null) hit[k] = false;
  const clear = idx.filter(k => hit[k] === true).length, weak = idx.filter(k => hit[k] === 'weak').length;
  return { toks, hit, weak, score: n ? Math.round((clear + weak / 2) / n * 100) : 0 };
}
function diffView(ref, heard, words) {
  const a = align(ref, heard || '', words);
  return h('div', { class: 'diff' },
    a.toks.map((t, k) => [h('span', { class: a.hit[k] === false ? 'miss' : a.hit[k] === 'weak' ? 'weak' : 'hit', title: a.hit[k] === 'weak' ? 'Not sure about this word. It may not have been clear.' : null, text: t }), ' ']),
    h('span', { class: 'heard', text: 'Heard: ' + (heard || '(nothing heard)') + '  ·  Match ' + a.score + '%' + (a.weak ? '  ·  ' + a.weak + (a.weak === 1 ? ' word' : ' words') + ' may not be clear (yellow)' : '') }));
}

/* ================= sentence shadowing ================= */
function pitchSvg(orig, mine) {
  const W = 600, H = 160, padX = 12, padY = 12;
  const xOf = x => padX + Math.max(0, Math.min(1, x)) * (W - padX * 2);
  const yOf = y => padY + (12 - Math.max(-12, Math.min(12, y))) / 24 * (H - padY * 2);
  /* Unvoiced frames (y: null) break the line, so one contour can become several polylines. */
  const lines = points => {
    const out = []; let seg = [];
    for (const p of Array.isArray(points) ? points : []) {
      const x = p?.x == null ? NaN : Number(p.x), y = p?.y == null ? NaN : Number(p.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) { if (seg.length) { out.push(seg); seg = []; } continue; }
      seg.push(xOf(x).toFixed(1) + ',' + yOf(y).toFixed(1));
    }
    if (seg.length) out.push(seg);
    return out;
  };
  const poly = (points, cls) => lines(points).map(seg => '<polyline class="pitch-line ' + cls + '" points="' + seg.join(' ') + '"/>').join('');
  const zero = yOf(0).toFixed(1);
  return '<svg class="pitch-chart" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Original and your intonation, compared">'
    + '<line class="pitch-zero" x1="' + padX + '" x2="' + (W - padX) + '" y1="' + zero + '" y2="' + zero + '"/>'
    + poly(orig, 'pitch-orig') + poly(mine, 'pitch-mine') + '</svg>';
}
function shHistoryView(hist) {
  const n = hist.length, first = hist[0]?.score, last = hist[n - 1]?.score;
  const bars = h('span', { class: 'sh-bars', 'aria-hidden': 'true' });
  for (const x of hist.slice(-10)) {
    bars.append(h('i', { style: 'height:' + Math.max(2, Math.round((Number(x.score) || 0) * 0.14)) + 'px', title: x.score + '%' }));
  }
  return h('div', { class: 'sh-hist' },
    h('span', { text: n === 1 ? 'Shadowed this sentence once: ' + first + '%' : 'Shadowed this sentence ' + n + ' times: first ' + first + '% → latest ' + last + '%' }),
    bars);
}
const SHADOWS = new Map();
/* First case-insensitive occurrence of the focus words in the sentence, as a character range. */
function focusRange(text, words) {
  const s = String(text ?? ''), w = String(words ?? '').trim();
  if (!w) return null;
  const at = s.toLowerCase().indexOf(w.toLowerCase());
  return at < 0 ? null : { start: at, end: at + w.length };
}
/* wordify() emits .w spans; walk all children in text order and mark the ones overlapping the focus range. */
function markFocusWords(box, text, words, kind) {
  const range = focusRange(text, words);
  if (!range) return box;
  let at = 0;
  for (const node of box.childNodes) {
    const len = String(node.textContent ?? '').length;
    if (node.nodeType === 1 && node.classList?.contains('w') && at < range.end && at + len > range.start) {
      node.classList.add('focus-w', 'focus-w-' + (kind || 'link'));
    }
    at += len;
  }
  return box;
}
class Shadow {
  constructor(path, sents, { onCount, onScore, label } = {}) {
    this.path = path; this.sents = sents; this.cur = 0; this.recs = new Map(); this.res = new Map(); this.ai = new Map();
    this.sa = new Map(); this.saOpen = new Set(); this.focus = new Map();
    this.pitch = new Map(); this.pitchOpen = new Set();
    this.onCount = onCount; this.onScore = onScore; this.label = label || ''; this.auto = false; this.busy = new Set(); this.recording = null;
    this.boothEl = h('div', { class: 'booth' }); this.listEl = h('div', { class: 'script' }); this.barEl = h('div', { class: 'auto-bar' });
  }
  get audio() { return aud(this.path); }
  rerender() { this.renderBooth(); this.renderList(); this.renderBar(); }
  select(i) {
    this.cur = Math.max(0, Math.min(this.sents.length - 1, i)); this.rerender();
    const r = this.listEl.children[this.cur]; if (r) r.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  dur(i) { const s = this.sents[i]; return Math.max(1.2, (s.e - s.s) / (S.prefs.rate || 1)); }
  async record(i) {
    if (Rec.isOn(this)) { Rec.stop(); return; }
    try { await Rec.start(this); } catch (e) { alertBox(e.message); return; }
    this.recording = i; this.rerender();
    Rec.autoStop(Math.max(10, this.dur(i) * 3 + 4));
    const blob = await Rec.done; this.recording = null;
    if (blob.size < 800) { this.rerender(); return; }
    const old = this.recs.get(i); if (old) URL.revokeObjectURL(old.url);
    this.recs.set(i, { blob, url: URL.createObjectURL(blob) });
    this.res.delete(i); this.ai.delete(i);
    const pitchWasOpen = this.pitchOpen.has(i);
    this.pitch.delete(i); // a new take needs a new comparison
    this.onCount?.(this.recs.size);
    this.rerender();
    this.check(i);
    if (pitchWasOpen || (S.prefs.focus !== false && this.focus.get(i)?.kind === 'tone')) this.pitchLoad(i);
  }
  async pitchLoad(i) {
    const rec = this.recs.get(i), s = this.sents[i]; if (!rec || !s) return;
    this.pitchOpen.add(i);
    const old = this.pitch.get(i);
    if (old && !old.error) { this.rerender(); return; } // already loading or done
    this.pitch.set(i, { loading: true });
    this.rerender();
    try {
      const [a, b] = await Promise.all([pitchOfSegment(this.path, s.s, s.e), pitchOfBlob(rec.blob)]);
      if (this.recs.get(i)?.blob !== rec.blob) return; // re-recorded while we were waiting
      const orig = pitchContour(a?.f0), mine = pitchContour(b?.f0);
      this.pitch.set(i, { orig, mine, verdict: pitchVerdict(orig, mine) });
    } catch (e) {
      if (this.recs.get(i)?.blob !== rec.blob) return;
      this.pitch.set(i, { error: e.message });
    }
    if (this.cur === i) this.rerender();
  }
  togglePitch(i) {
    if (this.pitchOpen.has(i)) { this.pitchOpen.delete(i); this.rerender(); }
    else this.pitchLoad(i);
  }
  pitchView(i) {
    if (!this.pitchOpen.has(i)) return null;
    const st = this.pitch.get(i) || { loading: true };
    const box = h('div', { class: 'pitch-box' });
    put(box, h('div', { class: 'pitch-legend' },
      h('span', { class: 'pitch-key' }, h('i', { class: 'pitch-swatch orig' }), 'Original'),
      h('span', { class: 'pitch-key' }, h('i', { class: 'pitch-swatch mine' }), 'You')));
    if (st.loading) { put(box, h('p', { class: 'thinking', text: 'Checking intonation…' })); return box; }
    if (st.error) { put(box, h('p', { class: 'err', text: st.error })); return box; }
    const wrap = h('div', { class: 'pitch-chart-wrap' });
    wrap.innerHTML = pitchSvg(st.orig, st.mine);
    put(box, wrap.firstElementChild || wrap,
      st.verdict
        ? h('p', { class: 'pitch-verdict ' + (st.verdict.same ? 'good' : 'warn'), text: st.verdict.text })
        : h('p', { class: 'hint pitch-verdict', text: 'Too little voiced speech to show the pattern' }),
      h('p', { class: 'hint pitch-hint', text: 'Look at the overall ups and downs and how the end moves. The lines do not have to match exactly.' }));
    return box;
  }
  async check(i) {
    const r = this.recs.get(i); if (!r) return;
    this.busy.add('chk' + i); this.rerender();
    // A result that arrives after a newer take of the same sentence is dropped: the first check is slow
    // (Whisper is still loading) and used to land last, so the first take decided every later result.
    const stale = () => this.recs.get(i) !== r;
    try {
      const ref = this.sents[i].text, j = await sttFull(r.blob, ref, { kind: 'shadow', meta: { src: this.label, ref } });
      if (stale()) return;
      const a = align(ref, j.text, j.words), score = a.score;
      this.res.set(i, { heard: j.text, words: j.words, score });
      if (j.text) { shRecord(this.path, i, score); this.onScore?.(); shadowMisses(ref, a, this.label, { path: this.path, s: this.sents[i].s, e: this.sents[i].e }); } // nothing heard is a failed recording, not a score
    }
    catch (e) { if (!stale()) this.res.set(i, { error: e.message }); }
    finally { if (!stale()) { this.busy.delete('chk' + i); this.rerender(); } }
  }
  async listen(i) {
    const r = this.recs.get(i); if (!r) return;
    this.busy.add('ai' + i); this.rerender();
    try {
      const f = this.focus?.get(i), fp = f && !f.error ? 'This time the learner is practising ONE point: ' + FOCUS_KINDS[f.kind] + ' (' + f.kind + ') on "' + f.words + '", which should sound like "' + f.sound + '". Judge that point first and make it the first issue (or say clearly that they got it).\n' : '';
      const j = await aiAudio(r.blob, LEARNER + '\n\nThe audio is the learner shadowing (repeating) this reference sentence after a native speaker:\n"' + this.sents[i].text + '"\n' + fp + 'Listen carefully to HOW they say it. Judge pronunciation of individual sounds and words, word stress, linking, rhythm and intonation compared with how a native speaker would say this sentence. Be specific and honest; if it sounds good, say so briefly.\nJSON: {"score": integer 1-10 (overall closeness to native delivery), "summary": "one short sentence of overall feedback, in simple English", "issues": [{"word": "the word or phrase", "problem": "what sounds different, in simple English", "tip": "how to fix it, in simple English (you may use example words that have the same sound)"}]} with at most 3 issues.');
      this.ai.set(i, j);
    } catch (e) { this.ai.set(i, { error: e.message }); }
    this.busy.delete('ai' + i); this.rerender();
  }
  async analyze(i) {
    if (this.busy.has('sa' + i)) return;
    if (this.sa.has(i)) {
      if (this.saOpen.has(i)) this.saOpen.delete(i); else this.saOpen.add(i);
      this.rerender(); return;
    }
    this.busy.add('sa' + i); this.saOpen.add(i); this.rerender();
    try {
      const r = await analyzeSentences([this.sents[i].text]);
      this.sa.set(i, r[0]);
    } catch (e) { this.sa.set(i, { error: e.message }); }
    this.busy.delete('sa' + i); this.saOpen.add(i); this.rerender();
  }
  async compare(i) { const r = this.recs.get(i); if (!r) return; const s = this.sents[i]; if (await playSeg(this.audio, s.s, s.e)) await playBlobUrl(r.url); }
  async runAuto() {
    if (this.auto) { this.auto = false; stopEverything(); Rec.stop(); this.rerender(); return; }
    this.auto = true; this.rerender();
    for (let i = this.cur; i < this.sents.length && this.auto; i++) {
      this.select(i);
      const s = this.sents[i];
      if (!(await playSeg(this.audio, s.s, s.e)) || !this.auto) break;
      await this.record(i);
    }
    this.auto = false; this.rerender();
  }
  renderBar() {
    this.barEl.replaceChildren(
      h('span', { class: 'grow', text: this.auto ? 'Auto shadowing: listen, then repeat when the light is on. It moves to the next sentence by itself.' : 'Auto shadowing starts at this sentence. It plays one, records you, then moves on.' }),
      h('button', { class: 'btn ' + (this.auto ? 'rec' : ''), onclick: () => this.runAuto() }, this.auto ? [ic('stop'), 'Stop'] : [ic('play'), 'Auto shadow']));
  }
  focusView(i, rec) {
    if (S.prefs.focus === false) return null;
    const f = this.focus.get(i);
    if (!f) return null;
    const box = h('div', { class: 'focus-note' });
    if (f.loading) { box.append(h('p', { class: 'thinking', text: 'AI is choosing what to practise in this sentence…' })); return box; }
    if (f.error) {
      box.append(h('p', { class: 'err' }, f.error, ' ', h('button', { class: 'btn ghost small', onclick: () => { this.focus.delete(i); this.rerender(); } }, 'Try again')));
      return box;
    }
    const kind = FOCUS_KINDS[f.kind] ? f.kind : 'link';
    box.append(h('div', { class: 'focus-head' },
      h('span', { class: 'focus-label', text: 'Focus for this sentence' }),
      h('span', { class: 'tag focus-tag ' + kind, text: FOCUS_KINDS[kind] }),
      h('span', { class: 'focus-sound' + (S.prefs.blind && !rec ? ' blind' : ''), text: f.sound || '' })));
    if (f.tip) box.append(h('p', { class: 'hint focus-tip', text: f.tip }));
    return box;
  }
  renderBooth() {
    const i = this.cur, s = this.sents[i]; if (!s) return;
    const rec = this.recs.get(i), res = this.res.get(i), ai = this.ai.get(i), recOn = this.recording === i;
    if (S.prefs.focus !== false && !this.focus.has(i)) {
      this.focus.set(i, { loading: true });
      shadowFocus(this.path, this.sents, i).then(f => {
        this.focus.set(i, f || { error: 'AI did not return a focus for this sentence. Try again.' });
        if (this.cur === i && f?.kind === 'tone' && this.recs.has(i) && !this.pitchOpen.has(i)) this.pitchLoad(i);
        else if (this.cur === i) this.rerender();
      }).catch(e => {
        this.focus.set(i, { error: e.message });
        if (this.cur === i) this.rerender();
      });
    }
    this.boothEl.className = 'booth' + (recOn ? ' live' : '');
    const fp = S.prefs.focus !== false ? this.focus.get(i) : null;
    const hist = shHistory(this.path, i);
    const lineText = markFocusWords(wordify(s.text, { src: this.label, clip: { path: this.path, s: s.s, e: s.e } }), s.text, fp?.words, fp?.kind);
    const kids = [
      h('div', { class: 'meta' }, h('span', { text: 'Sentence ' + (i + 1) + ' of ' + this.sents.length }), h('span', { text: fmt(s.s) + ' – ' + fmt(s.e) })),
      this.focusView(i, rec),
      h('p', { class: 'line' + (S.prefs.blind && !rec ? ' blind' : '') }, lineText),
      hist.length ? shHistoryView(hist) : null,
      h('div', { class: 'controls' },
        h('button', { class: 'big-play', title: 'Listen to the original', 'aria-label': 'Listen to the original', onclick: () => playSeg(this.audio, s.s, s.e) }, ic('play')),
        h('button', { class: 'big-rec' + (recOn ? ' on' : ''), onclick: () => this.record(i) }, recOn ? [h('span', { class: 'rec-dot', style: 'background:#fff' }), 'Done'] : [ic('mic'), rec ? 'Try again' : 'Shadow']),
        rec ? h('button', { class: 'btn', onclick: () => playBlobUrl(rec.url) }, 'My voice') : null,
        rec ? h('button', { class: 'btn', onclick: () => this.compare(i) }, 'Compare') : null,
        rec ? h('button', { class: 'btn', onclick: () => this.togglePitch(i) }, this.pitchOpen.has(i) ? 'Hide intonation' : 'Intonation') : null,
        rec ? h('button', { class: 'btn', disabled: this.busy.has('ai' + i), onclick: () => this.listen(i) }, this.busy.has('ai' + i) ? 'AI is listening…' : 'AI check') : null,
        h('button', { class: 'btn', disabled: this.busy.has('sa' + i), onclick: () => this.analyze(i) }, this.busy.has('sa' + i) ? 'AI is working…' : 'Break it down'),
        h('span', { class: 'grow' }),
        chunkBtn(s.text, '', this.label, { path: this.path, s: s.s, e: s.e }),
        h('button', { class: 'btn ghost icon-btn', 'aria-label': 'Previous sentence', title: 'Previous sentence', disabled: i <= 0, onclick: () => this.select(i - 1) }, ic('left')),
        h('button', { class: 'btn ghost icon-btn', 'aria-label': 'Next sentence', title: 'Next sentence', disabled: i >= this.sents.length - 1, onclick: () => this.select(i + 1) }, ic('right'))),
    ];
    if (recOn) kids.push(h('p', { class: 'hint', text: 'Recording. Say it, then stop for a moment. It ends by itself.' })); // the last take's result would read as this one's
    else if (this.busy.has('chk' + i)) kids.push(h('p', { class: 'thinking', text: 'Checking…' }));
    else if (res?.error) kids.push(h('p', { class: 'err', text: res.error }));
    else if (res && !res.heard) kids.push(h('p', { class: 'err', text: 'I did not hear you, so there is no score. Tap Try again and say it once more.' }));
    else if (res) kids.push(diffView(s.text, res.heard, res.words));
    else if (!rec) kids.push(h('p', { class: 'hint', text: 'Listen to the original, then tap Shadow. Stop for a moment when you finish. Words that were not clear get marked.' }));
    const pv = this.pitchView(i); if (pv) kids.push(pv);
    if (ai) kids.push(ai.error ? h('p', { class: 'err', text: ai.error }) : h('div', { class: 'ai-note' },
      h('div', { class: 'row' }, ai.score != null ? h('span', { class: 'tag lamp', text: 'Sound ' + ai.score + ' / 10' }) : null, h('span', { text: esc(ai.summary) })),
      (ai.issues || []).slice(0, 3).map(x => h('div', { class: 'small' }, h('b', { text: esc(x.word) }), ': ' + esc(x.problem) + (x.tip ? '. ' + x.tip : '')))));
    const sa = this.sa.get(i);
    if (sa && this.saOpen.has(i)) kids.push(sa.error ? h('p', { class: 'err', text: sa.error }) : analysisView(sa, { mine: false, src: this.label }));
    this.boothEl.replaceChildren(); put(this.boothEl, ...kids);
  }
  renderList() {
    const keep = this.listEl.scrollTop;
    this.listEl.replaceChildren(...this.sents.map((s, i) => {
      const res = this.res.get(i), rec = this.recs.get(i), hist = shHistory(this.path, i);
      const lastPast = hist.length ? hist[hist.length - 1].score : null;
      const st = this.recording === i ? h('span', { class: 'st' }, h('span', { class: 'rec-dot' })) :
        res?.heard ? h('span', { class: 'st' + (res.score >= 80 ? ' ok' : ''), text: res.score + '%' }) :
        lastPast != null ? h('span', { class: 'st past', title: 'Last time', text: lastPast + '%' }) :
        rec && !res ? h('span', { class: 'st ok' }, ic('check')) : h('span', { class: 'st' });
      return h('div', { class: 'sent' + (i === this.cur ? ' cur' : ''), onclick: () => this.select(i) },
        h('span', { class: 'ts', text: fmt(s.s) }), h('span', { class: 'tx' + (S.prefs.blind && !rec ? ' blind' : ''), text: s.text }), st);
    }));
    this.listEl.scrollTop = keep;
  }
  view({ list = true } = {}) {
    this.rerender();
    return h('div', { class: 'card' }, this.boothEl, list ? this.barEl : null, list ? this.listEl : null);
  }
}

/* ================= transcripts ================= */
const TR = new Map();
async function transcript(path) {
  if (TR.get(path)?.sentences) return TR.get(path);
  const j = await api('/api/transcript?ensure=1&path=' + encodeURIComponent(path));
  TR.set(path, j); return j;
}
const POLL = {};
function pollLater(path) {
  clearTimeout(POLL[path]);
  POLL[path] = setTimeout(async () => {
    const j = await api('/api/transcript?path=' + encodeURIComponent(path)).catch(() => null);
    if (j?.sentences) { TR.set(path, j); if (TAB === 'today') renderToday(); return; }
    const el = document.getElementById('trHint-' + path);
    if (el && j) el.textContent = 'Making sentence-by-sentence subtitles (' + (j.queue || 0) + ' ahead in the queue). Listen to the whole episode for now.';
    pollLater(path);
  }, 4000);
}

/* ================= header & tabs ================= */
function renderHeader() {
  // A dot for each of the last 7 days shows at a glance how long it has been; the words count this calendar week (Monday first).
  const wk = $('#weekDots'); wk.replaceChildren();
  for (let i = 6; i >= 0; i--) { const d = new Date(); d.setDate(d.getDate() - i); const k = ymd(d); wk.append(h('i', { class: (active(k) ? 'on' : '') + (i === 0 ? ' today' : ''), title: k })); }
  const mon = new Date(); mon.setDate(mon.getDate() - (mon.getDay() + 6) % 7);
  let nWk = 0; for (let i = 0; i < 7; i++) { const d = new Date(mon); d.setDate(mon.getDate() + i); nWk += active(ymd(d)); }
  const last = lastActiveDay();
  $('#habitLine').textContent = active(today()) ? 'Practised today · ' + nWk + ' of 7 days this week'
    : (nWk ? nWk + ' of 7 days this week' : 'Not started this week') + (last ? ' · Last time ' + relDay(last) + ': ' + dayWhat(last) : '');
  // Rebirth 的倒计时；course.json 没载入时保持旧的雅思课号。
  if (COURSE) {
    const done = Math.max(0, Number(S.rb?.n) || 0);
    const left = Math.max(0, (Number(COURSE.total) || 0) - done);
    const m = Math.max(1, Number(COURSE.milestone) || 1);
    $('#subline').textContent = left + ' lessons left · ' + (m - (done % m)) + ' to the next milestone';
  } else {
    $('#subline').textContent = N ? 'Lesson ' + S.prefs.cur + ' of ' + N : '';
  }
  if (STATUS.lessons) $('#railFoot').textContent = STATUS.ielts_transcribed >= STATUS.lessons ? 'All subtitles ready' : 'Subtitles ' + STATUS.ielts_transcribed + ' / ' + STATUS.lessons + ', made in the background';
}
let TAB = 'today';
function setTab(t) {
  togglePageHelp(false);
  if (t === 'log') t = 'progress';
  if (!['today', 'lookup', 'dictation', 'review', 'words', 'patterns', 'ielts', 'mine', 'retell', 'solo', 'chunks', 'errors', 'pron', 'chat', 'progress', 'settings', 'help'].includes(t)) t = 'today';
  if (TAB !== t) stopEverything();
  TAB = t;
  $$('.nav a').forEach(a => a.setAttribute('aria-selected', String(a.dataset.tab === t)));
  $$('main[data-view]').forEach(m => { m.hidden = m.dataset.view !== t; });
  ({ today: renderCourse, lookup: renderLookUp, dictation: renderDictation, review: renderWordReview, words: renderMyWords, patterns: renderPatterns, ielts: renderToday, mine: renderMine, retell: renderRetell, solo: renderSolo, chunks: renderChunks, errors: renderErrors, pron: renderPron, chat: renderChat, progress: renderProgress, settings: renderSettings, help: renderHelp })[t]();
  if (location.hash !== '#' + t) history.replaceState(null, '', '#' + t);
  $('#pageHelp').hidden = t === 'help';
}
$$('.nav a').forEach(a => a.addEventListener('click', e => { e.preventDefault(); setTab(a.dataset.tab); }));
$('#railLook')?.addEventListener('submit', e => { e.preventDefault(); const q = $('#railLookInput').value.trim(); if (q) { $('#railLookInput').value = ''; openLookUp(q); } });
window.addEventListener('hashchange', () => { const t = location.hash.slice(1); if (t && t !== TAB) setTab(t); });
function alertBox(msg) { const n = h('div', { class: 'notice', style: 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:20;max-width:90vw;box-shadow:0 6px 24px rgba(0,0,0,.18)' }, msg); document.body.append(n); setTimeout(() => n.remove(), 5000); }

/* ================= TODAY ================= */
const topicText = L => L.t;
function promptText(L) { const t = L.t; if (L.p === 2) return 'Describe ' + t.charAt(0).toLowerCase() + t.slice(1) + '.'; if (L.p === 3) return 'Discuss: ' + t + '. What do you think, and why?'; return 'Talk about: ' + t + '.'; }
function needKeyNote(kind) {
  const ok = kind === 'omni' ? STATUS.providers?.omni : STATUS.providers?.[STATUS.text_provider];
  if (ok) return null;
  return h('p', { class: 'hint warn' }, kind === 'omni' ? 'AI check needs a Bailian (Qwen-Omni) API key. Add it in Settings.' : 'AI features need a DeepSeek or GLM API key. Add it in Settings.', ' ', h('a', { href: '#settings', onclick: e => { e.preventDefault(); setTab('settings'); } }, 'Open Settings'));
}
const LP = {};
const lp = n => LP[n] || (LP[n] = { sentence: '', check: null, talk: '', review: null, audioReview: null, blob: null, busy: {}, step: null });
function seg(values, cur, onPick, fmtv = v => v + '×') {
  const box = h('div', { class: 'seg', role: 'group' });
  for (const v of values) box.append(h('button', { 'aria-pressed': String(v === cur), onclick: e => { $$('button', box).forEach(b => b.setAttribute('aria-pressed', String(b === e.currentTarget))); onPick(v); } }, fmtv(v)));
  return box;
}
function micButton(owner, onBlob, labels = ['Speak', 'Stop']) {
  const on = Rec.isOn(owner);
  return h('button', { class: 'btn ' + (on ? 'rec' : ''), onclick: async () => {
    if (Rec.isOn(owner)) { Rec.stop(); return; }
    try { await Rec.start(owner); } catch (e) { alertBox(e.message); return; }
    rerenderOwner(owner);
    const blob = await Rec.done; rerenderOwner(owner); if (blob.size > 800) onBlob(blob);
  } }, on ? [h('span', { class: 'rec-dot', style: 'background:#fff' }), labels[1]] : [ic('mic'), labels[0]]);
}
function rerenderOwner(owner) {
  if (String(owner).startsWith('pron')) renderPron();
  else if (String(owner).startsWith('chat')) renderChat();
  else if (String(owner).startsWith('rev')) renderChunks();
  else if (String(owner).startsWith('err')) renderErrors();
  else if (String(owner).startsWith('rb')) renderCourse();
  else renderToday();
}

let RTOK = 0;
async function renderToday() {
  // guide.js 等旧代码仍直接调用 renderToday()；在「今天」页上应重画新课程，在「雅思跟读」页上才画旧课程。
  if (TAB === 'today' && !$('#view-today').hidden) { renderCourse(); return; }
  const root = $('#view-ielts'); if (root.hidden) return;
  const myTok = ++RTOK;
  if (!N) { root.replaceChildren(...[guideCard(), h('p', { class: 'err', text: STATUS.lesson_error || 'No lessons found. Check the materials folder in Settings.' })].filter(Boolean)); return; }
  const n = S.prefs.cur, L = LESSONS[n - 1], rec = lessonRec(n), st = lp(n);
  if (!st.step) st.step = !rec.sh ? 1 : !rec.ph && L.b ? 2 : !rec.sp ? 3 : 1;
  const frag = [];
  const gc = guideCard(); if (gc) frag.push(gc);
  const due = RECS.ok ? BASELINES.filter(baseDue) : [];
  if (due.length) frag.push(h('div', { class: 'notice row' }, h('span', { class: 'grow', text: 'Baseline recordings due this month: ' + due.map(b => b.title).join(', ') + '. Each takes 1 minute. Every month you can compare with the first one.' }),
    h('button', { class: 'btn', onclick: () => setTab('progress') }, 'Record')));

  const sel = h('select', { 'aria-label': 'Choose a lesson', onchange: e => goLesson(+e.target.value) },
    LESSONS.map((x, i) => { const r = S.lessons[i + 1]; return h('option', { value: i + 1, selected: i + 1 === n }, (lessonDone(i + 1) ? '✓ ' : '') + (i + 1) + '. ' + x.t); }));
  frag.push(h('header', { class: 'lesson-head' },
    h('div', { class: 'lesson-nav' },
      h('div', { class: 'row' },
        h('button', { class: 'btn ghost icon-btn', 'aria-label': 'Previous lesson', disabled: n <= 1, onclick: () => goLesson(n - 1) }, ic('left')),
        h('span', { class: 'mono', text: 'Lesson ' + n + ' of ' + N }),
        h('button', { class: 'btn ghost icon-btn', 'aria-label': 'Next lesson', disabled: n >= N, onclick: () => goLesson(n + 1) }, ic('right'))), sel),
    h('h2', { class: 'lesson-title', text: L.t }),
    h('div', { class: 'lesson-sub' }, h('span', { class: 'tag', text: 'IELTSCast topic' }), L.x ? h('span', { class: 'tag lamp', text: 'Phrase of the day: ' + L.x }) : null)));

  const wu = warmupCard(n); if (wu) frag.push(wu);
  const steps = [[1, 'Shadowing', 'Shadow 5 sentences, about 5 min', 'sh'], [2, 'Phrase', L.b ? 'BBC audio, about 3 min' : 'None in this lesson', 'ph'], [3, 'Speaking', 'Talk, then fix one thing, about 3 min', 'sp']];
  frag.push(h('nav', { class: 'stepper', 'aria-label': 'Lesson steps' }, steps.map(([k, t, sub, flag]) =>
    h('button', { class: rec[flag] ? 'is-done' : '', 'aria-current': st.step === k ? 'step' : null, onclick: () => { st.step = k; stopEverything(); renderToday(); } },
      h('span', { class: 'n' }, rec[flag] ? ic('check') : String(k)), h('b', { text: t }), h('small', { text: !rec[flag] && rec.skip?.[flag] ? 'Skipped' : sub })))));

  const panel = h('section', { class: 'panel' });
  if (st.step === 1) await buildStep1(panel, n, L, rec);
  else if (st.step === 2) await buildStep2(panel, n, L, rec, st);
  else buildStep3(panel, n, L, rec, st);
  frag.push(panel);
  frag.push(closingCard());

  if (lessonDone(n)) frag.push(h('div', { class: 'next-cta' }, h('span', { text: 'Lesson ' + n + ' is done.' }),
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => startChatOn(n) }, 'Chat about this topic'), n < N ? h('button', { class: 'btn primary', onclick: () => goLesson(n + 1) }, 'Next lesson') : null)));

  if (myTok !== RTOK || $('#view-ielts').hidden || S.prefs.cur !== n) return;
  const y = window.scrollY; root.replaceChildren(...frag); window.scrollTo(0, y);
}
/* The day opens with a 1-minute retell of the last lesson talked about. After a gap of a day or more it is the way back in:
   that minute alone counts as having spoken today. */
const WU = { busy: false, j: null, m: 0 };
function warmupSource(cur) {
  let best = null;
  for (const [k, r] of Object.entries(S.lessons)) {
    const m = +k, d = r?.d?.sp || r?.at || '';
    if (!r?.sp || !LESSONS[m - 1] || d === today() || (!d && m === cur)) continue;
    if (!best || d > best.d || (d === best.d && m > best.m)) best = { m, d };
  }
  return best ? best.m : 0;
}
function warmupCard(cur) {
  const m = WU.j ? WU.m : warmupSource(cur); if (!m) return null;
  const P = LESSONS[m - 1], natural = S.lessons[m]?.natural || '';
  if (S.days[today()]?.wu && !WU.j) return h('div', { class: 'notice row' }, ic('check'), h('span', { text: 'Warm-up done today: you retold "' + P.t + '".' }));
  const last = lastActiveDay(), gap = !active(today()) && last && daysAgo(last) >= 2 ? daysAgo(last) - 1 : 0;
  const on = TMR.owner === 'wu';
  const btn = h('button', { class: 'btn ' + (on ? 'rec' : 'primary'), disabled: WU.busy, onclick: async () => {
    const blob = await timedRec('wu', 60, renderToday); if (!blob) { renderToday(); return; }
    WU.busy = true; WU.j = null; WU.m = m; renderToday();
    try {
      WU.j = await sttFull(blob, '', { kind: 'talk', meta: { lesson: m, topic: P.t, prompt: promptText(P), warmup: true } });
      if (spoke(WU.j, SP_MIN_WORDS)) markDay('wu');
    } catch (e) { alertBox(e.message); }
    WU.busy = false; renderToday();
  } }, on ? [recDot(), 'Done'] : [ic('mic'), WU.j ? 'Again' : 'Start']);
  const box = h('div', { class: 'result' },
    h('h3', { text: gap ? 'It has been ' + gap + (gap === 1 ? ' day' : ' days') + '. That is fine. Start with 1 minute.' : 'Warm-up · Retell last time (about 2 min)' }),
    h('p', {}, 'Last time you talked about "' + P.t + '". Talk about it again for 1 minute, without notes', P.x ? [' and try to use ', h('mark', { text: P.x })] : null, '.'),
    gap ? h('p', { class: 'hint', text: 'After this minute, today counts as practised. Do as much of the rest as you like.' }) : null,
    h('div', { class: 'row' }, btn, timerView('wu', 60)),
    WU.busy ? h('p', { class: 'thinking', text: 'Writing it down…' }) : null);
  if (WU.j && !WU.busy) {
    const ok = spoke(WU.j, SP_MIN_WORDS);
    put(box, ok ? null : h('p', { class: 'err', text: 'That was too short or not clear (at least ' + SP_MIN_WORDS + ' words). Say it again.' }),
      ok && P.x ? h('p', {}, h('span', { class: 'tag ' + (chunkIn(P.x, WU.j.text) ? 'good' : ''), text: chunkIn(P.x, WU.j.text) ? 'You used "' + P.x + '"' : 'You did not use "' + P.x + '" this time' })) : null,
      ok ? metricsView(WU.j.metrics) : null,
      ok && natural ? h('details', {}, h('summary', { text: 'A more natural way to say it, from last time' }), h('div', { class: 'say' }, h('p', { text: natural }), sayBtn(natural))) : null);
  }
  return box;
}
/* End of the session: what is due for review, then one optional extra picked by how long each method has been left. */
const EXTRAS = [
  { k: 'rt', every: 7, tab: 'retell', title: '4/3/2 Retell', why: 'Tell the same story three times, a bit shorter each time. Great for fluency.' },
  { k: 'ch', every: 7, tab: 'chat', title: 'AI Chat', why: 'Chat with the AI in a real situation. Practise reacting and asking questions.' },
  { k: 'so', every: 3, tab: 'solo', title: 'Talk to Yourself, 60 seconds', why: 'Keep talking for 60 seconds, even if you get stuck.' },
  { k: 'pr', every: 14, tab: 'pron', title: 'Sounds', why: 'Practise the sounds you mix up.' },
];
function pickExtra() {
  const since = k => { const d = Object.keys(S.days).filter(x => S.days[x]?.[k]).sort().pop(); return d ? daysAgo(d) : Infinity; };
  return EXTRAS.map(x => ({ ...x, n: since(x.k) })).filter(x => x.n > 0).sort((a, b) => b.n / b.every - a.n / a.every)[0] || null;
}
function closingCard() {
  const nCards = dueList().length, nErr = errDueList().length, x = pickExtra();
  const box = h('div', { class: 'result' }, h('h3', { text: 'Wrap-up · about 2 min' }));
  if (nCards || nErr) box.append(h('div', { class: 'row' },
    h('span', { class: 'grow', text: [nCards ? nCards + (nCards === 1 ? ' phrase' : ' phrases') + ' due' : '', nErr ? nErr + ' in the Fix-it List to check' : ''].filter(Boolean).join(', ') + '. Do a few.' }),
    nErr ? h('button', { class: 'btn', onclick: () => setTab('errors') }, 'Fix-it List') : null,
    nCards ? h('button', { class: 'btn', onclick: () => setTab('chunks') }, 'Phrases') : null));
  else box.append(h('p', { class: 'hint', text: 'Nothing to review today.' }));
  if (x) box.append(h('div', { class: 'row' },
    h('p', { class: 'grow' }, h('b', { text: 'Extra practice today (optional): ' + x.title }), h('br'), h('span', { class: 'hint', text: x.why + (x.n === Infinity ? ' You have not tried it yet.' : ' Last time was ' + x.n + (x.n === 1 ? ' day' : ' days') + ' ago.') })),
    h('button', { class: 'btn ghost', onclick: () => setTab(x.tab) }, 'Go', ic('right'))));
  return box;
}
function nextStepButton(n, k, rec, flag, how) {
  const st = lp(n), done = rec[flag];
  return h('div', { class: 'panel-foot' },
    done ? h('span', { class: 'tag good', text: 'This step is done' }) : h('span', { class: 'hint', text: how }),
    h('span', { class: 'grow' }),
    k < 3 ? h('button', { class: 'btn ' + (done ? 'primary' : 'ghost'), onclick: () => { if (!done) skipLesson(n, flag); st.step = k + 1; stopEverything(); renderToday(); window.scrollTo({ top: 0 }); } }, done ? 'Next step' : 'Skip for now', ic('right')) :
      h('button', { class: 'btn', onclick: () => startChatOn(n) }, 'Chat about this topic'));
}
async function buildStep1(panel, n, L, rec) {
  let tr = TR.get(L.f);
  if (!tr?.sentences) { try { tr = await transcript(L.f); } catch (e) { tr = { status: 'error', error: e.message }; } }
  if (tr.sentences) {
    let sh = SHADOWS.get(L.f);
    const fstEl = h('span', { class: 'sh-file-stats' });
    const paintFst = () => {
      const fst = shFileStats(L.f);
      fstEl.textContent = fst.n ? '· Shadowed ' + fst.n + (fst.n === 1 ? ' sentence' : ' sentences') + ' in this episode. Average: first ' + fst.first + '% → latest ' + fst.last + '%' : '';
      fstEl.hidden = !fst.n;
    };
    if (!sh) { sh = new Shadow(L.f, tr.sentences, { label: 'IELTSCast: ' + L.t, onScore: paintFst, onCount: c => { if (c >= 5 && !lessonRec(n).sh) markLesson(n, 'sh'); } }); SHADOWS.set(L.f, sh); }
    else sh.onScore = paintFst;
    paintFst();
    put(panel,
      h('p', { class: 'intro', text: (L.w ? 'This episode has pauses in the audio. ' : '') + 'Pick a sentence, listen to the original, then shadow it. Your voice is checked automatically. Shadow 5 sentences to finish this step.' }),
      sh.view(),
      h('div', { class: 'script-bar' },
        h('span', {}, 'Speed'), seg([0.75, 0.85, 1], S.prefs.rate, v => { S.prefs.rate = v; save(); }),
        h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: S.prefs.focus !== false, onchange: e => { S.prefs.focus = e.target.checked; save(); sh.rerender(); } }), 'One focus point per sentence'),
        h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: S.prefs.blind, onchange: e => { S.prefs.blind = e.target.checked; save(); sh.rerender(); } }), 'Blind shadowing: hide the text until you shadow'),
        h('span', { class: 'grow' }), h('span', { class: 'mono', text: 'Shadowed ' + sh.recs.size + ' / ' + sh.sents.length }), fstEl),
      needKeyNote('omni'));
  } else {
    panel.append(h('p', { class: 'thinking', id: 'trHint-' + L.f, text: String(tr.status).startsWith('error') ? 'Subtitles failed: ' + (tr.error || tr.status) : 'Making sentence-by-sentence subtitles for this episode. This takes a minute or two. Listen to the whole episode for now.' }), nativeAudio(L.f));
    pollLater(L.f);
  }
  panel.append(nextStepButton(n, 1, rec, 'sh', 'Shadow 5 sentences and this step finishes by itself.'));
}
async function buildStep2(panel, n, L, rec, st) {
  if (!L.b) {
    panel.append(h('p', { class: 'intro', text: 'This lesson has no BBC phrase because the BBC audio was not downloaded. Skip this step and go to Speaking.' }),
      h('div', { class: 'panel-foot' }, h('span', { class: 'grow' }), h('button', { class: 'btn primary', onclick: () => { st.step = 3; stopEverything(); renderToday(); window.scrollTo({ top: 0 }); } }, 'Next step', ic('right'))));
    return;
  }
  const card = S.cards[n]?.meaning ? S.cards[n] : null; // older cards without an English meaning are made again
  panel.append(
    h('div', { class: 'phrase-hero' }, h('div', { class: 'phrase grow' }, h('mark', { text: L.x })), sayBtn(L.x, 'Listen to the phrase'), chunkBtn(L.x, card?.meaning || '', 'BBC The English We Speak')),
    h('p', { class: 'intro', text: 'Listen to the BBC audio and notice when people use this phrase. Then read the explanation. Last, say a sentence about yourself with it.' }),
    nativeAudio(L.b));
  const btr = TR.get(L.b)?.sentences ? TR.get(L.b) : await transcript(L.b).catch(() => ({}));
  if (btr.sentences) {
    const stop = ['the', 'and', 'your', 'someone', 'something', "one's", 'into', 'with', 'for', 'out'];
    const keys = L.x.toLowerCase().replace(/[^a-z' ]/g, ' ').split(/\s+/).filter(w => w.length > 2 && !stop.includes(w));
    const hits = btr.sentences.filter(s => { const t = s.text.toLowerCase(); return keys.length && keys.every(k => t.includes(k.slice(0, Math.max(3, k.length - 2)))); }).slice(0, 6);
    if (hits.length) {
      let bsh = SHADOWS.get(L.b + '#hits');
      if (!bsh) { bsh = new Shadow(L.b, hits, { label: 'BBC: ' + L.x }); SHADOWS.set(L.b + '#hits', bsh); }
      panel.append(h('h3', { class: 'sub-h', text: 'How it is used in the audio. Shadow it.' }), bsh.view());
    }
  } else pollLater(L.b);
  const cardBox = h('div', { class: 'card' });
  if (card) renderCard(cardBox, card, L);
  else {
    const out = h('div');
    const b = h('button', { class: 'btn', disabled: !!st.busy.card, onclick: async () => {
      st.busy.card = true; b.disabled = true; out.replaceChildren(h('p', { class: 'thinking', text: 'AI is writing the explanation…' }));
      try {
        const c = await aiText(LEARNER + '\n\nExplain the English chunk "' + L.x + '" (topic of a BBC Learning English "The English We Speak" episode). Write your own examples.\nJSON: {"meaning": "what it means, in one short sentence of simple English", "register": "informal" | "neutral" | "slang" | "formal", "note": "when to use it and when not to, in one or two sentences of simple English", "examples": [{"en": "..."}]} with exactly 3 examples: one about study or research life, one about daily life, one short reply in a conversation.', { think: false });
        if (!c?.meaning || !Array.isArray(c.examples)) throw new Error('The AI answer was not in the right format. Try again.');
        S.cards[n] = { meaning: String(c.meaning), register: String(c.register || ''), note: String(c.note || ''), examples: c.examples.slice(0, 3).map(e => ({ en: String(e.en || '') })) };
        addChunk(L.x, S.cards[n].meaning, 'BBC The English We Speak');
        save(); st.busy.card = false; renderToday();
      } catch (e) { st.busy.card = false; b.disabled = false; out.replaceChildren(h('p', { class: 'err', text: e.message })); }
    } }, 'Explain this phrase');
    put(cardBox, h('div', { class: 'row' }, b, h('span', { class: 'hint', text: 'The phrase is added to Phrases and comes back for review.' })), out, needKeyNote('text'));
  }
  panel.append(cardBox);
  const ta = h('textarea', { placeholder: 'Say a sentence about yourself with "' + L.x + '". Tap Speak to record. It turns into text.', style: 'min-height:72px' });
  ta.value = st.sentence; ta.oninput = () => { st.sentence = ta.value; };
  const chk = h('div');
  const cb = h('button', { class: 'btn primary', onclick: async () => {
    const s = ta.value.trim(); if (!s) { ta.focus(); return; }
    cb.disabled = true; chk.replaceChildren(h('p', { class: 'thinking', text: 'AI is checking…' }));
    try {
      const r = await aiText(LEARNER + '\n\nThe learner tried to use the chunk "' + L.x + '"' + (card ? ' (meaning: ' + card.meaning + ')' : '') + ' in this sentence (from speech-to-text; ignore punctuation):\n"' + s + '"\nJSON: {"ok": true or false, "better": "a corrected, more natural version that still uses the chunk", "note": "one or two sentences of feedback in simple English"}', { think: false });
      st.check = { ok: !!r.ok, better: String(r.better || ''), note: String(r.note || '') };
      renderToday();
    } catch (e) { cb.disabled = false; chk.replaceChildren(h('p', { class: 'err', text: e.message })); }
  } }, 'Check my sentence');
  if (st.check) chk.append(h('div', { class: 'result' },
    h('div', { class: 'row' }, h('span', { class: 'tag ' + (st.check.ok ? 'good' : 'lamp'), text: st.check.ok ? 'Good use' : 'Can be better' }), h('span', { text: st.check.note })),
    st.check.better ? h('div', { class: 'say' }, h('p', { text: st.check.better }), sayBtn(st.check.better), chunkBtn(st.check.better, '', 'My sentence: ' + L.x)) : null));
  panel.append(h('h3', { class: 'sub-h', text: 'Your turn' }), ta, h('div', { class: 'row' },
    micButton('ph' + n, async blob => {
      try {
        const j = await sttFull(blob, L.x, { kind: 'chunk', meta: { lesson: n, ref: L.x } });
        st.sentence = (st.sentence ? st.sentence + ' ' : '') + j.text;
        if (spoke(j, PH_MIN_WORDS)) markLesson(n, 'ph');
      } catch (e) { alertBox(e.message); }
      renderToday();
    }),
    cb), chk, nextStepButton(n, 2, rec, 'ph', 'Say one sentence with this phrase to finish this step. Typing does not count.'));
}
function buildStep3(panel, n, L, rec, st) {
  const dur = L.p === 2 ? 120 : 60, prompt = promptText(L);
  panel.append(
    h('div', { class: 'row' }, h('p', { class: 'prompt grow', text: prompt }), sayBtn(prompt, 'Listen to the question')),
    h('p', { class: 'intro', text: (L.p === 2 ? 'Think for 1 minute, then talk for 2 minutes. ' : 'Talk for 1 minute. Give reasons and examples. ') + 'Try to use "' + L.x + '".' }));
  const recOn = Rec.isOn('sp' + n);
  const tb = h('b', { id: 'spT', text: recOn ? fmt(SPT.elapsed) : fmt(dur) }), bar = h('i', { id: 'spBar', style: 'width:' + (recOn ? Math.min(100, SPT.elapsed / dur * 100) : 0) + '%' });
  panel.append(h('div', { class: 'timer' },
    h('button', { class: 'big-rec' + (recOn ? ' on' : ''), onclick: () => speakRec(n, dur) }, recOn ? [h('span', { class: 'rec-dot', style: 'background:#fff' }), 'Done'] : [ic('mic'), st.blob ? 'Again' : 'Start']),
    tb, h('div', { class: 'bar' }, bar),
    st.blob && !recOn ? h('button', { class: 'btn', onclick: () => playBlobUrl(st.url) }, ic('play'), 'Play back') : null));
  const ta2 = h('textarea', { placeholder: 'Your speech turns into text here. You can fix any mistakes.' });
  ta2.value = st.talk; ta2.oninput = () => { st.talk = ta2.value; };
  put(panel, st.busy.stt ? h('p', { class: 'thinking', text: 'Writing it down…' }) : null,
    st.metrics ? h('div', { class: 'card' }, h('h3', { class: 'sub-h', text: 'Numbers for this talk (saved in Progress)' }), metricsView(st.metrics)) : null, ta2);
  const rb = h('button', { class: 'btn primary', disabled: !!st.busy.review, onclick: async () => {
    const s = ta2.value.trim(); if (s.split(/\s+/).length < 8) { alertBox('Say a bit more (at least 8 words) before you get feedback.'); return; }
    st.busy.review = true; renderToday();
    try {
      st.review = await aiText(LEARNER + '\n\nSpeaking practice topic: "' + prompt + '"\nTarget chunk for today: "' + L.x + '".\nSpeech-to-text transcript of the learner (ignore punctuation and obvious mis-hearings):\n---\n' + s.slice(0, 6000) + '\n---\nNo band score or rating of any kind.\nJSON: {"comment": "two short sentences of simple English: one thing they did well and the one thing to fix first", "corrected": "their answer with grammar and word choice fixed, same meaning", "natural": "a more fluent, natural version, about the same length", "fixes": [{"original": "the learner\'s exact words", "better": "...", "why": "one short sentence of simple English", "hint": "first fix only"}], "chunks": [{"en": "a useful multi-word chunk for this topic"}], "used_target": true or false}. 1–3 fixes, the one that most hurts understanding first. '
        + 'The first fix also gets "hint": a short English hint that points at the problem WITHOUT giving the answer (e.g. "Check the tense." or "Is there a more common verb?"); the learner will try to fix it themselves before seeing the rest. "comment" must not give that answer away either. Exactly 4 chunks (multi-word expressions, not single words).' + gapPromptPart(st.stuck) + nounPromptPart() + errPromptPart());
      if (st.review) {
        st.review.errKeys = errIngest(st.review.errors, 'Speaking · ' + L.t); st.review.cards = gapIngest(st.review.gaps, 'Stuck', 'Speaking · ' + L.t); st.review.nounCards = nounIngest(st.review.nouns, 'Speaking · ' + L.t); updateBadge();
        if (st.review.natural) { lessonRec(n).natural = String(st.review.natural).slice(0, 1200); save(); } // shown after tomorrow's retell
      }
    } catch (e) { alertBox(e.message); }
    st.busy.review = false; renderToday();
  } }, st.busy.review ? 'AI is checking…' : 'Get feedback');
  const ab = h('button', { class: 'btn', disabled: !st.blob || !!st.busy.audio, onclick: async () => {
    st.busy.audio = true; renderToday();
    try {
      st.audioReview = await aiAudio(st.blob, LEARNER + '\n\nThe audio is the learner talking about this topic: "' + prompt + '". Listen to HOW they speak, not only what they say: fluency, pronunciation (individual sounds, word stress, sentence stress, intonation, chunking), and how natural they sound. Focus on what would make them easier to understand. No band score or rating of any kind.\nJSON: {"summary": "two or three sentences of overall feedback in simple English", "pron_issues": [{"word": "word or phrase as heard", "problem": "...", "tip": "..."}], "fluency_tips": ["..."]}. Write every field in simple English. At most 4 pron_issues and 3 fluency tips.');
    } catch (e) { alertBox(e.message); }
    st.busy.audio = false; renderToday();
  } }, st.busy.audio ? 'AI is listening…' : 'Check sounds and fluency');
  put(panel, h('div', { class: 'row' }, rb, ab), needKeyNote('text'));
  if (st.audioReview) panel.append(renderAudioReview(st.audioReview));
  if (st.review && !repairDone(st.review)) panel.append(repairCard(n, L, st));
  else if (st.review) {
    const anaBtn = h('button', { class: 'btn', disabled: !!st.busy.ana, onclick: async () => {
      const list = splitSentences(st.talk);
      if (!list.length) { alertBox('No full sentences to break down.'); return; }
      st.busy.ana = true; renderToday();
      try { st.ana = await analyzeSentences(list, { mine: true }); }
      catch (e) { alertBox(e.message); }
      st.busy.ana = false; renderToday();
    } }, 'Compare with a native speaker');
    const resBox = h('div', { class: 'result' }, h('h3', { text: 'What you said (tap a word to look it up)' }),
      h('div', { class: 'say' }, h('p', {}, wordify(st.talk, { mine: true, src: 'Speaking · ' + L.t }))),
      h('div', { class: 'row' }, anaBtn, h('span', { class: 'hint', text: 'About ¥0.005. Sentences already checked are free.' })),
      st.busy.ana ? h('p', { class: 'thinking', text: 'AI is checking each sentence…' }) : null);
    panel.append(resBox);
    if (st.ana) for (const x of st.ana) panel.append(analysisView(x, { mine: true, src: 'Speaking · ' + L.t }));
    put(panel, renderReview(st.review, L), gapNotice(st.review.cards));
  }
  panel.append(nextStepButton(n, 3, rec, 'sp', 'Say at least ' + SP_MIN_WORDS + ' words to finish this step. Feedback is optional.'));
}
const PH_MIN_WORDS = 4, SP_MIN_WORDS = 15; // spoken words that count as having done step 2 / step 3
const spoke = (j, min) => !j.metrics?.garbled && wordsOf(j.text).length >= min; // a Whisper loop on noise is not speaking
const SPT = { elapsed: 0, iv: null };
async function speakRec(n, dur) {
  const owner = 'sp' + n, st = lp(n);
  if (Rec.isOn(owner)) { Rec.stop(); return; }
  try { await Rec.start(owner); } catch (e) { alertBox(e.message); return; }
  SPT.elapsed = 0; clearInterval(SPT.iv);
  SPT.iv = setInterval(() => { SPT.elapsed++; const t = $('#spT'), b = $('#spBar'); if (t) t.textContent = fmt(SPT.elapsed); if (b) b.style.width = Math.min(100, SPT.elapsed / dur * 100) + '%'; if (SPT.elapsed >= dur + 60) Rec.stop(); }, 1000);
  renderToday();
  const blob = await Rec.done; clearInterval(SPT.iv);
  if (blob.size < 800) { renderToday(); return; }
  if (st.url) URL.revokeObjectURL(st.url);
  st.blob = blob; st.url = URL.createObjectURL(blob); st.review = null; st.audioReview = null; st.metrics = null; st.ana = null; st.busy.stt = true; renderToday();
  try {
    const L = LESSONS[n - 1], j = await sttFull(blob, '', { kind: 'talk', meta: { lesson: n, topic: L.t, prompt: promptText(L) } });
    st.talk = j.text; st.metrics = j.metrics; st.stuck = j.stuck || [];
    if (spoke(j, SP_MIN_WORDS)) markLesson(n, 'sp');
  } catch (e) { alertBox(e.message); }
  st.busy.stt = false; renderToday();
}
function renderCard(box, c, L) {
  box.append(h('div', { class: 'row' }, h('p', { class: 'grow', text: c.meaning }), c.register ? h('span', { class: 'tag', text: ({ informal: 'Informal', neutral: 'Neutral', slang: 'Slang', formal: 'Formal' })[c.register] || c.register }) : null));
  if (c.note) box.append(h('p', { class: 'hint', text: c.note }));
  const list = h('div');
  for (const e of c.examples || []) list.append(h('div', { class: 'ex' }, sayBtn(e.en), h('span', { class: 'en' }, wordify(e.en, { src: 'Example · ' + L.x })), chunkBtn(e.en, '', 'Example · ' + L.x)));
  box.append(list);
}
/* Self-repair before the feedback: a hint for the most important fix, and the learner says that part again.
   The rest of the review stays hidden until they fix it, or give up, see the answer and say it once. */
const REPAIR_TRIES = 2;
const repairDone = r => !r.fixes?.[0]?.original || ['fixed', 'said'].includes(r.repair?.state);
const wordsOf = s => String(s || '').toLowerCase().replace(/[^a-z' ]/g, ' ').split(/\s+/).filter(Boolean);
function saysAll(target, said, need) { const got = new Set(wordsOf(said)), want = wordsOf(target); return want.length > 0 && want.filter(w => got.has(w)).length / want.length >= need; }
async function repairJudge(f, said) {
  if (saysAll(f.better, said, 1)) return { ok: true, note: '' };
  const r = await aiText(LEARNER + '\n\nIn their answer the learner said: "' + f.original + '". A better version: "' + f.better + '" (' + (f.why || '') + ').\nThey got a hint and tried again. Speech-to-text of the new attempt (ignore punctuation):\n"' + said + '"\n'
    + 'Did they fix that problem? Any correct, natural fix counts; it need not match the better version. Ignore problems elsewhere.\nJSON: {"ok": true or false, "note": "one short sentence of simple English. If it is not fixed, give only another small hint, never the answer"}', { think: false });
  return { ok: !!r?.ok, note: String(r?.note || '') };
}
function repairEnd(R, f, L, state) {
  R.state = state;
  (S.repairs ||= []).push({ t: Date.now(), src: 'Speaking · ' + L.t, original: String(f.original), better: String(f.better || ''), said: R.heard, fixed: state === 'fixed', tries: R.tries });
  if (S.repairs.length > 500) S.repairs.splice(0, S.repairs.length - 500);
  save();
}
function repairCard(n, L, st) {
  const f = st.review.fixes[0], R = st.review.repair || (st.review.repair = { state: 'open', tries: 0, heard: '', note: '', busy: false });
  const open = R.state === 'open';
  const mb = micButton('rp' + n, async blob => {
    R.busy = true; R.note = ''; renderToday();
    try {
      const j = await sttFull(blob, '', { kind: 'review', meta: { ref: f.better, mode: 'repair', lesson: n } });
      R.heard = j.text;
      if (!spoke(j, 1)) R.note = 'I did not catch that. Say it again.';
      else if (R.state === 'open') {
        const v = await repairJudge(f, j.text); R.tries++;
        if (v.ok) repairEnd(R, f, L, 'fixed');
        else { R.note = v.note || 'Not fixed yet. Look at the hint again.'; if (R.tries >= REPAIR_TRIES) { R.state = 'revealed'; R.heard = ''; } }
      } else if (saysAll(f.better, j.text, 0.8)) repairEnd(R, f, L, 'said');
      else R.note = 'I did not hear all of it. Say the correct version again.';
    } catch (e) { R.note = e.message; }
    R.busy = false; renderToday();
  }, ['Speak', 'Done']);
  mb.disabled = R.busy;
  const box = h('div', { class: 'result' }, h('h3', { text: 'Fix one thing yourself first' }),
    h('div', { class: 'fix' }, h('span', { class: 'hint', text: 'You said' }), h('s', { text: esc(f.original) })));
  if (open) put(box, h('p', {}, h('span', { class: 'tag lamp', text: 'Hint' }), ' ', esc(f.hint || 'Something here is wrong or sounds unnatural.')),
    h('p', { class: 'hint', text: 'Think about how to fix it, then say that part again.' }));
  else put(box, h('p', { class: 'hint', text: 'Here is the correct way. Say it once to see the feedback.' }),
    h('div', { class: 'say' }, h('p', { text: esc(f.better) }), sayBtn(esc(f.better))), f.why ? h('p', { class: 'hint', text: esc(f.why) }) : null);
  put(box, h('div', { class: 'row' }, mb, open && R.tries > 0 && !R.busy ? h('button', { class: 'btn ghost', onclick: () => { R.state = 'revealed'; R.note = ''; R.heard = ''; renderToday(); } }, 'Show the answer') : null),
    R.busy ? h('p', { class: 'thinking', text: 'Checking…' }) : null,
    R.heard && !R.busy ? h('p', { class: 'hint', text: 'Heard: ' + R.heard }) : null,
    R.note && !R.busy ? h('p', { class: 'err', text: R.note }) : null);
  return box;
}
function renderReview(r, L) {
  const box = h('div', { class: 'result' }, h('h3', { text: 'Feedback' }));
  if (r.repair) box.append(h('p', {}, h('span', { class: 'tag ' + (r.repair.state === 'fixed' ? 'good' : ''), text: r.repair.state === 'fixed' ? 'You fixed this yourself' : 'You saw the answer and said it' }), ' ', esc(r.fixes[0].better)));
  if (r.used_target) box.append(h('div', { class: 'row' }, h('span', { class: 'tag good', text: 'You used "' + L.x + '"' })));
  if (r.comment) box.append(h('p', { text: esc(r.comment) }));
  if (r.corrected) box.append(h('div', {}, h('h3', { text: 'Corrected version' }), h('div', { class: 'say' }, h('p', {}, wordify(esc(r.corrected), { src: 'Feedback · ' + L.t })), sayBtn(esc(r.corrected)))));
  if (r.natural) box.append(h('div', {}, h('h3', { text: 'A more natural way. Shadow it.' }), h('div', { class: 'say' }, h('p', {}, wordify(esc(r.natural), { src: 'Feedback · ' + L.t })), sayBtn(esc(r.natural)))));
  if (Array.isArray(r.fixes) && r.fixes.length) { const f = h('div', { class: 'card' }, h('h3', { text: 'What to fix' })); for (const x of r.fixes.slice(0, 3)) f.append(h('div', { class: 'fix' }, h('div', {}, h('s', { text: esc(x.original) }), ' → ', h('b', { text: esc(x.better) })), h('span', { class: 'hint', text: esc(x.why) }))); box.append(f); }
  if (Array.isArray(r.chunks) && r.chunks.length) { const p = h('div', {}, h('h3', { text: 'Useful phrases for this topic' })); for (const x of r.chunks.slice(0, 4)) p.append(h('div', { class: 'ex' }, sayBtn(esc(x.en)), h('span', { class: 'en', text: esc(x.en) }), chunkBtn(esc(x.en), '', 'Topic · ' + L.t))); box.append(p); }
  put(box, nounNotice(r.nounCards));
  const errN = errNotice(r.errKeys); if (errN) box.append(errN);
  return box;
}
function renderAudioReview(r) {
  const box = h('div', { class: 'result' }, h('h3', { text: 'AI listened' }));
  if (r.summary) box.append(h('p', { text: esc(r.summary) }));
  for (const x of (r.pron_issues || []).slice(0, 4)) box.append(h('div', { class: 'fix' }, h('b', { text: esc(x.word) }), h('span', { class: 'hint', text: esc(x.problem) + (x.tip ? ' → ' + x.tip : '') })));
  for (const t of (r.fluency_tips || []).slice(0, 3)) box.append(h('p', { class: 'small', text: '· ' + t }));
  return box;
}
function goLesson(n) { n = Math.max(1, Math.min(N, n)); stopEverything(); S.prefs.cur = n; if (!CHAT.started) CHAT.lesson = n; save(); renderHeader(); renderToday(); window.scrollTo({ top: 0 }); }

/* ================= MY MATERIALS ================= */
const MY = { items: null, folders: [], dir: '', open: null, busy: false, err: '', tok: 0, timer: 0, folder: null, sort: 'date', paste: null };
let MY_POLL = 0;
async function loadMine() {
  try {
    const j = await api('/api/materials');
    MY.items = j.items || []; MY.folders = j.folders || []; MY.dir = j.dir || ''; MY.err = '';
  } catch (e) {
    MY.err = e.message; MY.items = MY.items || [];
  }
}
function mineStatus(it) {
  if (it.kind === 'text') return h('span', { class: 'tag', text: 'text' });
  if (it.status === 'done') return null;
  if (it.status === 'running') return h('span', { class: 'tag lamp', text: 'Making subtitles' });
  if (it.status === 'queued' || it.status === 'missing') return h('span', { class: 'tag', text: 'Waiting for subtitles' });
  if (String(it.status).startsWith('error')) return h('span', { class: 'err', text: 'Subtitles failed: ' + it.status.replace(/^error:\s*/, '') });
  return h('span', { class: 'tag', text: String(it.status) });
}
/* How many sentences of a file have been shadowed at least once. */
const mineDone = it => Object.keys(shStore()[it.f] || {}).length;
function mineSorted(list) {
  const by = {
    name: (a, b) => a.t.localeCompare(b.t, 'en', { numeric: true, sensitivity: 'base' }),
    date: (a, b) => b.added - a.added,
    progress: (a, b) => mineDone(b) - mineDone(a) || b.added - a.added,
  }[MY.sort];
  return list.slice().sort(by);
}
/* A text file: split into sentences, read aloud, shadow each, or take it to Dictation. */
const MT = new Map(); // path -> { sents, i, res: Map, busy }
function textSents(text) {
  return String(text).replace(/\s+/g, ' ').match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g)?.map(s => s.trim()).filter(s => /[A-Za-z]/.test(s) && s.split(' ').length >= 2) || [];
}
async function mineTextTake(path, k, blob) {
  const st = MT.get(path), ref = st.sents[k];
  st.busy = k; renderMine();
  try {
    const j = await sttFull(blob, ref, { kind: 'shadow', meta: { src: 'My Materials: ' + path.split('/').pop(), ref } });
    const a = align(ref, j.text, j.words);
    st.res.set(k, { heard: j.text, words: j.words, score: a.score });
    if (j.text) { shRecord(path, k, a.score); shadowMisses(ref, a, 'My Materials', null); markDay('sh'); }
  } catch (e) { st.res.set(k, { error: e.message }); }
  st.busy = null; renderMine();
}
function mineTextView(it, st) {
  return [
    h('p', { class: 'intro', text: 'Listen to each sentence, then say it the same way. Tap any word to look it up. Sentences with unclear words go to the Fix-it List.' }),
    h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: () => { setTab('dictation'); dtStart('text', st.sents.filter(s => s.split(' ').length <= 30)); } }, 'Dictation from this text'),
      h('span', { class: 'grow' }), h('span', { class: 'mono', text: 'Shadowed ' + mineDone(it) + ' / ' + st.sents.length })),
    h('ol', { class: 'mt-list' }, st.sents.map((s, k) => {
      const r = st.res.get(k);
      return h('li', { class: 'mt-sent' },
        h('p', {}, wordify(s)),
        h('div', { class: 'row' }, ...playBtns(s), recButton('mt-' + k, renderMine, blob => mineTextTake(it.f, k, blob), ['Shadow', 'Stop'])),
        st.busy === k ? h('p', { class: 'thinking', text: 'Listening…' }) : r?.error ? h('p', { class: 'err', text: r.error }) : r ? diffView(s, r.heard, r.words) : null);
    })),
  ];
}
function minePaste() {
  const p = MY.paste;
  const title = h('input', { type: 'text', placeholder: 'Title (optional)', value: p.title, oninput: e => { p.title = e.target.value; } });
  const body = h('textarea', { rows: 8, placeholder: 'Paste English text here: an article, a script, your textbook…', oninput: e => { p.text = e.target.value; } }, p.text);
  return h('div', { class: 'card' }, h('h3', { text: 'Paste a text' }), title, body,
    h('p', { class: 'hint', text: 'It is saved as a .txt file in ' + (MY.folder ? 'the folder “' + MY.folder + '”' : 'My Materials') + ', split into sentences and read aloud for shadowing and dictation.' }),
    h('div', { class: 'row' },
      h('button', { class: 'btn primary', onclick: async () => {
        try { const j = await post('/api/materials/text', { text: p.text, title: p.title, folder: MY.folder || '' }); MY.items = j.items; MY.folders = j.folders; MY.paste = null; MY.open = j.added[0]; renderMine(); }
        catch (e) { alertBox(e.message); }
      } }, 'Save and practise'),
      h('button', { class: 'btn ghost', onclick: () => { MY.paste = null; renderMine(); } }, 'Cancel')));
}
async function renderMine() {
  const root = $('#view-mine'); if (root.hidden) return;
  const tok = ++MY.tok;
  if (MY.items === null) {
    root.replaceChildren(h('p', { class: 'thinking', text: 'Loading…' }));
    await loadMine();
    if (tok === MY.tok) renderMine();
    return;
  }
  const it = MY.open ? MY.items.find(x => x.f === MY.open) : null;
  const frag = [];
  if (it) {
    const path = it.f;
    frag.push(h('div', { class: 'row' }, h('button', { class: 'btn ghost', onclick: () => { stopEverything(); MY.open = null; renderMine(); } }, ic('left'), 'All materials')));
    frag.push(h('h2', { class: 'page-title', text: it.t }));
    if (it.kind === 'text') {
      let st = MT.get(path);
      if (!st) {
        try { const j = await api('/api/materials/text?path=' + encodeURIComponent(path)); st = { sents: textSents(j.text), res: new Map(), busy: null }; MT.set(path, st); }
        catch (e) { frag.push(h('p', { class: 'err', text: e.message })); }
        if (tok !== MY.tok || root.hidden) return;
      }
      if (st) frag.push(...mineTextView(it, st));
      root.replaceChildren(...frag); return;
    }
    let tr = TR.get(path)?.sentences ? TR.get(path) : await transcript(path).catch(e => ({ status: 'error', error: e.message }));
    if (tok !== MY.tok || root.hidden) return;
    if (tr.sentences) {
      let sh = SHADOWS.get(path);
      if (!sh) { sh = new Shadow(path, tr.sentences, { label: 'My Materials: ' + it.t }); SHADOWS.set(path, sh); }
      frag.push(h('p', { class: 'intro', text: 'Pick a sentence, listen, then shadow it. Each take is checked on this computer and the unclear words are marked. Sentences with unclear words go to the Fix-it List.' }));
      frag.push(sh.view());
      frag.push(h('div', { class: 'script-bar' },
        h('span', {}, 'Speed'), seg([0.75, 0.85, 1], S.prefs.rate, v => { S.prefs.rate = v; save(); }),
        h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: S.prefs.focus !== false, onchange: e => { S.prefs.focus = e.target.checked; save(); sh.rerender(); } }), 'One thing to practise per sentence'),
        h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: S.prefs.blind, onchange: e => { S.prefs.blind = e.target.checked; save(); sh.rerender(); } }), 'Hide the text until you have shadowed'),
        h('span', { class: 'grow' }), h('span', { class: 'mono', text: 'Shadowed ' + sh.recs.size + ' / ' + sh.sents.length })));
      const key = needKeyNote('omni'); if (key) frag.push(key);
    } else {
      frag.push(h('p', { class: 'thinking', id: 'myHint', text: String(tr.status).startsWith('error') ? 'Subtitles failed: ' + (tr.error || tr.status) : 'Making sentence-by-sentence subtitles on this computer. Long audio takes a few minutes. Listen to the whole thing meanwhile.' }));
      frag.push(nativeAudio(path));
      if (!String(tr.status).startsWith('error')) myPoll(path);
    }
  } else {
    frag.push(h('h2', { class: 'page-title', text: 'My Materials' }));
    frag.push(h('p', { class: 'intro', text: 'Bring your own English: podcasts, textbook audio, videos, or any text. Audio gets sentence-by-sentence subtitles made on this computer; text is read aloud. Then shadow it sentence by sentence, or turn it into a dictation. Files stay on your computer.' }));
    const file = h('input', { type: 'file', multiple: true, accept: '.mp3,.m4a,.aac,.wav,.flac,.ogg,.opus,.webm,.mp4,.mov,.txt,audio/*,text/plain', style: 'display:none' });
    file.onchange = async () => {
      const files = [...file.files]; if (!files.length) return;
      const fd = new FormData();
      for (const f of files) fd.append('files', f, f.name);
      fd.append('folder', MY.folder || '');
      MY.busy = true; renderMine();
      try {
        const j = await api('/api/materials', { method: 'POST', body: fd });
        MY.items = j.items || []; MY.folders = j.folders || []; MY.dir = j.dir || MY.dir; MY.err = '';
      } catch (e) { alertBox(e.message); }
      MY.busy = false; file.value = '';
      renderMine();
    };
    frag.push(h('div', { class: 'row wrap' },
      h('button', { class: 'btn primary', disabled: MY.busy, onclick: () => file.click() }, 'Add audio or .txt…'),
      h('button', { class: 'btn', onclick: () => { MY.paste = { title: '', text: '' }; renderMine(); } }, 'Paste text…'),
      MY.busy ? h('span', { class: 'thinking', text: 'Adding…' }) : null,
      h('span', { class: 'grow' }),
      h('button', { class: 'btn ghost', onclick: async () => { try { await post('/api/materials/reveal', {}); } catch (e) { alertBox(e.message); } } }, 'Open folder in Finder'),
      h('button', { class: 'btn ghost', onclick: async () => { await loadMine(); renderMine(); } }, 'Refresh'),
      file));
    if (MY.paste) frag.push(minePaste());
    frag.push(h('p', { class: 'hint', text: 'You can also drop files or folders straight into this folder and press Refresh. Move files between folders in Finder.' }));
    if (MY.err) frag.push(h('p', { class: 'err', text: MY.err }));
    const folders = ['', ...MY.folders];
    if (MY.folder != null && !folders.includes(MY.folder)) MY.folder = null;
    const count = f => MY.items.filter(x => f == null || x.folder === f).length;
    frag.push(h('div', { class: 'row wrap mine-bar' },
      h('div', { class: 'chips' },
        h('button', { class: 'chip' + (MY.folder == null ? ' on' : ''), onclick: () => { MY.folder = null; renderMine(); } }, 'All · ' + count(null)),
        folders.map(f => h('button', { class: 'chip' + (MY.folder === f ? ' on' : ''), onclick: () => { MY.folder = f; renderMine(); } }, (f || 'Not in a folder') + ' · ' + count(f))),
        MY.newFolder != null ? h('form', { class: 'row', onsubmit: async e => {
          e.preventDefault();
          const name = MY.newFolder.trim(); if (!name) return;
          const full = (MY.folder ? MY.folder + '/' : '') + name;
          try { const j = await post('/api/materials/folder', { name: full }); MY.items = j.items; MY.folders = j.folders; MY.newFolder = null; MY.folder = MY.folders.find(f => f.toLowerCase() === full.toLowerCase()) ?? full; renderMine(); } catch (er) { alertBox(er.message); }
        } }, h('input', { type: 'text', placeholder: 'Folder name' + (MY.folder ? ' (inside “' + MY.folder + '”)' : ''), value: MY.newFolder, oninput: e => { MY.newFolder = e.target.value; } }),
          h('button', { class: 'btn', type: 'submit' }, 'Create'), h('button', { class: 'btn ghost', type: 'button', onclick: () => { MY.newFolder = null; renderMine(); } }, 'Cancel'))
          : h('button', { class: 'chip ghost', onclick: () => { MY.newFolder = ''; renderMine(); } }, '+ New folder')),
      h('span', { class: 'grow' }),
      h('label', { class: 'small' }, 'Sort by ', seg(['date', 'name', 'progress'], MY.sort, v => { MY.sort = v; renderMine(); }, v => ({ date: 'Date added', name: 'Name', progress: 'Progress' })[v]))));
    const shown = mineSorted(MY.items.filter(x => MY.folder == null || x.folder === MY.folder));
    if (!shown.length) frag.push(h('p', { class: 'hint', text: MY.items.length ? 'Nothing in this folder yet.' : 'No materials yet.' }));
    else frag.push(h('div', { class: 'section' }, shown.map(it => h('div', { class: 'card mine-row row' },
      h('div', { class: 'grow' }, h('b', { text: it.t }),
        h('div', { class: 'hint', text: [MY.folder == null && it.folder ? it.folder : '', it.kind === 'text' ? '' : (it.size / 1048576).toFixed(1) + ' MB', ymd(new Date(it.added * 1000)), mineDone(it) ? mineDone(it) + ' sentences shadowed' : ''].filter(Boolean).join(' · ') })),
      mineStatus(it),
      h('button', { class: 'btn', onclick: () => { MY.open = it.f; renderMine(); window.scrollTo({ top: 0 }); } }, 'Practise')))));
    if (MY.items.some(x => x.kind !== 'text' && x.status !== 'done' && !String(x.status).startsWith('error'))) {
      clearTimeout(MY.timer);
      MY.timer = setTimeout(async () => {
        if (TAB === 'mine' && !MY.open) { await loadMine(); renderMine(); }
      }, 5000);
    }
  }
  if (tok !== MY.tok || root.hidden) return;
  root.replaceChildren(...frag);
}
function myPoll(path) {
  clearTimeout(MY_POLL);
  MY_POLL = setTimeout(async () => {
    const j = await api('/api/transcript?path=' + encodeURIComponent(path)).catch(() => null);
    if (j?.sentences) { TR.set(path, j); if (TAB === 'mine' && MY.open === path) renderMine(); return; }
    if (TAB !== 'mine' || MY.open !== path) return;
    const el = document.getElementById('myHint');
    if (el && j) el.textContent = 'Making sentence-by-sentence subtitles on this computer (' + (j.queue || 0) + ' files ahead). Listen to the whole thing meanwhile.';
    myPoll(path);
  }, 4000);
}

/* ================= WORD CARD (word card) ================= */
/* Sentence with the first whole-word match of `w` wrapped in <mark>. */
function markWord(text, w) {
  const box = h('span', { class: 'wordified' }), s = String(text ?? ''), word = String(w ?? '');
  const m = word ? new RegExp('(^|[^A-Za-z])(' + word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')(?![A-Za-z])', 'i').exec(s) : null;
  if (!m) { box.textContent = s; return box; }
  const at = m.index + m[1].length;
  if (at) box.append(s.slice(0, at));
  box.append(h('mark', { text: m[2] }));
  if (at + m[2].length < s.length) box.append(s.slice(at + m[2].length));
  return box;
}
/* ================= SENTENCE ANALYSIS (sentence analysis) ================= */
/* role → colour class for the skeleton blocks; unknown roles fall back to grey. */
const ROLE_CLASS = { Subject: 'r-subj', Verb: 'r-verb', Object: 'r-obj', Complement: 'r-obj', Adverbial: 'r-adv', Modifier: 'r-adv', Clause: 'r-clause', Conjunction: 'r-other', Other: 'r-other' };
/* Roles saved in the old Chinese form are shown with the English name (compatibility read; the Chinese is never displayed). */
const ROLE_EN = { '主语': 'Subject', '谓语': 'Verb', '宾语': 'Object', '表语': 'Complement', '宾补': 'Complement', '状语': 'Adverbial', '定语': 'Modifier', '从句': 'Clause', '连词': 'Conjunction', '插入语': 'Other', '其他': 'Other' };
const roleName = r => ROLE_EN[r] || r || 'Other';
/* Template frame with every ___ rendered as an underlined slot. */
function tplFrame(text) {
  const box = h('span', { class: 'tpl-frame-text' });
  for (const part of String(text ?? '').split(/(_{2,})/)) {
    if (!part) continue;
    if (/^_{2,}$/.test(part)) box.append(h('span', { class: 'blank', 'aria-label': 'blank' }));
    else box.append(part);
  }
  return box;
}
function analysisView(a, { mine = false, src = '' } = {}) {
  a = a || {};
  const box = h('div', { class: 'ana' });
  if (mine) {
    box.append(h('div', { class: 'ana-field' },
      h('div', { class: 'ana-label', text: 'What you said' }),
      h('div', { class: 'say' }, h('p', {}, wordify(a.s || '', { mine: true, src })))));
    const native = a.native || '';
    box.append(h('div', { class: 'ana-field' },
      h('div', { class: 'ana-label', text: 'A native speaker might say' }),
      native
        ? h('div', { class: 'say' }, h('p', {}, wordify(native, { src })), sayBtn(native))
        : h('div', { class: 'row' }, h('span', { class: 'tag good', text: 'Sounds natural' }))));
    if (a.why) box.append(h('p', { class: 'hint', text: a.why }));
  }
  if (Array.isArray(a.skeleton) && a.skeleton.length) {
    box.append(h('div', { class: 'skel' }, a.skeleton.map(p => h('div', { class: 'skel-part ' + (ROLE_CLASS[roleName(p.role)] || 'r-other') },
      h('b', { text: p.text }),
      h('small', { text: roleName(p.role) })))));
  }
  const meta = [a.tense, a.pattern].filter(Boolean).join(' · ');
  if (meta) box.append(h('p', { class: 'hint', text: meta }));
  const t = a.template;
  if (t && t.en) {
    const add = h('button', { class: 'btn' });
    const paint = () => {
      const on = !!findTemplateCard(t.en);
      add.textContent = on ? 'In review · tap to remove' : 'Add pattern to review';
      add.classList.toggle('primary', !on);
      add.classList.toggle('done', on);
    };
    add.onclick = () => { toggleTemplateCard(t, src); paint(); };
    paint();
    const ex = t.example || {};
    box.append(h('div', { class: 'tpl' },
      h('h3', { class: 'tpl-title', text: 'Pattern you can reuse' }),
      h('p', { class: 'tpl-en' }, tplFrame(t.en)),
      ex.en ? h('div', { class: 'tpl-ex' },
        h('div', { class: 'ana-label', text: 'Example' }),
        h('div', { class: 'say' }, h('p', {}, wordify(ex.en, { src })), sayBtn(ex.en)),
        ) : null,
      h('div', { class: 'row tpl-foot' }, add, h('span', { class: 'hint', text: 'In review, you use this pattern to say a sentence.' }))));
  }
  if (Array.isArray(a.chunks) && a.chunks.length) {
    const list = h('div', { class: 'ana-chunks' });
    for (const c of a.chunks) list.append(h('div', { class: 'ana-chunk' },
      h('span', { class: 'en', text: c.en }),
      sayBtn(c.en), chunkBtn(c.en, '', src)));
    box.append(h('div', { class: 'ana-chunk-box' }, h('h3', { class: 'tpl-title', text: 'Useful phrases in this sentence' }), list));
  }
  put(box, nounView(a.nouns, src));
  return box;
}

/* ================= CHUNKS (Phrases) ================= */
const RV = { on: false, id: null, shown: false, heard: null, words: null, auto: null, peek: false, verdict: null, busy: false, done: 0 };
const GRADES = [['Forgot', 0], ['Unsure', 1], ['Remembered', 2], ['Instantly', 3]];
/* The cue on a review card is always English: a stored `cue`, else an English meaning. Cards that only have an old
   Chinese meaning get a one-line English situation from the AI once, stored as `cue`. */
const CJK = /[\u4e00-\u9fff]/;
const enOnly = s => { s = String(s || '').trim(); return s && !CJK.test(s) ? s : ''; };
/* Sources saved before the English-only switch carry Chinese words ("Rebirth 纠错", "卡壳 · …"): show them in English. */
const SRC_EN = { '纠错': 'Fix', '改错': 'Fix', '卡壳': 'Stuck', '求助': 'Help', '任务': 'Goal', '复述': 'Retell', '课程': 'Lesson', '跟读': 'Shadowing', '我的素材': 'My Materials', '开口说': 'Speaking', '自言自语': 'Talk to Yourself', '对话': 'AI Chat', '精析': 'Sentence notes', '点评': 'Feedback', '句型': 'Pattern', '语块': 'Phrase' };
const srcEn = s => String(s || '').replace(/[\u3400-\u9fff]+/g, m => SRC_EN[m] || '').replace(/[：（）【】「」，。]/g, ' ').replace(/\s*·\s*(·\s*)+/g, ' · ').replace(/\s+/g, ' ').replace(/^[\s·]+|[\s·]+$/g, '');
const cueOf = v => enOnly(v.cue) || enOnly(v.nf?.cue) || enOnly(v.zh);
const CUE_TRIED = new Set();
function cueFor(id, v) {
  const c = cueOf(v); if (c) return c;
  if (!CUE_TRIED.has(id)) {
    CUE_TRIED.add(id);
    aiText(LEARNER + '\n\nWrite a one-line situation cue in simple English that makes a learner want to say this phrase, for example "At a café. Ask for a coffee." Do not include the phrase itself.\nPhrase: "' + v.en + '"\nJSON: {"cue": "..."}', { think: false, cache: true })
      .then(j => { const t = String(j?.cue || '').trim(); if (t && S.srs[id]) { S.srs[id].cue = t; save(); } else CUE_FAIL.add(id); })
      .catch(() => CUE_FAIL.add(id))
      .finally(() => { if (TAB === 'chunks' && RV.on && RV.id === id) renderChunks(); });
  }
  return CUE_FAIL.has(id) ? 'Say this phrase from memory.' : '…';
}
const CUE_FAIL = new Set();
/* Whisper's verdict on a spoken review answer → grade 0–3 plus the reason shown to the learner.
   Accuracy is the word match against the answer; recall speed is when speech starts in the clip (onset, measured
   from the audio by the server; recording begins on the click, so that is thinking time). */
function autoGrade(ref, heard, words, onset) {
  const a = align(ref, heard || '', words), first = onset ?? null;
  const g = a.score < 50 ? 0 : a.score < 80 ? 1 : a.score >= 90 && first != null && first <= 2.5 ? 3 : 2;
  return { g, why: 'Match ' + a.score + '%' + (first != null ? ', started after ' + first.toFixed(1) + ' s' : '') };
}
/* The learner's own sentence, with the chunk words they used marked. Plain text when they cannot be located. */
function markChunkHeard(text, chunk) {
  const s = String(text ?? ''), box = h('span', { class: 'review-heard-text' });
  const want = tokens(chunk).filter(w => !CHUNK_SLOTS.has(w));
  if (!s || !want.length || !chunkUsed(chunk, s)) { box.textContent = s; return box; }
  const words = [...s.matchAll(/[A-Za-z][A-Za-z’']*/g)].map(m => ({ raw: m[0], t: nt(m[0]), at: m.index }));
  const hit = new Set();
  let j = 0;
  for (const w of want) {
    const stem = w.replace(/(ing|ed|es|s|e)$/, '');
    while (j < words.length && !(near(words[j].t, w) || IRREG[words[j].t] === w || (stem.length >= 3 && words[j].t.startsWith(stem)))) j++;
    if (j >= words.length) { box.textContent = s; return box; }
    hit.add(j++);
  }
  let last = 0;
  words.forEach((x, k) => {
    if (x.at > last) box.append(s.slice(last, x.at));
    put(box, hit.has(k) ? h('mark', { class: 'chunk-hit', text: x.raw }) : x.raw);
    last = x.at + x.raw.length;
  });
  if (last < s.length) box.append(s.slice(last));
  return box;
}
function renderChunks() {
  const root = $('#view-chunks'); if (root.hidden) return;
  updateBadge();
  const due = dueList();
  const frag = [h('h2', { class: 'page-title', text: 'Phrases' })];
  if (RV.on) {
    if (!RV.id || !S.srs[RV.id] || S.srs[RV.id].due > Date.now()) { RV.id = due[0]?.[0] || null; RV.shown = false; RV.heard = null; RV.words = null; RV.auto = null; RV.peek = false; RV.verdict = null; }
    if (!RV.id) { RV.on = false; frag.push(h('div', { class: 'next-cta' }, h('span', { text: 'Review done for today: ' + RV.done + (RV.done === 1 ? ' phrase.' : ' phrases.') }), h('button', { class: 'btn', onclick: () => { RV.done = 0; renderChunks(); } }, 'OK'))); }
    else {
      const v = S.srs[RV.id], isWord = !!v.cloze;
      const newSay = isSentenceCard(v) && !!cueOf(v);
      const cue = cueFor(RV.id, v);
      const card = h('div', { class: 'review' },
        h('div', { class: 'src', text: due.length + ' left · ' + srcEn(v.src) }),
        newSay
          ? h('div', { class: 'q new-say-q' }, v.nf ? h('div', { class: 'row', style: 'justify-content:center' }, nounTag(v.nf.line)) : null, cue)
          : isWord
            ? h('div', { class: 'q' }, h('div', { class: 'cloze', text: clozeOf(v.en, v.cloze) }), cueOf(v) ? h('div', { class: 'small muted' }, cueOf(v)) : null)
            : v.tpl
              ? h('div', { class: 'q' },
                h('div', { text: cue }),
                h('div', { class: 'tpl-frame' }, 'Use this pattern: ', tplFrame(v.tpl)))
              : h('div', { class: 'q', text: cue }));
      if (newSay && RV.peek && !RV.shown) card.append(h('p', { class: 'hint new-say-peek', text: 'Phrase: ' + v.en }));
      if (!RV.shown) {
        const row = h('div', { class: 'row' },
          newSay
            ? micButton('rev', async blob => {
              RV.busy = true; renderChunks();
              let j;
              try { j = await sttFull(blob, '', { kind: 'review', meta: { ref: v.en, mode: 'sentence' } }); }
              catch (e) { alertBox(e.message); RV.busy = false; renderChunks(); return; }
              const heard = String(j?.text || '');
              if (!heard.trim()) { alertBox('I did not hear you. Say it again.'); RV.busy = false; renderChunks(); return; }
              const used = chunkUsed(v.en, heard);
              let verdict = { ok: false, note: '', better: '' };
              if (used) {
                try { verdict = await chunkJudge(v, heard); }
                catch (e) { alertBox(e.message); verdict = { ok: used, note: '', better: '' }; }
              }
              RV.auto = chunkGrade(used, verdict, j.onset, RV.peek);
              RV.verdict = verdict;
              RV.heard = heard;
              RV.words = j.words;
              RV.busy = false;
              RV.shown = true;
              renderChunks();
              playChunkOriginal(v);
            }, ['Say it', 'Done'])
            : micButton('rev', async blob => {
              RV.busy = true; renderChunks();
              try { const j = await sttFull(blob, v.en, { kind: 'review', meta: { ref: v.en } }); RV.heard = j.text; RV.words = j.words; RV.auto = autoGrade(v.en, j.text, j.words, j.onset); }
              catch (e) { alertBox(e.message); }
              RV.busy = false; RV.shown = true; renderChunks(); playChunkOriginal(v);
            }, ['Say it', 'Done']),
          newSay && !RV.peek ? h('button', { class: 'btn', onclick: () => { RV.peek = true; renderChunks(); } }, 'Show the phrase') : null,
          h('button', { class: 'btn', onclick: () => { RV.shown = true; renderChunks(); playChunkOriginal(v); } }, 'Show the answer'));
        put(card, h('p', { class: 'hint', text: newSay && v.nf ? 'The cue uses a verb. Say it with a noun phrase instead (you can change the details to your own life), then check the answer.' : newSay ? 'Use this phrase to say something about your own study or life, then check the answer.' : isWord ? 'Read the sentence with the gap and say the whole sentence, then check the answer.' : v.tpl ? 'Read the cue and say the whole sentence with this pattern, then check the answer.' : 'Say the phrase out loud, then check the answer. Saying it helps you remember more than thinking it.' }), row);
        if (RV.busy) card.append(h('p', { class: 'thinking', text: 'Checking…' }));
      } else {
        if (newSay) {
          if (RV.heard != null) put(card, h('div', { class: 'review-heard' },
            h('div', { class: 'review-heard-label', text: 'You said:' }),
            h('p', { class: 'review-heard-line' }, markChunkHeard(RV.heard, v.en))));
          if (RV.verdict) put(card, h('div', { class: 'review-verdict' },
            h('span', { class: 'tag ' + (RV.verdict.ok ? 'good' : 'lamp'), text: RV.verdict.ok ? 'Good use' : 'Can be better' }),
            RV.verdict.note ? h('span', { class: 'hint', text: RV.verdict.note }) : null));
          if (RV.verdict?.better) put(card, h('div', { class: 'review-better' },
            h('div', { class: 'review-better-label', text: 'Better:' }),
            h('p', { class: 'review-better-text', text: RV.verdict.better }),
            sayBtn(RV.verdict.better)));
          put(card, h('div', { class: 'review-answer' },
            h('div', { class: 'review-answer-label', text: 'Answer' }),
            h('div', { class: 'row' }, h('div', { class: 'a' }, v.en), sayBtn(v.en), hasClip(v) ? clipBtn(v) : null)));
        } else {
          card.append(h('div', { class: 'row' }, h('div', { class: 'a' }, isWord ? markWord(v.en, v.cloze) : v.en), sayBtn(v.en), hasClip(v) ? clipBtn(v) : null));
          if (RV.heard != null) card.append(diffView(v.en, RV.heard, RV.words));
        }
        if (RV.auto) card.append(h('p', { class: 'hint', text: 'Auto rating: ' + GRADES[RV.auto.g][0] + ' (' + RV.auto.why + '). Tap another one if it is wrong.' }));
        card.append(h('div', { class: 'grades' }, GRADES.map(([t, g]) => h('button', { class: 'btn' + (RV.auto?.g === g ? ' primary' : ''), onclick: () => { S.srs[RV.id] = schedule(v, g); RV.done++; markDay('rv'); RV.id = null; save(); renderChunks(); } }, t, h('small', { text: ivlText(schedule(v, g)) })))));
      }
      frag.push(card, h('div', { class: 'row' }, h('button', { class: 'btn ghost', onclick: () => { RV.on = false; renderChunks(); } }, 'Stop here')));
    }
  } else {
    frag.push(h('div', { class: 'next-cta', style: due.length ? '' : 'background:var(--sunk);color:var(--muted)' },
      h('span', { text: due.length ? due.length + (due.length === 1 ? ' phrase' : ' phrases') + ' to review today. Read the cue and say the English.' : 'No phrases to review now. New phrases show up in lessons and feedback. Tap the star to add one.' }),
      due.length ? h('button', { class: 'btn primary', onclick: () => { RV.on = true; RV.done = 0; renderChunks(); } }, 'Start review') : null));
  }
  // add form
  const en = h('input', { class: 'text', placeholder: 'English phrase, for example make a decision', id: 'addEn' }), zh = h('input', { class: 'text', placeholder: 'Meaning or situation (optional)', id: 'addZh' });
  frag.push(h('div', { class: 'section' }, h('h2', { text: 'Add your own' }), h('div', { class: 'form-grid' }, en, zh),
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => { if (en.value.trim()) { addChunk(en.value, zh.value, 'Added by me'); renderChunks(); } } }, 'Add to Phrases'))));
  // list
  const items = Object.entries(S.srs).sort((a, b) => b[1].t - a[1].t);
  const list = h('div', { class: 'saved srs-list' });
  for (const [id, v] of items) list.append(h('div', { class: 'saved-item' },
    h('span', { class: 'en', text: v.en }),
    h('span', { class: 'zh' },
      v.cloze ? h('span', { class: 'tag', text: 'Word' }) : null,
      v.cloze && v.mine ? h('span', { class: 'tag', text: 'Mine' }) : null,
      v.tpl ? h('span', { class: 'tag', text: 'Pattern' }) : null,
      v.nf ? nounTag(v.nf.line) : null,
      v.tpl
        ? h('span', { class: 'tpl-line' }, 'Pattern: ', tplFrame(v.tpl), [cueOf(v), srcEn(v.src)].filter(Boolean).length ? ' · ' + [cueOf(v), srcEn(v.src)].filter(Boolean).join(' · ') : '')
        : [cueOf(v), srcEn(v.src)].filter(Boolean).join(' · '),
      h('span', { class: 'due', text: '  ' + (v.due <= Date.now() ? 'Due' : 'Review ' + ymd(new Date(v.due))) })),
    h('div', { class: 'tools' }, sayBtn(v.en), hasClip(v) ? clipBtn(v, 'Original', 'btn ghost small') : null, h('button', { class: 'btn ghost icon-btn', title: 'Delete', 'aria-label': 'Delete', onclick: () => { delete S.srs[id]; save(); renderChunks(); } }, ic('x')))));
  if (!items.length) list.append(h('p', { class: 'hint', text: 'No phrases yet.' }));
  const anki = h('button', { class: 'btn ghost small', disabled: !items.length, onclick: async () => {
    anki.disabled = true;
    try {
      const j = await post('/api/export/anki', {});
      alertBox('Exported ' + j.n + ' cards to your Downloads folder: ' + j.name + (j.skipped ? ' (' + j.skipped + ' without a meaning were skipped)' : '') + '. In Anki, choose File > Import.');
    } catch (e) { alertBox(e.message); }
    anki.disabled = false;
  } }, 'Export to Anki');
  frag.push(h('div', { class: 'section' }, h('div', { class: 'row' }, h('h2', { class: 'grow', text: 'All phrases · ' + items.length }), anki), list));
  root.replaceChildren(...frag);
}

/* ================= ERRORS (Fix-it List) ================= */
const ER = { on: true, id: null, drill: null, heard: null, verdict: null, result: null, busy: false, sttBusy: false, err: '' };
const errWhen = ms => { const d = new Date(ms); return ymd(d) + ' ' + z2(d.getHours()) + ':' + z2(d.getMinutes()); };
function errSet(id) { ER.id = id || null; ER.drill = null; ER.heard = null; ER.verdict = null; ER.result = null; ER.busy = false; ER.sttBusy = false; ER.err = ''; }
function errNotice(keys) {
  const list = (Array.isArray(keys) ? keys : []).map(k => (S.errs[k] ? S.errs[k].title || k.replace(/-/g, ' ') : '')).filter(Boolean);
  if (!list.length) return null;
  return h('div', { class: 'notice row' },
    h('span', { class: 'grow', text: 'Added to the Fix-it List: ' + list.join(', ') }),
    h('button', { class: 'btn', onclick: () => { setTab('errors'); window.scrollTo({ top: 0 }); } }, 'Practise'));
}
const errDelBtn = e => h('button', { class: 'btn ghost icon-btn', title: 'Delete', 'aria-label': 'Delete', onclick: () => {
  if (!confirm('Delete this item?')) return;
  delete S.errs[e.key]; errPromote(); save(); renderErrors();
} }, ic('x'));
function errHead(e, ...tools) {
  return h('div', { class: 'err-top' },
    h('span', { class: 'err-name grow', text: e.title || e.key.replace(/-/g, ' ') }),
    h('span', { class: 'tag', text: ERR_CATS[e.cat] || e.cat }),
    ...tools,
    errDelBtn(e));
}
function renderErrors() {
  const root = $('#view-errors'); if (root.hidden) return;
  updateBadge();
  const due = errDueList(), active = errList('active'), queued = errList('queued'), done = errList('done');
  let key = ER.id;
  if (!key || !S.errs[key]) key = due[0]?.key || null;
  else if (!ER.verdict && !due.some(e => e.key === key)) key = due[0]?.key || null;
  if (key !== ER.id) errSet(key);
  const cur = ER.id ? S.errs[ER.id] : null;
  const frag = [h('h2', { class: 'page-title', text: 'Fix-it List' }),
    h('p', { class: 'intro', text: 'Mistakes the AI found in your free speaking that make you hardest to understand, and sentences you shadowed with unclear words. At most 5 mistakes at a time: say a new sentence with the fix now, check again in 48 hours, and it is done.' }),
    redoSection()];

  const practice = h('div', { class: 'section' },
    h('div', { class: 'row' }, h('h2', { class: 'grow', text: 'Practise now' }), due.length ? h('span', { class: 'tag lamp', text: due.length + ' to practise' }) : null));
  const noDue = () => {
    let text;
    if (active.length) {
      const next = Math.min(...active.map(e => e.due).filter(v => v != null));
      text = 'Nothing to practise now. Next check: ' + errWhen(next);
    } else if (!Object.keys(S.errs).length) {
      text = 'Nothing here yet. In a lesson, tap Get feedback after Speaking, or tap End and review in AI Chat. The AI adds the 1 to 3 mistakes that hurt understanding most.';
    } else text = 'Nothing to practise now.';
    return h('div', { class: 'next-cta', style: 'background:var(--sunk);color:var(--muted)' }, h('span', { text }));
  };

  if (ER.on && cur && (ER.verdict || due.some(e => e.key === cur.key))) {
    const drill = ER.drill;
    const card = h('div', { class: 'err-practice' },
      h('div', { class: 'row' }, h('span', { class: 'err-title grow', text: cur.title || cur.key.replace(/-/g, ' ') }), h('span', { class: 'tag', text: ERR_CATS[cur.cat] || cur.cat })),
      h('div', { class: 'err-meta' },
        h('span', { class: 'tag' + (cur.due == null ? ' lamp' : ''), text: cur.due == null ? 'Say it right once now' : cur.due > Date.now() ? 'Fixed. Check again ' + errWhen(cur.due) : 'Check again in 48 hours' }),
        h('span', { text: 'Seen ' + cur.seen.length + (cur.seen.length === 1 ? ' time' : ' times') })),
      cur.rule ? h('p', { class: 'hint', text: cur.rule }) : null);
    if (drill) card.append(h('p', { class: 'err-drill', text: enOnly(drill.cue) || enOnly(drill.zh) }));
    if (drill && !ER.verdict) {
      const mb = micButton('err', async blob => {
        ER.sttBusy = true; ER.err = ''; renderErrors();
        try {
          const j = await sttFull(blob, '', { kind: 'review', meta: { ref: drill.en, err: cur.key } });
          ER.heard = j.text;
        } catch (e) { ER.err = e.message; }
        ER.sttBusy = false; renderErrors();
      }, ['Say it', 'Done']);
      if (ER.busy || ER.sttBusy) mb.disabled = true;
      card.append(h('div', { class: 'row' }, mb, h('span', { class: 'hint', text: 'Say a new sentence and get this one right.' })));
      if (ER.sttBusy) card.append(h('p', { class: 'thinking', text: 'Checking…' }));
    } else if (!drill) {
      const b = h('button', { class: 'btn primary', disabled: ER.busy, onclick: async () => {
        ER.busy = true; ER.err = ''; ER.heard = null; ER.verdict = null; ER.result = null; renderErrors();
        try {
          await errDrills(cur);
          ER.drill = errNextDrill(cur);
          if (!ER.drill) throw new Error('The AI could not make a practice sentence. Try again.');
        } catch (e) { ER.err = e.message; }
        ER.busy = false; renderErrors();
      } }, ER.busy ? 'Making a task…' : 'Give me a task');
      put(card, h('div', { class: 'row' }, b), ER.busy ? h('p', { class: 'thinking', text: 'AI is making a task…' }) : null);
    }
    if (drill && !ER.verdict && ER.heard != null) {
      const ta = h('textarea', { placeholder: 'What I heard' });
      ta.value = ER.heard; ta.disabled = ER.busy;
      ta.oninput = () => { ER.heard = ta.value; };
      const jb = h('button', { class: 'btn primary', disabled: ER.busy, onclick: async () => {
        const said = ta.value.trim(); if (!said) { ta.focus(); return; }
        ER.busy = true; ER.err = ''; renderErrors();
        try {
          const verdict = await errJudge(cur, drill, said);
          ER.verdict = verdict;
          ER.result = errRecord(cur, drill, said, verdict);
          markDay('er');
        } catch (e) { ER.err = e.message; }
        ER.busy = false; renderErrors();
      } }, ER.busy ? 'AI is checking…' : 'Check');
      card.append(ta, h('p', { class: 'hint', text: 'The speech recognition sometimes fixes grammar by itself. If this is not what you said, change it back.' }), h('div', { class: 'row' }, jb));
    }
    if (ER.verdict && drill) {
      const v = ER.verdict;
      const note = {
        deployed: 'You got it right. We will check again in 48 hours (' + errWhen(cur.due) + ').',
        graduated: 'Done! This mistake moves to Fixed.',
        again: 'Not yet. Look at the correct way, then say a new sentence.',
        practice: 'This is extra practice. It does not change the check time.',
        unsure: 'This one does not count. The check time stays the same. Say another sentence.',
      }[ER.result] || '';
      const box = h('div', { class: 'err-verdict' },
        h('div', { class: 'row' }, h('span', { class: 'tag ' + (v.ok ? 'good' : 'lamp'), text: v.unsure ? 'Not counted' : v.ok ? 'Correct' : 'Not yet' }), v.note ? h('span', { class: 'small', text: v.note }) : null));
      if (v.better) box.append(h('div', { class: 'say' }, h('p', { text: v.better }), sayBtn(v.better)));
      box.append(h('p', { class: 'sub-h', text: 'Example answer' }), h('div', { class: 'say' }, h('p', { text: drill.en }), sayBtn(drill.en)));
      if (note) box.append(h('p', { class: 'err-result', text: note }));
      box.append(h('div', { class: 'row' },
        h('button', { class: 'btn primary', onclick: () => {
          if (ER.result === 'again' || ER.result === 'unsure') { errSet(ER.id); renderErrors(); return; } // another sentence on the same error
          const list = errDueList();
          const i = list.findIndex(e => e.key === ER.id);
          const next = list.length ? list[(i + 1) % list.length] : null;
          errSet(next?.key || null); renderErrors();
        } }, ER.result === 'again' || ER.result === 'unsure' ? 'Say another' : 'Next'),
        h('button', { class: 'btn ghost', onclick: () => { ER.on = false; errSet(null); renderErrors(); } }, 'Stop here')));
      card.append(box);
    }
    if (ER.err) card.append(h('p', { class: 'err', text: ER.err }));
    practice.append(card);
  } else if (due.length) {
    practice.append(h('div', { class: 'next-cta', style: 'background:var(--sunk);color:var(--muted)' },
      h('span', { text: due.length + (due.length === 1 ? ' mistake' : ' mistakes') + ' to practise.' }),
      h('button', { class: 'btn primary', onclick: () => { ER.on = true; renderErrors(); } }, ER.on ? 'Start' : 'Continue')));
  } else {
    practice.append(noDue());
  }
  frag.push(practice);

  const activeList = h('div', { class: 'err-list' });
  for (const e of active) {
    const last = e.seen[e.seen.length - 1], wk = errWeekly(e);
    activeList.append(h('div', { class: 'err-item' },
      errHead(e, h('span', { class: 'err-count', text: 'Seen ' + e.seen.length + (e.seen.length === 1 ? ' time' : ' times') })),
      e.rule ? h('p', { class: 'hint', text: e.rule }) : null,
      last ? h('div', { class: 'fix' }, h('div', {}, h('s', { text: last.said }), ' → ', h('b', { text: last.better }))) : null,
      h('div', { class: 'row' }, h('span', { class: 'tag' + (e.due == null ? ' lamp' : ''), text: e.due == null ? 'Say it right once' : 'Check ' + ymd(new Date(e.due)) })),
      wk.length >= 2
        ? h('div', { class: 'err-chart' }, window.lineChart(wk, { unit: 'times/week', better: 'down', digits: 0, height: 90 }))
        : h('p', { class: 'hint', text: 'Times per week: ' + (wk.length ? 'week of ' + wk[0].x + ': ' + wk[0].y : 'no data yet') })));
  }
  if (!active.length) activeList.append(h('p', { class: 'hint', text: 'No mistakes being tracked right now.' }));
  frag.push(h('div', { class: 'section' }, h('h2', { text: 'Working on (' + active.length + ' / ' + ERR_MAX_ACTIVE + ')' }), activeList));

  if (queued.length) {
    const ql = h('div', { class: 'err-list' });
    for (const e of queued) ql.append(h('div', { class: 'err-item' }, errHead(e, h('span', { class: 'err-count', text: 'Seen ' + e.seen.length + (e.seen.length === 1 ? ' time' : ' times') }))));
    frag.push(h('div', { class: 'section' }, h('h2', { text: 'Waiting' }), h('p', { class: 'hint', text: 'They move up when others are fixed.' }), ql));
  }

  const dsec = h('div', { class: 'section' }, h('h2', { text: 'Fixed · ' + done.length }));
  const gcurve = errGradCurve();
  if (gcurve.length >= 2) dsec.append(h('div', { class: 'err-chart' }, window.lineChart(gcurve, { unit: 'fixed', better: 'up', digits: 0, height: 120 })));
  const dl = h('div', { class: 'err-list' });
  for (const e of done) dl.append(h('div', { class: 'err-item' }, errHead(e, h('span', { class: 'err-count', text: (e.grad ? ymd(new Date(e.grad)) : '—') + ' fixed' }))));
  if (!done.length) dl.append(h('p', { class: 'hint', text: 'No fixed mistakes yet.' }));
  dsec.append(dl);
  frag.push(dsec);

  root.replaceChildren(...frag.filter(Boolean));
}

/* ================= PRON (sounds) ================= */
const PR = {
  view: 'home', cid: '', err: '',
  rounds: [], testRound: 0, testItems: [], testBusy: false, testErr: '', testTok: 0,
  listenIdx: 0, listenScore: 0, listenTrial: null, listenAnswer: null, listenFinished: false, listenLastVoice: null,
  sayIdx: 0, sayScore: 0, sayTrial: null, sayResult: null, sayBusy: false, sayFinished: false, sayUrl: null, sayErr: '',
};
const pronScoreText = s => (s ? s.ok + '/' + s.n : '0/0');
const pronWrongText = it => 'You needed ' + it.word + ', it sounded like ' + (it.heard || it.partner);
function pronVoiceNote() {
  if (pronVoices().length >= 2) return null;
  return h('div', { class: 'notice' }, h('p', { class: 'hint warn', text: 'Your system has fewer than 2 English voices, so listening practice works less well. Download more in System Settings > Accessibility > Spoken Content > System Voice > Manage Voices (one or two each of American, British and Australian)' }));
}
function pronStartTest() {
  PR.view = 'test'; PR.rounds = pronTestRounds(); PR.testRound = 0; PR.testItems = []; PR.testTok++;
  PR.testBusy = false; PR.testErr = '';
  renderPron(); window.scrollTo({ top: 0 });
}
function pronTestView() {
  const box = h('div', { class: 'section' }, h('h2', { text: 'Sounds check' }));
  const rounds = PR.rounds, k = PR.testRound, items = rounds[k] || [];
  if (!items.length) {
    box.append(h('p', { class: 'err', text: 'No test words for this round.' }), h('button', { class: 'btn', onclick: () => { PR.view = 'home'; renderPron(); } }, 'Back'));
    return box;
  }
  const mb = micButton('pron-test', async blob => {
    const tok = PR.testTok;
    if (PR.view !== 'test') return;
    PR.testBusy = true; PR.testErr = ''; renderPron();
    try {
      const j = await sttFull(blob, '', { kind: 'pron', meta: { test: true, round: PR.testRound + 1 } });
      if (tok !== PR.testTok || PR.view !== 'test') return;
      const got = await pronEnrich(pronParse(j.text, j.words, PR.rounds[PR.testRound] || []));
      PR.testBusy = false;
      // a round mostly unheard (too quiet, too fast, not read) must not become a check-up: the first one is the baseline
      const unclear = got.filter(x => x.ok == null && !x.hits).length;
      if (unclear > got.length / 2) { PR.testErr = unclear + (unclear === 1 ? ' word was' : ' words were') + ' not clear (too quiet, too fast or unfinished). This round does not count. Please read it again.'; renderPron(); return; }
      PR.testItems.push(...got);
      if (PR.testRound + 1 < PR.rounds.length) { PR.testRound++; renderPron(); }
      else {
        pronSaveTest(PR.testItems); markDay('pr');
        PR.view = 'home'; PR.testRound = 0; PR.rounds = []; PR.testItems = [];
        renderPron(); window.scrollTo({ top: 0 });
      }
    } catch (e) { PR.testBusy = false; PR.testErr = e.message; renderPron(); }
  }, ['Start reading', 'Tap when done']);
  if (PR.testBusy) mb.disabled = true;
  put(box,
    h('div', { class: 'row' }, h('span', { class: 'tag', text: 'Round ' + (k + 1) + ' / ' + rounds.length }),
      h('span', { class: 'hint', text: 'Read these ' + items.length + ' words in order, like a word list. Pause after each word. Tap when you are done.' })),
    h('ol', { class: 'pron-lines' }, items.map((it, idx) => h('li', {},
      h('span', { class: 'n', text: (idx + 1) + '.' }), h('span', { class: 'pron-line', text: pronLine(it.word) })))),
    h('div', { class: 'row' }, mb),
    PR.testBusy ? h('p', { class: 'thinking', text: 'Checking…' }) : null,
    PR.testErr ? h('p', { class: 'err', text: PR.testErr }) : null,
    h('div', { class: 'row' }, h('button', { class: 'btn ghost', onclick: () => {
      if (Rec.isOn('pron-test')) Rec.stop();
      stopEverything(); PR.testTok++; PR.view = 'home'; PR.testItems = []; PR.rounds = []; PR.testRound = 0; PR.testErr = ''; PR.testBusy = false;
      renderPron();
    } }, 'Stop the check')));
  return box;
}
function pronTestSection() {
  const tests = pron().tests || [];
  const box = h('div', { class: 'section' }, h('h2', { text: 'Sounds check' }));
  if (!tests.length) {
    box.append(
      h('p', { class: 'hint', text: '20 words in 2 rounds. Record once per round. The app works out which word you said for each one.' }),
      h('button', { class: 'btn primary', onclick: pronStartTest }, 'Start the sounds check (about 2 min)'));
    return box;
  }
  const latest = tests[tests.length - 1], sc = pronTestScore(latest), firstSc = pronTestScore(tests[0]);
  const focusList = pronFocusList(), focusIds = new Set(focusList.map(x => x.cid));
  const order = [...focusList.map(x => contrast(x.cid)).filter(Boolean), ...CONTRASTS.filter(c => !focusIds.has(c.id))];
  const list = h('div', { class: 'pron-tests' });
  for (const c of order) {
    const s = sc[c.id] || { ok: 0, n: 0, wrong: [] };
    const unclear = latest.items.filter(x => x.cid === c.id && x.ok == null).length;
    const kids = [h('div', { class: 'row' },
      h('b', { class: 'pron-label', text: c.label }),
      h('span', { class: 'tag', text: c.zh }),
      focusIds.has(c.id) ? h('span', { class: 'tag lamp', text: 'Practise' }) : null,
      h('span', { class: 'grow' }),
      h('span', { class: 'tag ' + (s.n && s.ok === s.n ? 'good' : s.n ? 'lamp' : ''), text: pronScoreText(s) }))];
    if (tests.length >= 2) {
      const f = firstSc[c.id] || { ok: 0, n: 0 };
      kids.push(h('p', { class: 'pron-compare', text: 'First ' + pronScoreText(f) + ' → latest ' + pronScoreText(s) }));
    }
    for (const w of s.wrong || []) kids.push(h('p', { class: 'pron-wrong', text: pronWrongText(w) }));
    if (unclear) kids.push(h('p', { class: 'hint', text: unclear + (unclear === 1 ? ' word was' : ' words were') + ' not clear and not scored' }));
    list.append(h('div', { class: 'pron-test-row' }, kids));
  }
  box.append(
    h('p', { class: 'hint', text: 'Latest: ' + ymd(new Date(latest.t)) + ' · ' + latest.items.length + ' words' }),
    list,
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: pronStartTest }, 'Check again'),
      h('span', { class: 'hint', text: 'Once a month is a good rhythm. Compare with the first one. Last check: ' + ymd(new Date(latest.t)) })));
  return box;
}
function pronCard(c, found) {
  const st = pronStats(c.id);
  const acc = s => (s.n ? 'latest ' + s.ok + '/' + s.n : 'not tried');
  return h('div', { class: 'pron-card' },
    h('div', { class: 'row' }, h('b', { class: 'pron-label', text: c.label }), h('span', { class: 'tag', text: c.zh }),
      found ? h('span', { class: 'tag lamp', text: 'Found in check' }) : null),
    h('p', { class: 'hint', text: c.tip }),
    h('div', { class: 'pron-stats' }, h('span', { text: 'Listening ' + acc(st.listen) }), h('span', { text: 'Speaking ' + acc(st.say) })),
    h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: () => pronStartListen(c.id) }, 'Listening practice'),
      h('button', { class: 'btn', onclick: () => pronStartSay(c.id) }, 'Speaking practice')));
}
function pronPracticeSection() {
  const box = h('div', { class: 'section' }, h('h2', { text: 'Practice' }));
  const hasTests = (pron().tests || []).length > 0, focus = hasTests ? pronFocusList() : [];
  if (!hasTests) {
    box.append(h('p', { class: 'hint', text: 'Do the check first to find what to practise.' }),
      h('div', { class: 'pron-list' }, CONTRASTS.map(c => pronCard(c, false))));
    return box;
  }
  if (focus.length) {
    box.append(h('p', { class: 'hint', text: 'The check found these pairs hardest for you:' }),
      h('div', { class: 'pron-list' }, focus.map(f => contrast(f.cid)).filter(Boolean).map(c => pronCard(c, true))));
  } else box.append(h('p', { class: 'hint', text: 'The check did not find any pair that needs work.' }));
  const rest = CONTRASTS.filter(c => !focus.some(f => f.cid === c.id));
  if (rest.length) box.append(h('details', {},
    h('summary', { text: 'Other common mix-ups' }),
    h('div', { class: 'pron-list' }, rest.map(c => pronCard(c, false)))));
  return box;
}
function pronStartListen(cid) {
  PR.view = 'listen'; PR.cid = cid; PR.listenIdx = 0; PR.listenScore = 0;
  PR.listenTrial = null; PR.listenAnswer = null; PR.listenFinished = false; PR.listenLastVoice = null;
  pronNextListen();
}
function pronNextListen() {
  const t = pronListenTrial(PR.cid, PR.listenLastVoice);
  PR.listenTrial = t; PR.listenLastVoice = t.voice || null; PR.listenAnswer = null;
  pronSpeak(t.word, t.voice);
  renderPron(); window.scrollTo({ top: 0 });
}
function pronListenAnswer(picked) {
  if (PR.listenAnswer || !PR.listenTrial) return;
  const t = PR.listenTrial, ok = picked === t.word;
  PR.listenAnswer = { picked, ok };
  if (ok) PR.listenScore++;
  pronRecord(PR.cid, 'listen', t.word, ok);
  if (PR.listenIdx + 1 >= 10) { PR.listenFinished = true; markDay('pr'); }
  renderPron();
}
function pronListenView() {
  const c = contrast(PR.cid) || { label: '', zh: '', tip: '' }, t = PR.listenTrial;
  const box = h('div', { class: 'section' },
    h('div', { class: 'row' }, h('button', { class: 'btn ghost', onclick: () => { PR.view = 'home'; PR.listenTrial = null; renderPron(); window.scrollTo({ top: 0 }); } }, ic('left'), 'Back'),
      h('span', { class: 'grow' }), h('span', { class: 'tag', text: 'Question ' + (PR.listenIdx + 1) + ' / 10' })),
    h('h2', { text: 'Listening practice · ' + c.label }), c.zh ? h('p', { class: 'hint', text: c.zh }) : null);
  if (!t) {
    box.append(h('p', { class: 'err', text: 'No word pairs for this set yet.' }), h('button', { class: 'btn', onclick: () => { PR.view = 'home'; renderPron(); } }, 'Back'));
    return box;
  }
  const ans = PR.listenAnswer;
  const card = h('div', { class: 'pron-drill' },
    h('p', { class: 'pron-question', text: 'Which word did you hear?' }),
    h('div', { class: 'pron-options' }, t.options.map(w => h('button', {
      class: 'pron-option' + (ans ? (w === t.word ? ' correct' : '') + (ans.picked === w && !ans.ok ? ' wrong' : '') : ''),
      disabled: !!ans, onclick: () => pronListenAnswer(w),
    }, w))),
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => pronSpeak(t.word, t.voice) }, ic('speak'), 'Listen again')));
  if (ans) {
    card.append(h('p', { class: 'pron-feedback ' + (ans.ok ? 'ok' : 'bad') }, ans.ok ? '✓ Correct' : '✗ It was ' + t.word),
      h('p', { class: 'hint', text: 'Voice this time: ' + (t.voice?.name || 'system default') }));
  }
  if (ans && !PR.listenFinished) card.append(h('button', { class: 'btn primary', onclick: () => { PR.listenIdx++; pronNextListen(); } }, 'Next'));
  if (PR.listenFinished) {
    card.append(h('div', { class: 'pron-drill-result' },
      h('p', { class: 'pron-score-big', text: PR.listenScore + ' / 10' }),
      h('p', { class: 'hint', text: 'Try again with different voices. That is how listening really improves.' }),
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', onclick: () => {
          PR.listenIdx = 0; PR.listenScore = 0; PR.listenFinished = false; PR.listenAnswer = null; PR.listenTrial = null; PR.listenLastVoice = null;
          pronNextListen();
        } }, '10 more'),
        h('button', { class: 'btn', onclick: () => { PR.view = 'home'; PR.listenTrial = null; renderPron(); window.scrollTo({ top: 0 }); } }, 'Back'))));
  }
  box.append(card);
  return box;
}
function pronDropSayUrl() { if (PR.sayUrl) { URL.revokeObjectURL(PR.sayUrl); PR.sayUrl = null; } }
function pronStartSay(cid) {
  PR.view = 'say'; PR.cid = cid; PR.sayIdx = 0; PR.sayScore = 0; PR.sayFinished = false;
  PR.sayBusy = false; PR.sayErr = ''; PR.sayResult = null; PR.sayTrial = null;
  pronNextSay();
}
function pronNextSay() {
  pronDropSayUrl();
  PR.sayTrial = pronSayTrial(PR.cid); PR.sayResult = null; PR.sayBusy = false; PR.sayErr = '';
  renderPron(); window.scrollTo({ top: 0 });
}
function pronSayLine(word) {
  const line = pronLine(word), at = line.toLowerCase().indexOf(String(word).toLowerCase());
  if (at < 0) return h('div', { class: 'pron-say-line' }, h('b', { text: word }));
  return h('div', { class: 'pron-say-line' }, line.slice(0, at), h('b', { text: line.slice(at, at + String(word).length) }), line.slice(at + String(word).length));
}
function pronSayView() {
  const c = contrast(PR.cid) || { label: '', zh: '', tip: '' }, t = PR.sayTrial;
  const box = h('div', { class: 'section' },
    h('div', { class: 'row' }, h('button', { class: 'btn ghost', onclick: () => { pronDropSayUrl(); PR.view = 'home'; PR.sayTrial = null; renderPron(); window.scrollTo({ top: 0 }); } }, ic('left'), 'Back'),
      h('span', { class: 'grow' }), h('span', { class: 'tag', text: 'Question ' + (PR.sayIdx + 1) + ' / 10' })),
    h('h2', { text: 'Speaking practice · ' + c.label }), c.zh ? h('p', { class: 'hint', text: c.zh }) : null);
  if (!t) {
    box.append(h('p', { class: 'err', text: 'No word pairs for this set yet.' }), h('button', { class: 'btn', onclick: () => { PR.view = 'home'; renderPron(); } }, 'Back'));
    return box;
  }
  const answered = !!(PR.sayResult && PR.sayResult.ok != null);
  const card = h('div', { class: 'pron-drill' }, pronSayLine(t.word));
  const mb = micButton('pron-say', async blob => {
    PR.sayBusy = true; PR.sayErr = ''; PR.sayResult = null; renderPron();
    try {
      const j = await sttFull(blob, '', { kind: 'pron', meta: { cid: PR.cid, word: t.word } });
      const [r] = await pronEnrich([pronSayJudge(t, j.text, j.words)]);
      PR.sayBusy = false;
      if (r.ok == null) { PR.sayResult = { unclear: true, heard: r.heard || r.raw || '' }; renderPron(); return; }
      pronDropSayUrl(); PR.sayUrl = URL.createObjectURL(blob);
      pronRecord(PR.cid, 'say', t.word, r.ok, r.heard);
      if (r.ok) PR.sayScore++;
      PR.sayResult = { ok: r.ok, heard: r.heard };
      if (PR.sayIdx + 1 >= 10) { PR.sayFinished = true; markDay('pr'); }
      renderPron();
    } catch (e) { PR.sayBusy = false; PR.sayErr = e.message; renderPron(); }
  }, ['Say the word', 'Done']);
  if (PR.sayBusy) mb.disabled = true;
  card.append(h('div', { class: 'row' },
    h('button', { class: 'btn', onclick: () => pronSpeak(pronLine(t.word), pick(pronVoices())) }, ic('speak'), 'Listen to a model'),
    answered ? null : mb));
  if (PR.sayBusy) card.append(h('p', { class: 'thinking', text: 'Checking…' }));
  if (PR.sayResult?.unclear) card.append(h('p', { class: 'hint warn', text: PR.sayResult.heard ? 'It sounded like ' + PR.sayResult.heard + ', which is not in this pair. Say it again (this one does not count).' : 'I could not hear it clearly. Say it again (this one does not count).' }));
  if (answered) {
    const good = PR.sayResult.ok;
    card.append(h('p', { class: 'pron-feedback ' + (good ? 'ok' : 'bad') }, good ? 'It sounded like ' + t.word + ' ✓' : 'It sounded like ' + (PR.sayResult.heard || t.partner) + ' ✗'));
    if (!good && c.tip) card.append(h('p', { class: 'hint', text: c.tip }));
    card.append(h('div', { class: 'row' },
      PR.sayUrl ? h('button', { class: 'btn', onclick: () => playBlobUrl(PR.sayUrl) }, ic('play'), 'My voice') : null,
      !PR.sayFinished ? h('button', { class: 'btn primary', onclick: () => { PR.sayIdx++; pronNextSay(); } }, 'Next') : null));
  }
  if (PR.sayFinished) {
    card.append(h('div', { class: 'pron-drill-result' },
      h('p', { class: 'pron-score-big', text: PR.sayScore + ' / 10' }),
      h('p', { class: 'hint', text: 'What matters is that people can tell which word you said, not that you sound like a native speaker.' }),
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', onclick: () => {
          PR.sayIdx = 0; PR.sayScore = 0; PR.sayFinished = false; PR.sayResult = null; PR.sayTrial = null;
          pronNextSay();
        } }, '10 more'),
        h('button', { class: 'btn', onclick: () => { pronDropSayUrl(); PR.view = 'home'; PR.sayTrial = null; renderPron(); window.scrollTo({ top: 0 }); } }, 'Back'))));
  }
  if (PR.sayErr) card.append(h('p', { class: 'err', text: PR.sayErr }));
  box.append(card);
  return box;
}
function renderPron() {
  const root = $('#view-pron'); if (root.hidden) return;
  const frag = [h('h2', { class: 'page-title', text: 'Sounds' })];
  if (PR.view === 'home') {
    frag.push(h('p', { class: 'intro', text: 'The goal is to be easy to understand, not to sound like a native speaker. Start with a sounds check to find the sounds you mix up. Then practise: first listen (different voices say the word), then say it yourself and see which word it sounds like.' }));
    const vn = pronVoiceNote(); if (vn) frag.push(vn);
    frag.push(pronTestSection(), pronPracticeSection());
  } else if (PR.view === 'test') {
    const vn = pronVoiceNote(); if (vn) frag.push(vn);
    frag.push(pronTestView());
  } else if (PR.view === 'listen') {
    const vn = pronVoiceNote(); if (vn) frag.push(vn);
    frag.push(pronListenView());
  } else if (PR.view === 'say') {
    const vn = pronVoiceNote(); if (vn) frag.push(vn);
    frag.push(pronSayView());
  } else {
    PR.view = 'home'; return renderPron();
  }
  root.replaceChildren(...frag);
}

/* ================= CHAT ================= */
/* Scenes, prompts, help and the end-of-chat review are in chat.js. */
const CHAT = { scen: 'topic', lesson: 1, turns: [], view: [], busy: false, summary: null, started: false, err: '', draft: '', task: null, chunks: [] };
function startChatOn(n) { CHAT.scen = 'topic'; CHAT.lesson = n; resetChat(); setTab('chat'); startChat(); }
function resetChat() { CHAT.turns = []; CHAT.view = []; CHAT.summary = null; CHAT.started = false; CHAT.busy = false; CHAT.err = ''; CHAT.task = chatTask(CHAT.scen); CHAT.chunks = recentChunks(); }
async function chatCall(userText) {
  CHAT.busy = true; CHAT.err = ''; renderChat();
  const msgs = [{ role: 'system', content: chatRules() }, ...CHAT.turns.slice(-24)];
  if (userText == null) msgs.push({ role: 'user', content: '(Start the role-play now with a short greeting and your first question.)' });
  try {
    const r = await aiText('', { messages: msgs, temperature: 0.8, think: false });
    const reply = String(r.reply || '').trim(); if (!reply) throw new Error('The AI did not reply. Try again.');
    if (userText != null && r.feedback?.better) { const last = CHAT.view[CHAT.view.length - 1]; if (last?.role === 'me') last.fb = { better: String(r.feedback.better), note: String(r.feedback.note || '') }; }
    if (userText != null) chatMarkUnclear(r);
    // the history keeps the JSON shape: with plain-text replies in it the model drifts back to plain text after a turn
    CHAT.turns.push({ role: 'assistant', content: JSON.stringify({ reply, ...(r.unclear != null ? { unclear: !!r.unclear } : {}), move: r.move ?? null }) });
    CHAT.view.push({ role: 'ai', en: reply });
    CHAT.busy = false; renderChat();
    if (S.prefs.autoSpeak) say(reply, $$('.msg.ai .speak-btn').pop());
  } catch (e) { CHAT.busy = false; CHAT.err = e.message; renderChat(); }
}
function startChat() { if (!CHAT.chunks.length) CHAT.chunks = recentChunks(); if (!CHAT.task) CHAT.task = chatTask(CHAT.scen); CHAT.started = true; chatCall(null); }
function sendChat(text) {
  text = text.trim(); if (!text || CHAT.busy) return;
  CHAT.turns.push({ role: 'user', content: text }); CHAT.view.push({ role: 'me', text }); CHAT.draft = '';
  markDay('ch'); chatCall(text);
}
async function summarize() {
  CHAT.summary = { loading: true }; renderChat();
  try { CHAT.summary = await chatSummary(); updateBadge(); }
  catch (e) { CHAT.summary = { error: e.message }; }
  renderChat();
}
let chatHelpBusy = false;
function renderChat() {
  const root = $('#view-chat'); if (root.hidden) return;
  const frag = [h('h2', { class: 'page-title', text: 'AI Chat' })];
  const topicN = CHAT.scen === 'topic' ? CHAT.lesson : S.prefs.cur;
  const fix = S.prefs.chatFix || 'end';
  const fixLabel = v => (v === 'end' ? 'No interruptions' : 'Fix one line each turn');
  const sceneChip = (k, v) => h('button', { class: 'chip', 'aria-pressed': String(CHAT.scen === k), onclick: () => { if (CHAT.scen === k) return; CHAT.scen = k; if (k === 'topic') CHAT.lesson = S.prefs.cur; resetChat(); renderChat(); } }, k === 'topic' ? 'Topic of the day: ' + (LESSONS[topicN - 1]?.t || '') : v.label);
  const sceneGroup = (label, list) => h('div', { class: 'chips' }, h('span', { class: 'chat-group', text: label }), list.map(([k, v]) => sceneChip(k, v)));
  const tools = h('div', { class: 'chat-tools' },
    sceneGroup('Study and work', Object.entries(SCEN).filter(([, v]) => !v.daily)),
    sceneGroup('Daily life', Object.entries(SCEN).filter(([, v]) => v.daily)));
  if (!CHAT.started && !CHAT.task) CHAT.task = chatTask(CHAT.scen);
  if (CHAT.task) tools.append(h('div', { class: 'chat-task' }, h('div', { class: 'row' },
    h('span', { class: 'grow' }, h('b', { text: 'Your task: ' }), CHAT.task[0]),
    CHAT.started ? null : h('button', { class: 'btn ghost small', onclick: () => { CHAT.task = chatTask(CHAT.scen); renderChat(); } }, 'Another task')),
    h('p', { class: 'hint', text: 'At the end the AI checks if you did the task. Do not only answer: react to what they said, or ask a question back.' })));
  if (!CHAT.started && !CHAT.chunks.length) CHAT.chunks = recentChunks();
  if (CHAT.chunks.length) {
    const mineText = CHAT.view.filter(v => v.role === 'me').map(v => v.text).join(' ');
    tools.append(h('div', { class: 'chat-chunks' }, h('span', { class: 'hint', text: 'Try to use: ' }),
      CHAT.chunks.map(c => { const used = chunkUsed(c.en, mineText); return h('span', { class: used ? 'chip-lite used' : 'chip-lite', text: (used ? '✓ ' : '') + c.en }); })));
  }
  put(tools, h('div', { class: 'row' }, seg(['easy', 'normal'], S.prefs.level, v => { S.prefs.level = v; save(); }, v => (v === 'easy' ? 'Easy' : 'Normal')),
    CHAT.started
      ? h('span', { class: 'tag', text: 'Feedback: ' + fixLabel(fix) })
      : seg(['end', 'each'], fix, v => { S.prefs.chatFix = v; save(); renderChat(); }, fixLabel),
    h('label', { class: 'row small muted' }, h('input', { type: 'checkbox', checked: S.prefs.autoSpeak, onchange: e => { S.prefs.autoSpeak = e.target.checked; save(); } }), 'Read the AI aloud'),
    h('span', { class: 'grow' }), CHAT.started ? h('button', { class: 'btn ghost', onclick: () => { resetChat(); renderChat(); } }, 'Start again') : null), needKeyNote('text'));
  frag.push(tools);
  const log = h('div', { class: 'log' });
  if (!CHAT.started) log.append(h('div', { class: 'empty' }, h('p', { text: fix === 'end'
    ? 'Choose a situation. The AI speaks first. It will not correct you during the chat. If it really cannot understand you, it asks again. Say it another way. If you are stuck, tap Help me say it. At the end, tap End and review to see what to fix.'
    : 'Choose a situation. The AI speaks first. Tap Speak and answer in English. Your voice turns into text, and each turn the AI helps you fix one line.' }), h('div', { style: 'margin-top:14px' }, h('button', { class: 'btn primary', onclick: startChat }, 'Start chat'))));
  const lastMe = [...CHAT.view].reverse().find(x => x.role === 'me');
  for (const v of CHAT.view) {
    if (v.role === 'ai') { const sb = sayBtn(v.en); sb.classList.add('speak-btn'); log.append(h('div', { class: 'msg ai' }, h('div', { class: 'bubble' }, wordify(v.en, { src: 'Chat' })), h('div', { class: 'tools' }, sb))); }
    else {
      let help = null;
      if (fix === 'end' && v === lastMe && !v.fb && !CHAT.busy) {
        help = h('button', { class: 'btn ghost small', disabled: chatHelpBusy }, chatHelpBusy ? 'Thinking…' : 'Help me say it');
        help.onclick = async () => {
          if (chatHelpBusy) return;
          chatHelpBusy = true; help.disabled = true; help.textContent = 'Thinking…';
          try { await chatHelp(v); } catch (e) { alertBox(e.message); }
          chatHelpBusy = false; renderChat();
        };
      }
      log.append(h('div', { class: 'msg me' }, h('div', { class: 'bubble' }, wordify(v.text, { mine: true, src: 'Chat' })),
        v.unclear ? h('div', { class: 'chat-flag unclear', text: 'They did not understand. Say it another way.' }) : null,
        v.repair ? h('div', { class: 'chat-flag repair', text: '✓ You said it another way and they understood' }) : null,
        v.move === 'asked' || v.move === 'reacted' ? h('div', { class: 'chat-flag repair', text: v.move === 'asked' ? '✓ You asked a question back' : '✓ You reacted to what they said' }) : null,
        help,
        v.fb ? h('div', { class: 'fb' }, v.help ? h('div', {}, h('span', { class: 'tag', text: 'Help' })) : null, h('div', { class: 'row' }, h('span', { class: 'better grow', text: v.fb.better }), sayBtn(v.fb.better), chunkBtn(v.fb.better, '', 'Chat · ' + SCEN[CHAT.scen].label)), v.fb.note ? h('span', { class: 'small', text: v.fb.note }) : null) : null));
    }
  }
  if (CHAT.busy) log.append(h('p', { class: 'thinking', text: 'AI is thinking…' }));
  if (CHAT.err) log.append(h('p', { class: 'err', text: CHAT.err }));
  frag.push(log);
  if (CHAT.summary) {
    const s = CHAT.summary, box = h('div', { class: 'result' }, h('h3', { text: 'Chat review' }));
    if (s.loading) box.append(h('p', { class: 'thinking', text: 'AI is putting it together…' }));
    else if (s.error) box.append(h('p', { class: 'err', text: s.error }));
    else {
      if (s.comment) box.append(h('p', { text: esc(s.comment) }));
      const st = s.stats;
      if (s.task) box.append(h('div', { class: 'fix' },
        h('div', { class: 'row' }, h('span', { class: 'tag ' + (s.task.done === 'yes' ? 'good' : 'lamp'), text: { yes: 'Task done', partly: 'Task partly done', no: 'Task not done' }[s.task.done] }), h('span', { class: 'grow', text: CHAT.task?.[0] || '' })),
        s.task.why ? h('span', { class: 'hint', text: esc(s.task.why) }) : null,
        s.task.done !== 'yes' && s.task.better ? h('div', { class: 'row' }, h('span', { class: 'hint', text: 'You could say this:' }), h('b', { class: 'grow', text: esc(s.task.better) }), sayBtn(esc(s.task.better))) : null));
      if (st) box.append(h('p', { class: 'hint', text: 'You said ' + st.msgs + ' lines. You asked a question back ' + (st.asked || 0) + ' times and reacted to what they said ' + (st.reacted || 0) + ' times'
        + (fix === 'end' ? '. They did not understand ' + st.unclear + ' times, and you made yourself clear ' + st.repair + ' times by saying it another way. You asked for help ' + st.help + ' times.' : '.') }));
      const fixes = (s.fixes || []).slice(0, 5);
      if (fixes.length) {
        box.append(h('h3', { text: 'Lines to fix first' }));
        for (const f of fixes) box.append(h('div', { class: 'fix' },
          h('div', { class: 'row' }, h('s', { text: esc(f.said) }), ' → ', h('b', { class: 'grow', text: esc(f.better) }), sayBtn(esc(f.better))),
          f.why ? h('div', { class: 'hint', text: esc(f.why) }) : null));
      }
      for (const p of (s.patterns || []).slice(0, 3)) box.append(h('div', { class: 'fix' }, h('b', { text: esc(p.issue) }), h('div', {}, h('s', { text: esc(p.example) }), ' → ', h('span', { text: esc(p.better) }))));
      for (const x of (s.chunks || []).slice(0, 4)) box.append(h('div', { class: 'ex' }, sayBtn(esc(x.en)), h('span', { class: 'en', text: esc(x.en) }), chunkBtn(esc(x.en), '', 'Chat review')));
      const used = Array.isArray(s.used) ? s.used : [];
      if (used.length) box.append(h('div', { class: 'chat-chunks' }, h('span', { class: 'hint', text: 'You used: ' }), used.map(en => h('span', { class: 'chip-lite used', text: '✓ ' + en }))));
      else if ((CHAT.chunks || []).length) box.append(h('p', { class: 'hint', text: 'You did not use any recent phrases this time.' }));
      put(box, gapNotice(s.cards));
      const errN = errNotice(s.errKeys); if (errN) box.append(errN);
    }
    frag.push(box);
  }
  if (CHAT.started) {
    const ta = h('textarea', { id: 'chatInput', placeholder: 'Tap Speak to record, or type. Press ⌘ + Enter to send.' });
    ta.value = CHAT.draft; ta.oninput = () => { CHAT.draft = ta.value; };
    ta.addEventListener('keydown', e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); sendChat(ta.value); } });
    const mineCount = CHAT.view.filter(v => v.role === 'me').length;
    if (!CHAT.busy && !CHAT.summary && chatOnlyAnswering()) frag.push(h('p', { class: 'notice', text: 'Your last two lines were only answers. Next, react to what they said or ask a question back, for example: Really? How come? What about you?' }));
    frag.push(h('div', { class: 'composer' }, ta, h('div', { class: 'row' },
      micButton('chat', async blob => { CHAT.sttBusy = true; renderChat(); try { const t = await stt(blob, '', { kind: 'chat', line: SCEN[CHAT.scen].line || 'daily', meta: { scen: CHAT.scen } }); CHAT.draft = (CHAT.draft ? CHAT.draft + ' ' : '') + t; } catch (e) { alertBox(e.message); } CHAT.sttBusy = false; renderChat(); }),
      CHAT.sttBusy ? h('span', { class: 'thinking', text: 'Writing it down…' }) : null,
      h('button', { class: 'btn primary', disabled: CHAT.busy, onclick: () => sendChat(ta.value) }, ic('send'), 'Send'),
      h('span', { class: 'grow' }),
      h('button', { class: 'btn', disabled: mineCount < 2 || CHAT.busy, onclick: summarize }, 'End and review'))));
  }
  root.replaceChildren(...frag);
  window.scrollTo(0, document.body.scrollHeight);
}

/* ================= 4/3/2 RETELL ================= */
const PLANS = { full: [240, 180, 120], short: [120, 90, 60] };
const RT = { topic: '', line: 'daily', plan: 'full', set: null, rounds: [], review: null };
async function recordRound(i) {
  if (Rec.isOn('rt')) { Rec.stop(); return; }
  if (!RT.topic.trim()) { alertBox('Write what you want to talk about first.'); return; }
  if (i === 0) RT.set = 's' + Date.now().toString(36);
  const lim = PLANS[RT.plan][i];
  const blob = await timedRec('rt', lim, renderRetell);
  if (!blob) { renderRetell(); return; }
  const r = { pending: true, url: URL.createObjectURL(blob) }; RT.rounds[i] = r; markDay('rt'); renderRetell();
  try {
    const j = await sttFull(blob, '', { kind: 'r432', line: RT.line, meta: { set: RT.set, round: i + 1, limit: lim, topic: RT.topic.trim().slice(0, 300) } });
    Object.assign(r, { id: j.id, metrics: j.metrics, text: j.text, stuck: j.stuck || [] });
  } catch (e) { r.error = e.message; }
  r.pending = false; renderRetell();
  if (i === 2 && RT.rounds.every(x => x?.text)) retellReview();
}
/* After the third round: its sentences most worth saying a better way become cards (read a cue, say the whole sentence), together with
   where round 1 got stuck; errors go to the error log. One AI call per set. */
async function retellReview() {
  const set = RT.set, r1 = RT.rounds[0], r3 = RT.rounds[2], src = '4/3/2 · ' + RT.topic.trim().slice(0, 40);
  RT.review = { loading: true }; renderRetell();
  let rv;
  try {
    const j = await aiText(LEARNER + '\n\nThe learner told the same content three times, with less time each round (4/3/2). Topic: "' + RT.topic.trim().slice(0, 300) + '"\n'
      + 'Speech-to-text of the third round (ignore punctuation and obvious mis-hearings):\n---\n' + r3.text.slice(0, 6000) + '\n---\nNo band score or rating of any kind.\n'
      + 'JSON: {"comment": "one or two short sentences of simple English: one thing that went well in the third round", "lines": [{"said": "one of the learner\'s sentences from the third round, as they said it", "better": "how a fluent speaker would say the same thing, short enough to say in one breath", "cue": "a short English situation where you would say it, e.g. At a café. Ask for a coffee."}]}. '
      + 'lines: the 1–3 sentences most worth learning a better way to say, the ones a listener would find hardest first; skip sentences that were already natural.' + gapPromptPart(r1.stuck) + errPromptPart());
    if (!j) throw new Error('The AI sent no answer. Wait a moment and try again.');
    j.errKeys = errIngest(j.errors, src);
    j.cards = [...gapIngest((j.lines || []).map(x => ({ en: x.better, cue: x.cue })), 'Retell', src), ...gapIngest(j.gaps, 'Stuck', src)];
    updateBadge(); rv = j;
  } catch (e) { rv = { error: e.message }; }
  if (RT.set === set) { RT.review = rv; renderRetell(); }
}
function resetRetell() { if (Rec.isOn('rt')) Rec.stop(); RT.rounds.forEach(r => r?.url && URL.revokeObjectURL(r.url)); RT.rounds = []; RT.set = null; RT.review = null; }
function renderRetell() {
  const root = $('#view-retell'); if (root.hidden) return;
  if (!RT.topic && N) RT.topic = promptText(LESSONS[S.prefs.cur - 1]);
  const limits = PLANS[RT.plan], k = RT.rounds.length, recOn = Rec.isOn('rt'), started = k > 0 || recOn;
  const frag = [h('h2', { class: 'page-title', text: '4/3/2 Retell' }),
    h('p', { class: 'intro', text: 'Tell the same thing three times, with less time each round. It stops by itself when time is up. Do not memorise: just say the same ideas each time. Rounds 2 and 3 repeat round 1, so only round 1 counts in the Progress curves.' })];
  const ta = h('textarea', { style: 'min-height:64px', disabled: started, placeholder: 'What do you want to talk about?' }); ta.value = RT.topic; ta.oninput = () => { RT.topic = ta.value; };
  frag.push(h('div', { class: 'card' }, h('h3', { class: 'sub-h', text: 'Your topic' }), ta,
    started ? null : h('div', { class: 'row' },
      h('button', { class: 'btn ghost', onclick: () => { RT.topic = promptText(LESSONS[S.prefs.cur - 1]); RT.line = 'daily'; renderRetell(); } }, 'Use today\'s topic'),
      h('button', { class: 'btn ghost', onclick: () => { RT.topic = BASELINES[1].en; RT.line = 'academic'; renderRetell(); } }, 'My research'),
      h('span', { class: 'grow' }),
      seg(['daily', 'academic'], RT.line, v => { RT.line = v; }, v => (v === 'daily' ? 'Daily' : 'Academic')),
      seg(['full', 'short'], RT.plan, v => { RT.plan = v; renderRetell(); }, v => (v === 'full' ? '4/3/2 min' : '2/1.5/1 min')))));
  frag.push(h('div', { class: 'rounds' }, limits.map((lim, i) => {
    const r = RT.rounds[i], cur = i === k, on = recOn && cur;
    return h('div', { class: 'round' + (cur ? ' cur' : '') + (on ? ' live' : '') },
      h('div', { class: 'row' }, h('b', { class: 'grow', text: 'Round ' + (i + 1) }), h('span', { class: 'hint', text: 'Time limit ' + fmt(lim) })),
      cur ? timerView('rt', lim) : null,
      cur ? h('button', { class: 'big-rec' + (on ? ' on' : ''), onclick: () => recordRound(i) }, on ? [recDot(), 'Done'] : [ic('mic'), i ? 'Start round ' + (i + 1) : 'Start']) : null,
      r?.pending ? h('p', { class: 'thinking', text: 'Writing it down and counting…' }) : null,
      r?.error ? h('p', { class: 'err', text: r.error }) : null,
      r?.metrics ? metricsView(r.metrics, i && RT.rounds[0]?.metrics) : null,
      r ? h('audio', { controls: true, preload: 'none', src: r.id ? recAudio(r.id) : r.url }) : null,
      !r && !cur ? h('p', { class: 'hint', text: 'Finish the round before this one' }) : null);
  })));
  if (k === 3 && RT.rounds.every(r => r.metrics)) {
    const a = RT.rounds[0].metrics, c = RT.rounds[2].metrics;
    frag.push(h('div', { class: 'next-cta' }, h('span', { text: 'Round 1 → round 3: speed ' + Math.round(a.wpm) + ' → ' + Math.round(c.wpm) + ' wpm, run length ' + a.mlr + ' → ' + c.mlr + ' words, fillers ' + a.fillers_per100 + ' → ' + c.fillers_per100 + ' per 100 words.' }),
      h('div', { class: 'row' }, h('button', { class: 'btn', onclick: () => { resetRetell(); renderRetell(); } }, 'Same topic again'), h('button', { class: 'btn ghost', onclick: () => { resetRetell(); RT.topic = ''; renderRetell(); } }, 'New topic'))));
  } else if (started && !recOn) frag.push(h('div', { class: 'row' }, h('button', { class: 'btn ghost', onclick: () => { resetRetell(); renderRetell(); } }, 'Give up and start again')));
  const rv = RT.review;
  if (rv) {
    const box = h('div', { class: 'result' }, h('h3', { text: 'Lines from round 3 you could say better' }));
    if (rv.loading) box.append(h('p', { class: 'thinking', text: 'AI is checking round 3…' }));
    else if (rv.error) box.append(h('p', { class: 'err', text: rv.error }), h('button', { class: 'btn ghost', onclick: retellReview }, 'Try again'));
    else {
      if (rv.comment) box.append(h('p', { text: esc(rv.comment) }));
      for (const x of (rv.lines || []).slice(0, 3)) box.append(h('div', { class: 'fix' }, h('s', { text: esc(x.said) }),
        h('div', { class: 'row' }, h('b', { class: 'grow', text: esc(x.better) }), sayBtn(esc(x.better))), x.cue ? h('span', { class: 'hint', text: esc(x.cue) }) : null));
      put(box, gapNotice(rv.cards), errNotice(rv.errKeys));
    }
    frag.push(box);
  }
  const hist = h('div', { class: 'section' });
  frag.push(hist);
  root.replaceChildren(...frag);
  loadRecs().then(() => {
    const sets = {};
    for (const r of RECS.list) if (r.kind === 'r432' && r.meta?.set) (sets[r.meta.set] ||= []).push(r);
    const rows = Object.values(sets).map(rs => rs.sort((x, y) => (x.meta.round || 0) - (y.meta.round || 0))).sort((x, y) => y[0].t - x[0].t).slice(0, 12);
    if (!rows.length) return;
    hist.replaceChildren(h('h2', { text: 'Earlier 4/3/2 sets' }), h('div', { class: 'saved' }, rows.map(rs => h('div', { class: 'saved-item' },
      h('span', { class: 'en', text: rs[0].meta.topic || '' }),
      h('span', { class: 'zh', text: rs[0].date + ' · ' + (rs[0].line === 'academic' ? 'Academic' : 'Daily') + ' · speed ' + rs.map(r => Math.round(r.metrics?.wpm || 0)).join(' → ') + ' wpm' })))));
  });
}

/* ================= SOLO (talk to yourself) ================= */
const SO = { mode: 'nonstop', topic: null, photo: null, take: null };
const SOLO_PHOTO_TOPIC = ['Describe this photo: what is in it, where things are, what is happening, and how it makes you feel.', ''];
const SOLO_DAY_TOPIC = ['Tell me about your day, in order: what you did, what went well, and what was annoying.', ''];
function soloClearTake() { if (SO.take?.url) URL.revokeObjectURL(SO.take.url); SO.take = null; }
function soloClearPhoto() { if (SO.photo) URL.revokeObjectURL(SO.photo); SO.photo = null; }
function soloTopic() {
  if (SO.mode === 'day') return SOLO_DAY_TOPIC;
  if (SO.mode === 'picture' && SO.photo) return SOLO_PHOTO_TOPIC;
  if (!SO.topic) SO.topic = SO.mode === 'picture' ? soloPick(SOLO_SCENES) : soloPick(SOLO_TOPICS);
  return SO.topic;
}
function soloSetTopic(t) { soloClearTake(); SO.topic = t; renderSolo(); }
async function soloReviewTake(t) {
  if (!t || t.reviewBusy) return;
  if (((t.text || '').match(/[A-Za-z][A-Za-z’']*/g) || []).length < 8) { alertBox('Say a bit more (at least 8 words) before you get feedback.'); return; }
  const mode = SO.mode, topic = SO.topic?.[0] || '';
  t.reviewBusy = true; renderSolo();
  try {
    const r = await soloReview(mode, topic, t.text, mode === 'day' ? recentChunks() : [], t.stuck);
    if (r) t.review = r; else alertBox('The AI sent no feedback. Wait a moment and try again.');
    updateBadge();
  } catch (e) { alertBox(e.message); }
  t.reviewBusy = false; renderSolo();
}
function renderSolo() {
  const root = $('#view-solo'); if (root.hidden) return;
  const mode = SO.mode, on = Rec.isOn('so');
  const topic = (SO.topic = soloTopic());
  const chunks = mode === 'day' ? recentChunks() : [];
  const file = h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: e => {
    const f = e.target.files?.[0]; if (!f) return;
    soloClearTake(); soloClearPhoto();
    SO.photo = URL.createObjectURL(f);
    SO.topic = SOLO_PHOTO_TOPIC;
    renderSolo();
  } });
  const tools = h('div', { class: 'row' });
  if (mode === 'nonstop') {
    tools.append(
      h('button', { class: 'btn ghost', disabled: on, onclick: () => soloSetTopic(soloPick(SOLO_TOPICS, topic[0])) }, 'Another topic'),
      h('button', { class: 'btn ghost', disabled: on || !N, onclick: () => { if (N) soloSetTopic([promptText(LESSONS[S.prefs.cur - 1])]); } }, 'Use today\'s topic'));
  } else if (mode === 'picture') {
    tools.append(
      h('button', { class: 'btn ghost', disabled: on, onclick: () => file.click() }, SO.photo ? 'Change photo' : 'Choose a photo'),
      file);
    if (SO.photo) tools.append(h('button', { class: 'btn ghost', disabled: on, onclick: () => { soloClearTake(); soloClearPhoto(); SO.topic = null; renderSolo(); } }, 'No photo'));
    else tools.append(h('button', { class: 'btn ghost', disabled: on, onclick: () => soloSetTopic(soloPick(SOLO_SCENES, topic[0])) }, 'Another one'));
  }
  const card = h('div', { class: 'card solo-card' },
    h('p', { class: 'hint', text: SOLO_MODES[mode].intro }),
    h('div', { class: 'solo-topic' },
      h('div', { class: 'row' }, h('p', { class: 'prompt grow', text: topic[0] }), sayBtn(topic[0], 'Listen to the question'))),
    SO.photo ? h('img', { class: 'solo-photo', src: SO.photo, alt: 'Your photo' }) : null,
    tools);
  if (mode === 'day') {
    card.append(h('div', { class: 'solo-chunk-box' }, h('h3', { class: 'sub-h', text: 'Try to use' }),
      chunks.length ? h('ul', { class: 'solo-chunks' }, chunks.map(c => {
        const used = !!SO.take?.used?.includes(c.en);
        return h('li', { class: used ? 'used' : '' },
          h('span', { class: 'en', text: c.en }), h('span', { class: 'zh', text: cueOf(c) }),
          used ? h('span', { class: 'ok', text: '✓ Used' }) : null);
      })) : h('p', { class: 'hint', text: 'No new phrases in the last 3 days. Talk freely.' })));
  }
  card.append(h('div', { class: 'timer' },
    h('button', { class: 'big-rec' + (on ? ' on' : ''), onclick: () => soloRecord() },
      on ? [recDot(), 'Done'] : [ic('mic'), SO.take ? 'Again' : 'Start']),
    timerView('so', SOLO_MODES[mode].secs)));
  const frag = [
    h('h2', { class: 'page-title', text: 'Talk to Yourself' }),
    h('p', { class: 'intro', text: 'Talk to yourself without notes. All three ways save your recording and count your numbers in Progress.' }),
    h('div', { class: 'row' }, seg(['nonstop', 'picture', 'day'], mode, v => {
      if (Rec.isOn('so')) { renderSolo(); return; }
      stopEverything(); soloClearTake(); soloClearPhoto();
      SO.mode = v; SO.topic = null; renderSolo();
    }, v => SOLO_MODES[v].zh)),
    card];
  const t = SO.take;
  if (t) {
    const box = h('div', { class: 'card solo-card solo-result' });
    if (t.pending) box.append(h('p', { class: 'thinking', text: 'Writing it down and counting…' }));
    if (t.error) box.append(h('p', { class: 'err', text: t.error }));
    if (mode === 'nonstop') {
      const m = t.metrics;
      if (m) box.append(h('div', { class: 'metrics solo-metrics' }, h('div', { class: 'metric-row' },
        h('div', { class: 'metric', title: 'A silence of 2 seconds or more counts as one stop' }, h('b', { text: Math.round(m.stops || 0) }), h('span', { text: 'Stops · times' })),
        h('div', { class: 'metric', title: 'Recording time minus the time spent stopped' }, h('b', { text: Math.round(m.flow_s || 0) }), h('span', { text: 'Non-stop · s' })),
        h('div', { class: 'metric', title: 'Your longest stretch of talking without a stop' }, h('b', { text: Math.round(m.longest_s || 0) }), h('span', { text: 'Longest run · s' })),
        h('div', { class: 'metric', title: 'Filler words in every 100 words' }, h('b', { text: (m.fillers_per100 || 0).toFixed(1) }), h('span', { text: 'Fillers · per 100 words' })))),
        h('p', { class: 'hint', text: 'Stop = a silence of 2 seconds or more. Non-stop seconds = recording time minus the time stopped.' }),
        m.garbled ? h('p', { class: 'err', text: GARBLED_ZH }) : null);
    } else if (t.metrics) box.append(metricsView(t.metrics));
    if (mode === 'day' && Array.isArray(t.used)) box.append(h('p', { class: 'hint', text: 'Used ' + t.used.length + ' of ' + chunks.length + ' phrases' }));
    box.append(h('audio', { controls: true, preload: 'none', src: t.id ? recAudio(t.id) : t.url }));
    if (!t.pending) box.append(t.text ? h('p', { class: 'small' }, wordify(t.metrics?.garbled ? t.text.slice(0, 200) + ' …' : t.text, { mine: true, src: 'Talk to Yourself' })) : h('p', { class: 'hint', text: '(No words recognised)' }));
    if (mode !== 'nonstop') {
      box.append(h('div', { class: 'row' },
        h('button', { class: 'btn', disabled: t.reviewBusy || t.pending || !t.text, onclick: () => soloReviewTake(t) }, t.reviewBusy ? 'Checking…' : 'Get feedback'),
        h('span', { class: 'hint', text: 'About ¥0.003. Mistakes go to the Fix-it List.' })));
      if (t.review) put(box, renderReview(t.review, { x: '', t: SOLO_MODES[mode].zh }), gapNotice(t.review.cards));
    } else if (t.stuck?.length && t.text) {
      // 60-second non-stop gets no content review, but the places it got stuck can still become cards
      box.append(h('div', { class: 'row' },
        h('button', { class: 'btn', disabled: !!t.gapBusy || !!t.cards, onclick: async () => {
          t.gapBusy = true; renderSolo();
          try { t.cards = await soloGapCards(t.text, t.stuck); if (!t.cards.length) alertBox('These pauses look like thinking about what to say, not looking for a word, so no cards were made.'); }
          catch (e) { alertBox(e.message); }
          t.gapBusy = false; renderSolo();
        } }, t.gapBusy ? 'AI is checking…' : 'Make cards from where I got stuck'),
        h('span', { class: 'hint', text: 'Stopped ' + t.stuck.length + (t.stuck.length === 1 ? ' time' : ' times') + ' in the middle of a sentence' })));
      if (t.cards) put(box, gapNotice(t.cards));
    }
    frag.push(box);
  }
  const hist = h('div', { class: 'section solo-hist' });
  frag.push(hist);
  root.replaceChildren(...frag);
  loadRecs().then(() => {
    const recs = soloRecs(mode), rows = recs.slice(-10).reverse(), out = [];
    if (mode === 'nonstop') {
      const tr = soloTrend('nonstop');
      if (tr) {
        out.push(h('h2', { text: '60 seconds non-stop · ' + tr.n + (tr.n === 1 ? ' time' : ' times') }));
        out.push(h('p', { class: 'hint', text: 'First (' + tr.first.date + '): ' + Math.round(tr.first.stops || 0) + ' stops, ' + Math.round(tr.first.flow || 0) + ' s non-stop → Latest (' + tr.last.date + '): ' + Math.round(tr.last.stops || 0) + ' stops, ' + Math.round(tr.last.flow || 0) + ' s non-stop' }));
        if (tr.points.length >= 2) out.push(h('div', { class: 'chart-card' },
          h('div', { class: 'row' }, h('b', { class: 'grow', text: 'Best of each day: non-stop seconds' }), h('span', { class: 'hint', text: 'seconds · higher is better' })),
          lineChart(tr.points.map(p => ({ ...p, y: Math.round(p.y) })), { unit: 's', better: 'up', digits: 0, height: 120 })));
      }
    }
    if (rows.length) {
      out.push(h('h2', { text: 'Earlier: ' + SOLO_MODES[mode].zh }));
      out.push(h('div', { class: 'saved' }, rows.map(r => {
        const m = r.metrics;
        const stat = mode === 'nonstop'
          ? (m ? Math.round(m.stops || 0) + ' stops · ' + Math.round(m.flow_s || 0) + ' s non-stop' : 'No numbers')
          : (m ? Math.round(m.wpm || 0) + ' wpm' : 'No numbers');
        return h('div', { class: 'rec-item' },
          h('div', { class: 'row' }, h('span', { class: 'hint', text: r.date }), h('b', { class: 'grow', text: r.meta?.topic || SOLO_MODES[mode].zh })),
          h('p', { class: 'small muted', text: stat }),
          h('details', {}, h('summary', { text: 'Listen' }), h('audio', { controls: true, preload: 'none', src: recAudio(r.id) })));
      })));
    } else if (!out.length) out.push(h('p', { class: 'hint', text: 'No Talk to Yourself recordings yet.' }));
    hist.replaceChildren(...out);
  });
}
async function soloRecord() {
  if (Rec.isOn('so')) { Rec.stop(); return; }
  const mode = SO.mode, topic = SO.topic?.[0] || '', photo = !!SO.photo;
  const blob = await timedRec('so', SOLO_MODES[mode].secs, renderSolo);
  if (!blob) { renderSolo(); return; }
  if (SO.take?.url) URL.revokeObjectURL(SO.take.url);
  const take = SO.take = { pending: true, url: URL.createObjectURL(blob) };
  markDay('so');
  renderSolo();
  try {
    const j = await sttFull(blob, '', { kind: 'solo', line: 'daily', meta: { mode, topic: topic.slice(0, 300), photo } });
    take.id = j.id; take.text = j.text; take.metrics = j.metrics; take.stuck = j.stuck || [];
    if (mode === 'day') take.used = soloUsed(recentChunks(), j.text);
  } catch (e) { take.error = e.message; }
  take.pending = false; renderSolo();
}

/* ================= PROGRESS ================= */
const PG = { line: 'daily', all: false, show: 20 };
const BL = {};
function curvePoints(line, key) {
  const by = {};
  for (const r of RECS.list) if (r.line === line && inCurve(r)) (by[r.date] ||= []).push(r.metrics[key]);
  return Object.keys(by).sort().map(d => {
    const v = by[d].sort((a, b) => a - b), n = v.length;
    return { x: d, y: n % 2 ? v[(n - 1) / 2] : (v[n / 2 - 1] + v[n / 2]) / 2, label: 'Median of ' + n + (n === 1 ? ' recording' : ' recordings') };
  });
}
async function recordBaseline(b) {
  const st = BL[b.id];
  const blob = await timedRec('bl-' + b.id, b.secs, renderProgress);
  if (!blob) { renderProgress(); return; }
  st.busy = true; renderProgress();
  try {
    const j = await sttFull(blob, '', { kind: 'baseline', line: b.line, meta: { bid: b.id, prompt: b.en } });
    markDay('bl'); await loadRecs(); st.pick = j.id;
  } catch (e) { alertBox(e.message); }
  st.busy = false; renderProgress();
}
function recCol(r, label, base) {
  return h('div', { class: 'ab-col' },
    h('div', { class: 'row' }, h('b', { class: 'grow', text: label }), h('span', { class: 'hint', text: r.date })),
    h('audio', { controls: true, preload: 'none', src: recAudio(r.id) }),
    metricsView(r.metrics, base),
    h('details', {}, h('summary', { text: 'Show text' }), h('p', { class: 'small' }, r.text ? wordify(r.text, { mine: true, src: KIND_ZH[r.kind] || '' }) : '(No words recognised)')));
}
function baselineCard(b) {
  const rs = baseRecs(b), st = BL[b.id] || (BL[b.id] = { busy: false, pick: null }), owner = 'bl-' + b.id, on = Rec.isOn(owner), due = baseDue(b);
  const first = rs[0], other = rs.find(r => r.id === st.pick && r !== first) || (rs.length > 1 ? rs[rs.length - 1] : null);
  const box = h('div', { class: 'base-card' + (due ? ' due' : '') },
    h('div', { class: 'row' }, h('h3', { class: 'grow', text: b.title }),
      h('span', { class: 'tag' + (due ? ' lamp' : ' good'), text: !rs.length ? 'Not recorded yet' : due ? 'Due this month' : 'Next ' + ymd(new Date(rs[rs.length - 1].t + BASE_EVERY * 864e5)) })),
    h('div', { class: 'row' }, h('p', { class: 'prompt grow', text: b.en }), sayBtn(b.en, 'Listen to the question')),
    h('div', { class: 'timer' },
      h('button', { class: 'big-rec' + (on ? ' on' : ''), disabled: st.busy, onclick: () => recordBaseline(b) }, on ? [recDot(), 'Done'] : [ic('mic'), 'Record #' + (rs.length + 1)]),
      timerView(owner, b.secs)),
    st.busy ? h('p', { class: 'thinking', text: 'Writing it down and counting…' }) : null);
  if (!first) box.append(h('p', { class: 'hint', text: 'The question and the time never change. Record once a month. It stops at 1 minute. Your first recording is your starting point.' }));
  else if (!other) box.append(h('div', { class: 'ab one' }, recCol(first, 'First', null)), h('p', { class: 'hint', text: 'Record again next month. The first and the latest will sit side by side so you can hear the difference.' }));
  else {
    box.append(h('div', { class: 'ab' }, recCol(first, 'First', null), recCol(other, '#' + (rs.indexOf(other) + 1), first.metrics)));
    if (rs.length > 2) box.append(h('label', { class: 'row small muted' }, 'Compare with', h('select', { onchange: e => { st.pick = e.target.value; renderProgress(); } },
      rs.slice(1).map((r, i) => h('option', { value: r.id, selected: r === other }, '#' + (i + 2) + ' · ' + r.date)))));
    box.append(h('p', { class: 'hint', text: 'The more you record the same question, the more familiar it gets, and some of the change comes from that. Recording once a month keeps this small.' }));
  }
  return box;
}
const recTopic = r => enOnly(r.meta?.prompt) || enOnly(r.meta?.topic) || enOnly(r.meta?.ref) || enOnly(r.meta?.src); // older records may hold Chinese: never shown
async function renderProgress() {
  const root = $('#view-progress'); if (root.hidden) return;
  await loadRecs();
  if (root.hidden) return;
  const frag = [h('h2', { class: 'page-title', text: 'Progress' }),
    h('p', { class: 'intro', text: 'Here are your recordings and the numbers worked out from them. There are no scores or levels. The numbers come from word timings, and one recording can vary, so look at the trend.' }),
    progressWordsSection(), evidenceSection(RECS.list)];
  frag.push(h('div', { class: 'section' }, h('h2', { text: 'Baseline recordings: first vs now' }), BASELINES.map(baselineCard)));

  const curve = h('div', { class: 'section' }, h('div', { class: 'row' }, h('h2', { class: 'grow', text: 'Fluency curves' }),
    seg(['daily', 'academic'], PG.line, v => { PG.line = v; renderProgress(); }, v => (v === 'daily' ? 'Daily' : 'Academic'))));
  const nIn = RECS.list.filter(r => r.line === PG.line && inCurve(r)).length;
  curve.append(h('p', { class: 'hint', text: 'Each point is the median of that day\'s free-speaking recordings (Speaking, Baseline, round 1 of 4/3/2, Talk to Yourself; at least 20 words each). This line has ' + nIn + (nIn === 1 ? ' recording.' : ' recordings.') }));
  const charts = h('div', { class: 'charts' });
  for (const x of METRICS) {
    const pts = curvePoints(PG.line, x.k);
    charts.append(h('div', { class: 'chart-card' },
      h('div', { class: 'row' }, h('b', { class: 'grow', text: x.zh }), h('span', { class: 'hint', text: x.unit + ' · ' + (x.better === 'up' ? 'higher is better' : 'lower is better') })),
      lineChart(pts.map(p => ({ ...p, y: +p.y.toFixed(x.digits) })), { unit: x.unit, better: x.better, digits: x.digits, height: 150 }),
      h('p', { class: 'hint', text: x.tip })));
  }
  curve.append(charts);
  if (curvePoints(PG.line, 'wpm').length < 2) curve.append(h('p', { class: 'hint', text: 'You need recordings on at least two days to see a trend. Changes in speed usually show up within 1 to 3 weeks.' }));
  frag.push(curve);

  const all = RECS.list.filter(r => PG.all || CURVE_KINDS.includes(r.kind) || r.kind === 'chat');
  const list = h('div', { class: 'saved' }, all.slice(0, PG.show).map(r => {
    const d = new Date(r.t), m = r.metrics;
    return h('div', { class: 'rec-item' },
      h('div', { class: 'row' }, h('b', { text: KIND_ZH[r.kind] || r.kind }), h('span', { class: 'tag', text: r.line === 'academic' ? 'Academic' : 'Daily' }),
        h('span', { class: 'hint grow', text: r.date + ' ' + z2(d.getHours()) + ':' + z2(d.getMinutes()) + ' · ' + Math.round(r.duration) + ' s' + (m?.reliable ? ' · ' + Math.round(m.wpm) + ' wpm' : '') })),
      recTopic(r) ? h('p', { class: 'small muted', text: recTopic(r) }) : null,
      h('details', {}, h('summary', { text: 'Listen and read' }), h('audio', { controls: true, preload: 'none', src: recAudio(r.id) }), h('p', { class: 'small' }, r.text ? wordify(r.text, { mine: true, src: KIND_ZH[r.kind] || '' }) : '(No words recognised)'), metricsView(m)));
  }));
  if (!all.length) list.append(h('p', { class: 'hint', text: 'No recordings yet. Recordings from Speaking, 4/3/2 Retell, Baseline and AI Chat are saved here.' }));
  frag.push(h('div', { class: 'section' }, h('div', { class: 'row' }, h('h2', { class: 'grow', text: 'Recordings · ' + all.length }),
    h('label', { class: 'row small muted' }, h('input', { type: 'checkbox', checked: PG.all, onchange: e => { PG.all = e.target.checked; PG.show = 20; renderProgress(); } }), 'Also show short recordings from shadowing, phrases and review')),
    list, all.length > PG.show ? h('button', { class: 'btn ghost', onclick: () => { PG.show += 40; renderProgress(); } }, 'Show 40 more') : null));

  const weeks = 20, end = new Date(), start = new Date(); start.setDate(end.getDate() - ((end.getDay() + 6) % 7) - (weeks - 1) * 7);
  const heat = h('div', { class: 'heat', role: 'img', 'aria-label': 'Last ' + weeks + ' weeks' });
  for (let i = 0; i < weeks * 7; i++) { const d = new Date(start); d.setDate(start.getDate() + i); const k = ymd(d); heat.append(h('i', { class: d > end ? 'future' : 'l' + level(k), title: k })); }
  const srsN = Object.keys(S.srs).length, mature = Object.values(S.srs).filter(v => v.ivl >= 21).length;
  frag.push(h('div', { class: 'section' }, h('h2', { text: 'Practice habit' }),
    h('p', { class: 'hint', text: 'The calendar only reminds you to come every day. It does not show progress. You have practised on ' + Object.keys(S.days).filter(active).length + ' days and finished ' + lessonsDone() + ' / ' + N + ' lessons. You have ' + srsN + ' phrases, and ' + mature + ' of them are now reviewed less than once every 3 weeks.' }),
    h('div', { class: 'heat-wrap' }, heat)));
  const y = window.scrollY; root.replaceChildren(...frag); window.scrollTo(0, y);
}

/* ================= SETTINGS ================= */
async function renderSettings() {
  const root = $('#view-settings'); if (root.hidden) return;
  try { CFG = await api('/api/config'); STATUS = await api('/api/status'); } catch (e) { root.replaceChildren(h('p', { class: 'err', text: e.message })); return; }
  const frag = [h('h2', { class: 'page-title', text: 'Settings' }), settingsLearning(STATUS)];
  const U = await api('/api/usage').catch(() => null);
  if (U) {
    const tok = n => n.toLocaleString('en-US');
    frag.push(h('div', { class: 'prov' }, h('h3', { text: 'AI spend this month (' + U.month + ')' }),
      h('div', { class: 'usage-total' }, h('b', { text: '¥' + U.total.toFixed(2) }), h('span', { class: 'hint', text: U.models.reduce((a, m) => a + m.calls, 0) + ' calls' })),
      U.models.length ? h('div', {}, U.models.map(m => h('div', { class: 'usage-row' },
        h('span', { class: 'grow', text: m.provider + ' · ' + m.model }),
        h('span', { class: 'hint', text: m.calls + ' calls · input ' + tok(m.in) + ' · output ' + tok(m.out) + ' tokens' }),
        h('b', { text: m.unpriced === m.calls ? 'Unknown' : '¥' + m.cost.toFixed(2) })))) : null,
      h('p', { class: 'hint', text: 'An estimate from the official prices. DeepSeek charges double at peak hours (weekdays 9:00–12:00 and 14:00–18:00) and half price at other times. Your provider\'s bill is the real amount. Speech recognition on this computer is free.' })));
  }
  const tp = h('select', { id: 'textProv', onchange: async e => { CFG = await post('/api/config', { text_provider: e.target.value }); STATUS = await api('/api/status'); } },
    ['deepseek', 'glm'].map(k => h('option', { value: k, selected: CFG.text_provider === k }, CFG.providers[k].label)));
  frag.push(h('div', { class: 'prov' }, h('h3', { text: 'Which model for text tasks' }), h('label', {}, 'Explanations, feedback, chat', tp)));
  for (const k of ['deepseek', 'glm', 'omni']) {
    const p = CFG.providers[k];
    const url = h('input', { value: p.base_url, id: k + '-url' }), model = h('input', { value: p.model, id: k + '-model', list: k + '-models', placeholder: 'Model name' }),
      key = h('input', { type: 'password', id: k + '-key', placeholder: p.has_key ? 'Saved (' + p.api_key + '). Type a new one to replace it.' : 'Paste your API key', autocomplete: 'off' });
    const dl = h('datalist', { id: k + '-models' });
    const msg = h('p', { class: 'hint' });
    const saveIt = async () => { CFG = await post('/api/config', { providers: { [k]: { base_url: url.value, model: model.value, api_key: key.value } } }); key.value = ''; STATUS = await api('/api/status'); };
    frag.push(h('div', { class: 'prov' },
      h('h3', {}, h('span', { class: p.has_key && p.model ? 'ok-dot' : 'no-dot' }), p.label),
      k === 'omni' ? h('p', { class: 'hint', text: 'Used to listen to your recordings and check your pronunciation. Create an API key after you turn on Alibaba Cloud Bailian. We suggest the model qwen3.8-omni-flash. If the address gives an error, use the address of your workspace from the Bailian console.' }) : null,
      k === 'deepseek' && p.model === 'deepseek-chat' ? h('p', { class: 'hint warn', text: 'DeepSeek no longer offers deepseek-chat. Tap Get model list, choose deepseek-flash as the model, then tap Save.' }) : null,
      k === 'glm' ? h('p', { class: 'hint', text: 'Enter a model name you can use on the Zhipu platform. You can save the key first, then tap Get model list to pick one.' }) : null,
      h('label', {}, 'Address', url), h('label', {}, 'Model', model, dl), h('label', {}, 'API key (kept only in config.json on this computer)', key),
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', onclick: async () => { try { await saveIt(); msg.textContent = 'Saved.'; renderSettings(); } catch (e) { msg.textContent = e.message; } } }, 'Save'),
        h('button', { class: 'btn', onclick: async () => { msg.textContent = 'Testing…'; try { await saveIt(); const r = await post('/api/config/test', { provider: k }); msg.textContent = 'Connected. The model said: ' + r.reply; } catch (e) { msg.textContent = e.message; } } }, 'Test connection'),
        h('button', { class: 'btn ghost', onclick: async () => { msg.textContent = 'Loading…'; try { await saveIt(); const r = await post('/api/config/models', { provider: k }); dl.replaceChildren(...r.models.map(m => h('option', { value: m }))); msg.textContent = r.models.length + ' models found. Tap the model box to choose one.'; } catch (e) { msg.textContent = e.message; } } }, 'Get model list')),
      msg));
  }
  // whisper / transcripts
  const pct = STATUS.lessons ? Math.round(STATUS.ielts_transcribed / STATUS.lessons * 100) : 0;
  frag.push(h('div', { class: 'prov' }, h('h3', { text: 'Subtitles made on this computer' }),
    h('p', { class: 'hint', text: 'IELTSCast subtitles ready: ' + STATUS.ielts_transcribed + ' / ' + STATUS.lessons + '. ' + STATUS.queue + ' more in the queue.' + (STATUS.whisper?.error ? ' Latest error: ' + STATUS.whisper.error : '') }),
    h('div', { class: 'progress' }, h('i', { style: 'width:' + pct + '%' })),
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: async () => { const r = await post('/api/transcribe_all', {}); alertBox(r.queued + ' files added. They are made slowly in the background.'); renderSettings(); } }, 'Make subtitles for all lessons'))));
  // speech recognition engine
  const sttMsg = h('p', { class: 'hint' });
  const dsKey = !!CFG.providers.deepseek?.has_key;
  const sttSwitch = seg(['local', 'deepseek'], CFG.stt_engine === 'deepseek' ? 'deepseek' : 'local', async v => {
    try {
      CFG = await post('/api/config', { stt_engine: v });
      STATUS = await api('/api/status');
      renderSettings();
    } catch (e) { sttMsg.textContent = e.message; }
  }, v => (v === 'local' ? 'On this computer' : 'DeepSeek (faster)'));
  if (!dsKey) {
    const dsBtn = $$('button', sttSwitch)[1];
    if (dsBtn) { dsBtn.disabled = true; dsBtn.style.opacity = '.45'; dsBtn.style.cursor = 'not-allowed'; }
    sttMsg.textContent = 'There is no DeepSeek key yet. Add and save it in the DeepSeek box above to use cloud recognition.';
  }
  frag.push(h('div', { class: 'prov' }, h('h3', { text: 'Speech recognition' }),
    h('label', { class: 'row' }, sttSwitch),
    h('p', { class: 'hint', text: 'DeepSeek takes about 1 to 2 seconds per sentence and keeps your mistakes as you said them. It uses the DeepSeek key above and costs about ¥0.4 per hour of recording. When it is on, short recordings (except shadowing) are sent to DeepSeek. Timed talks, baseline recordings and shadowing are still recognised on this computer.' }),
    sttMsg));
  // voice
  const tts = CFG.providers.tts || {};
  const tv = await api('/api/tts/voices').catch(() => null);
  const ttsVoices = tv?.voices?.length ? tv.voices : [{ id: tts.voice || 'Ava_v3.1', label: 'American woman' }];
  const ttsMsg = h('p', { class: 'hint' });
  if (tts.on && !STATUS.tts?.on) ttsMsg.textContent = 'There is no working Bailian key yet, so system voices are used for now.';
  const ttsSwitch = seg(['system', 'bailian'], tts.on ? 'bailian' : 'system', async v => {
    try {
      CFG = await post('/api/config', { providers: { tts: { on: v === 'bailian' } } });
      STATUS = await api('/api/status');
      renderSettings();
    } catch (e) { ttsMsg.textContent = e.message; }
  }, v => (v === 'system' ? 'System voice' : 'Bailian voice'));
  const ttsSel = h('select', { id: 'ttsVoice', disabled: !tts.on, onchange: async e => {
    try {
      CFG = await post('/api/config', { providers: { tts: { voice: e.target.value } } });
      STATUS = await api('/api/status'); ttsMsg.textContent = 'Saved.';
    } catch (err) { ttsMsg.textContent = err.message; }
  } }, ttsVoices.map(v => h('option', { value: v.id, selected: v.id === (tts.voice || 'Ava_v3.1') }, v.label)));
  const vsel = h('select', { id: 'voiceSel', onchange: e => { S.prefs.voice = e.target.value; save(); } }, h('option', { value: '' }, 'Choose automatically'), VOICES.map(v => h('option', { value: v.voiceURI, selected: v.voiceURI === S.prefs.voice }, voiceName(v) + ' (' + v.lang + ')')));
  const rv = h('span', { class: 'mono', text: S.prefs.ttsRate.toFixed(2) + '×' });
  frag.push(h('div', { class: 'prov' }, h('h3', { text: 'Voices' }),
    h('label', { class: 'row' }, ttsSwitch),
    h('label', {}, 'Bailian voice', ttsSel),
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: e => say("I'd like a coffee, please. Is that for here or to go?", e.currentTarget) }, ic('speak'), 'Try it')),
    h('p', { class: 'hint', text: 'When it is on, it uses your Bailian key and costs about ¥1 per 10,000 characters. Fixed sentences go online only the first time.' }),
    h('label', {}, 'System voice (used when Bailian is off)', vsel),
    h('label', {}, h('span', {}, 'Speaking speed ', rv), h('input', { type: 'range', min: 0.6, max: 1.2, step: 0.05, value: S.prefs.ttsRate, oninput: e => { S.prefs.ttsRate = +e.target.value; rv.textContent = (+e.target.value).toFixed(2) + '×'; }, onchange: save })),
    h('p', { class: 'hint', text: 'For a more natural system voice: open System Settings > Accessibility > Spoken Content > System Voice > Manage Voices, download an English voice such as Ava (Premium) or Zoe (Premium), then choose it here.' }),
    ttsMsg));
  root.replaceChildren(...frag);
}

/* ================= boot ================= */
(async function boot() {
  try {
    const [ls, st] = await Promise.all([api('/api/lessons'), api('/api/status')]);
    LESSONS = ls.lessons; N = LESSONS.length; STATUS = st;
    await Promise.all([
      api('/api/state').then(d => { for (const k of ['days', 'lessons', 'srs', 'cards', 'errs', 'pron', 'shadow', 'repairs', 'chatTasks', 'rb', 'words', 'wmeta', 'profile', 'dict', 'redo']) if (d[k]) S[k] = d[k]; Object.assign(S.prefs, d.prefs || {}); stateLoaded = true; })
        .catch(e => alertBox('Could not load your earlier progress (' + e.message + '). This session will not be saved. Press ⌘R to reload.')),
      loadRecs()]);
  } catch (e) { $('#view-today').replaceChildren(h('p', { class: 'err', text: e.message })); return; }
  // 新课程和定位题库先载入完，再画顶栏和「今天」页。
  try { await Promise.all([COURSE_READY, PLACEMENT_READY]); } catch {}
  if (!S.prefs.cur || S.prefs.cur > N) S.prefs.cur = 1;
  CHAT.lesson = S.prefs.cur;
  renderHeader(); updateBadge(); updateWordBadge();
  setTab((location.hash || '#today').slice(1));
  setInterval(() => { updateBadge(); updateWordBadge(); }, 60000);
})();
