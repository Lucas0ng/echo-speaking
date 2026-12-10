'use strict';
/* 回声 · Rebirth 第 1 期：课程骨架
   载入 static/course.json，把「今天」页画成五段一节的课程：回忆 → 声音 → 新句 → 用 → 快。
   这里只做新课程；旧的雅思三步课程仍在 app.js 的 renderToday 里，由「雅思跟读」页使用。
   进度只在 S.rb 里读写，不碰 S.prefs.cur / S.lessons / S.cards。 */

let COURSE = null;
let COURSE_ERROR = '';
const COURSE_READY = (async () => {
  try {
    const res = await fetch('course.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error('Could not load course.json (' + res.status + ')');
    const data = await res.json();
    if (!data || !Array.isArray(data.units)) throw new Error('course.json has no units list');
    COURSE = data;
    return COURSE;
  } catch (e) {
    COURSE = null;
    COURSE_ERROR = e.message || String(e);
    return null;
  }
})();

/* 五段的顺序、预算和显示名。预算按规格固定，单位秒。 */
const RB_SEGS = [
  { id: 'recall', name: 'Recall', mins: 4, secs: 240 },
  { id: 'sound', name: 'Sound', mins: 3, secs: 180 },
  { id: 'pattern', name: 'New sentences', mins: 6, secs: 360 },
  { id: 'use', name: 'Use it', mins: 9, secs: 540 },
  { id: 'fast', name: 'Fast', mins: 3, secs: 180 },
];
const RB_GRADE = { 3: 'Instant · 3', 2: 'Got it · 2', 1: 'Slow · 1', 0: 'Forgot · 0' };
/* 开口快到什么程度算「3 分」：录音开始后 2.5 秒内出声（沿用 autoGrade 的判法）。 */
const RB_FAST_ONSET = 2.5;

/* 只放在内存里的进行状态；S.rb.cur 只负责刷新后回到这一段的开头。 */
const RB = {
  unit: null, seg: null, idx: 0, pass: 0, elapsed: 0, timeUp: false,
  busy: false, busyLabel: '', doneSegs: [], cards: [], items: [], result: null,
  finished: null, recallOnly: false, recallSkipped: false, use: null, fast: null, fastPrev: null,
  fastError: '', fastOwner: '', spoken: 0, lastTick: 0, started: false,
};

/* ================= 进度 S.rb ================= */
function rbNorm() {
  if (!S.rb || typeof S.rb !== 'object' || Array.isArray(S.rb)) S.rb = { n: 0, unit: 0, log: [], cur: null };
  const r = S.rb;
  r.n = Number.isFinite(+r.n) && +r.n >= 0 ? Math.floor(+r.n) : 0;
  r.unit = Number.isFinite(+r.unit) && +r.unit >= 0 ? Math.floor(+r.unit) : 0;
  r.log = Array.isArray(r.log) ? r.log : [];
  r.cur = r.cur && typeof r.cur === 'object' ? r.cur : null;
  return r;
}
const rbUnits = () => (COURSE && Array.isArray(COURSE.units) ? COURSE.units : []);
const rbSegInfo = id => RB_SEGS.find(s => s.id === id) || RB_SEGS[0];
const rbLeft = () => Math.max(0, (Number(COURSE?.total) || 0) - rbNorm().n);
const rbToMilestone = () => {
  const m = Math.max(1, Number(COURSE?.milestone) || 1);
  return m - (rbNorm().n % m);
};
function rbTodaySecs() {
  const d = today();
  const fromLog = rbNorm().log
    .filter(x => x && x.date === d)
    .reduce((a, x) => a + (Number(x.secs) || 0), 0);
  return Math.round(fromLog + (RB.finished ? 0 : RB.spoken));
}
function rbLastLogWpm() {
  const rows = rbNorm().log.filter(x => x && Number.isFinite(+x.wpm));
  return rows.length ? Math.round(+rows[rows.length - 1].wpm) : null;
}
function rbMetricsLine(m) {
  if (!m) return '';
  const bits = [];
  if (Number.isFinite(+m.wpm)) bits.push('Speed ' + Math.round(+m.wpm) + ' wpm');
  if (Number.isFinite(+m.fillers_per100)) bits.push('Fillers ' + (+m.fillers_per100).toFixed(1) + ' per 100 words');
  if (Number.isFinite(+m.mlr)) bits.push('Run length ' + (+m.mlr).toFixed(1) + ' words');
  return bits.join(' · ');
}

/* ================= 段与一节的推进 ================= */
function rbPatternItems(unit) {
  const sents = (unit?.pattern?.sentences || []).map((x, i) => ({ kind: 'sentence', i, ...x }));
  const swaps = (unit?.pattern?.swaps || []).map((x, i) => ({ kind: 'swap', i, ...x }));
  return [...sents, ...swaps];
}

function rbBeginSeg(id, unit) {
  RB.seg = id;
  RB.elapsed = 0;
  RB.timeUp = false;
  RB.busy = false;
  RB.busyLabel = '';
  RB.idx = 0;
  RB.pass = 0;
  RB.result = null;
  RB.lastTick = Date.now();
  RB.doneSegs = RB_SEGS.slice(0, Math.max(0, RB_SEGS.findIndex(x => x.id === id))).map(x => x.id);
  RB.cards = [];
  RB.items = [];
  RB.fastError = '';
  if (id === 'recall') RB.cards = dueList().slice(0, 8).map(([cid, card]) => ({ id: cid, card }));
  if (id === 'sound') RB.items = (unit?.sound?.items || []).slice();
  if (id === 'pattern') RB.items = rbPatternItems(unit);
  if (id === 'use') rbInitUse(unit);
  if (id === 'fast') rbInitFast(unit);
  if (!RB.recallOnly) {
    rbNorm().cur = { unit: rbNorm().unit, seg: id, date: today() };
    save();
  }
}

function rbResetForUnit(idx) {
  RB.unit = idx;
  RB.started = false;
  RB.seg = null;
  RB.finished = null;
  RB.recallOnly = false;
  RB.recallSkipped = false;
  RB.idx = 0;
  RB.pass = 0;
  RB.result = null;
  RB.elapsed = 0;
  RB.timeUp = false;
  RB.busy = false;
  RB.busyLabel = '';
  RB.doneSegs = [];
  RB.cards = [];
  RB.items = [];
  RB.use = null;
  RB.fast = null;
  RB.fastPrev = null;
  RB.fastError = '';
  RB.spoken = 0;
}

function rbEnsureSeg(unit) {
  if (RB.seg) return;
  const r = rbNorm();
  const cur = r.cur;
  let id = cur && Number(cur.unit) === r.unit && RB_SEGS.some(x => x.id === cur.seg) ? cur.seg : 'recall';
  /* 没有到期卡时不占回忆段的时间，直接进声音段。 */
  if (id === 'recall' && dueList().length === 0) {
    RB.doneSegs = ['recall'];
    RB.recallSkipped = true;
    id = 'sound';
  }
  rbBeginSeg(id, unit);
}

function rbAdvanceSeg() {
  if (RB.recallOnly) { rbFinishRecallOnly(); return; }
  const i = RB_SEGS.findIndex(x => x.id === RB.seg);
  if (i < 0 || i >= RB_SEGS.length - 1) { rbCompleteLesson(); return; }
  const unit = rbUnits()[rbNorm().unit];
  RB.doneSegs = RB_SEGS.slice(0, i + 1).map(x => x.id);
  rbBeginSeg(RB_SEGS[i + 1].id, unit);
  renderCourse();
  window.scrollTo({ top: 0 });
}

function rbAfterItem(total) {
  if (RB.timeUp) { rbAdvanceSeg(); return; }
  if (RB.idx + 1 >= total) { rbAdvanceSeg(); return; }
  RB.idx += 1;
  RB.pass = 0;
  RB.result = null;
  renderCourse();
}

function rbAdvanceLabel(normal) {
  if (RB.timeUp) return RB.recallOnly ? 'Time is up · Finish recall' : 'Time is up · Next part';
  return normal;
}

function rbFinishRecallOnly() {
  RB.finished = { mode: 'recall' };
  RB.recallOnly = false;
  renderCourse();
  window.scrollTo({ top: 0 });
}

function rbStartRecallOnly() {
  RB.finished = null;
  RB.recallOnly = true;
  RB.recallSkipped = false;
  RB.unit = null;
  RB.seg = null;
  RB.idx = 0;
  RB.pass = 0;
  RB.result = null;
  RB.spoken = 0;
  RB.busy = false;
  RB.busyLabel = '';
  rbBeginSeg('recall', null);
  renderCourse();
  window.scrollTo({ top: 0 });
}

function rbStartNext() {
  RB.finished = null;
  RB.recallOnly = false;
  RB.recallSkipped = false;
  RB.seg = null;
  RB.unit = null;
  RB.idx = 0;
  RB.pass = 0;
  RB.result = null;
  RB.elapsed = 0;
  RB.timeUp = false;
  RB.busy = false;
  RB.busyLabel = '';
  RB.doneSegs = [];
  RB.cards = [];
  RB.items = [];
  RB.use = null;
  RB.fast = null;
  RB.fastPrev = null;
  RB.fastError = '';
  RB.spoken = 0;
  rbNorm().cur = null;
  save();
  renderCourse();
  window.scrollTo({ top: 0 });
}

function rbCompleteLesson() {
  if (RB.finished) return;
  const unit = rbUnits()[rbNorm().unit];
  if (!unit) { renderCourse(); return; }
  const secs = Math.round(RB.spoken);
  const hits = RB.use ? RB.use.n : 0;
  const wpm = RB.fast && RB.fast.m && Number.isFinite(+RB.fast.m.wpm) ? Math.round(+RB.fast.m.wpm) : null;
  rbNorm().n += 1;
  rbNorm().unit += 1;
  rbNorm().cur = null;
  rbNorm().log.push({ t: Date.now(), date: today(), unit: unit.id, secs, hits, wpm });
  addPatternCard(unit);
  const todaySecs = rbNorm().log
    .filter(x => x && x.date === today())
    .reduce((a, x) => a + (Number(x.secs) || 0), 0);
  RB.finished = {
    mode: 'lesson', unit, secs, hits, wpm, n: rbNorm().n,
    left: rbLeft(), toMilestone: rbToMilestone(), today: Math.round(todaySecs),
  };
  RB.spoken = 0;
  RB.unit = null;
  save();
  markDay('rb');
  renderCourse();
  window.scrollTo({ top: 0 });
}

/* ================= 计时 ================= */
function rbVisible() {
  try { return TAB === 'today' && !document.hidden && !$('#view-today').hidden; }
  catch { return false; }
}
function rbPaintTimer() {
  if (!RB.seg || RB.finished) return;
  const info = rbSegInfo(RB.seg);
  const rem = Math.max(0, info.secs - RB.elapsed);
  const clock = $('#rbClock');
  if (clock) clock.textContent = fmt(rem);
  const bar = $('#rbBar');
  if (bar) bar.style.width = Math.min(100, RB.elapsed / info.secs * 100) + '%';
  const box = $('#rbTimer');
  if (box) {
    box.classList.toggle('is-over', RB.timeUp);
    box.classList.toggle('is-busy', RB.busy);
  }
  const label = $('#rbTimerLabel');
  if (label) {
    label.textContent = RB.busy ? (RB.busyLabel || 'Timer paused')
      : RB.timeUp ? 'Time is up · Finish this one, then move on'
        : info.name + ' · ' + info.mins + ' min';
  }
  const sb = $('.rb-stage.is-current .rb-stage-bar');
  if (sb) sb.style.width = Math.min(100, RB.elapsed / info.secs * 100) + '%';
}
setInterval(() => {
  if (!RB.seg || RB.finished || !COURSE) return;
  const now = Date.now();
  const dt = Math.min(2, Math.max(0, (now - (RB.lastTick || now)) / 1000));
  RB.lastTick = now;
  if (!rbVisible()) return;
  if (RB.busy) { rbPaintTimer(); return; }
  const info = rbSegInfo(RB.seg);
  if (RB.elapsed < info.secs) {
    RB.elapsed = Math.min(info.secs, RB.elapsed + dt);
    if (RB.elapsed >= info.secs && !RB.timeUp) { RB.timeUp = true; renderCourse(); }
  }
  rbPaintTimer();
}, 500);

/* ================= 小部件 ================= */
function rbBusy(text = RB.busyLabel || 'Working…') {
  return h('p', { class: 'notice rb-busy', text });
}
function rbGuard(fn) {
  return async blob => {
    try { await fn(blob); }
    catch (e) {
      RB.busy = false;
      RB.busyLabel = '';
      alertBox('Something went wrong: ' + (e?.message || e));
      renderCourse();
    }
  };
}
async function rbStt(blob, ref, meta) {
  RB.busy = true;
  RB.busyLabel = 'Listening…';
  renderCourse();
  try {
    const j = await sttFull(blob, ref || '', { kind: 'course', line: 'daily', meta });
    RB.spoken += Number(j.duration) || 0;
    return j;
  } finally {
    RB.busy = false;
    RB.busyLabel = '';
  }
}
function rbLink(link) {
  if (!link?.url) return null;
  return h('p', { class: 'hint' }, h('span', { text: 'See also: ' }), h('a', { href: link.url, target: '_blank', rel: 'noopener' }, link.label || link.url));
}
/* Notes are short lines; **phrase** marks the words to look at first. */
function rbNote(text) {
  if (!text) return null;
  return h('div', { class: 'rb-note' }, String(text).split('\n').filter(x => x.trim()).map(line =>
    h('p', null, ...line.split('**').map((part, i) => (i % 2 ? h('b', { text: part }) : part)))));
}
/* English the learner may look into: every word opens the dictionary card, and the Break down button shows the sentence analysis
   (the same two tools as the shadowing page). Analyses are kept per sentence for the session. */
const RB_ANA = {};
function rbAnaBtn(sentence) {
  const a = RB_ANA[sentence];
  return h('button', { class: 'btn ghost', disabled: a?.busy || null, onclick: async () => {
    if (a && !a.busy && !a.error) { a.open = !a.open; renderCourse(); return; } // a failed analysis is asked again, not just hidden
    const st = RB_ANA[sentence] = { busy: true, open: true };
    RB.busy = true; RB.busyLabel = 'Breaking down…'; renderCourse();
    try { st.item = (await analyzeSentences([sentence]))[0]; } catch (e) { st.error = e?.message || String(e); }
    st.busy = false; RB.busy = false; RB.busyLabel = ''; renderCourse();
  } }, a?.busy ? 'Breaking down…' : a?.error ? 'Try again' : a?.open ? 'Hide breakdown' : 'Break down');
}
function rbAnaView(sentence) {
  const a = RB_ANA[sentence];
  if (!a || a.busy || !a.open) return null;
  return a.error ? h('p', { class: 'err', text: a.error }) : analysisView(a.item, { mine: false, src: 'Rebirth ' + (rbUnits()[rbNorm().unit]?.id || '') });
}
function rbEn(text) {
  return [h('p', { class: 'rb-en' }, wordify(text, { src: 'Rebirth ' + (rbUnits()[rbNorm().unit]?.id || '') })), h('div', { class: 'row' }, sayBtn(text, 'Listen'), rbAnaBtn(text)), rbAnaView(text)].filter(Boolean);
}
function rbStepHead(tag, hint) {
  return h('div', { class: 'rb-step-head' }, h('span', { class: 'tag', text: tag }), hint ? h('span', { class: 'hint', text: hint }) : null);
}

/* ================= 一节课的界面 ================= */
function rbCountdownView() {
  return h('div', { class: 'rb-countdown' },
    h('div', { class: 'rb-countdown-main' },
      h('b', { class: 'rb-big', text: String(rbLeft()) }),
      h('span', { text: 'lessons to go' })),
    h('div', { class: 'rb-countdown-meta' },
      h('span', { text: rbToMilestone() + ' to the next milestone' }),
      h('span', { class: 'mono', text: 'Spoken today: ' + rbTodaySecs() + ' s' })));
}

function rbUnitHead(unit) {
  const stage = (COURSE?.stages || []).find(s => String(s.id) === String(unit.stage));
  return h('header', { class: 'lesson-head', id: 'rbLessonAnchor' },
    h('div', { class: 'lesson-nav' },
      h('span', { class: 'mono', text: 'Lesson ' + (rbNorm().n + 1) + ' · ' + (unit.id || '') }),
      stage ? h('span', { class: 'tag', text: stage.name + ' · ' + stage.can }) : null),
    h('h2', { class: 'lesson-title', text: unit.title || '' }),
    unit.can ? h('p', { class: 'intro', text: unit.can }) : null);
}

function rbStagesView() {
  const cur = RB_SEGS.findIndex(x => x.id === RB.seg);
  return h('div', { class: 'rb-stages', role: 'list' }, RB_SEGS.map((s, i) => {
    const done = RB.doneSegs.includes(s.id) || (cur >= 0 && i < cur);
    const on = i === cur;
    const pct = done ? 100 : on ? Math.min(100, RB.elapsed / s.secs * 100) : 0;
    return h('div', {
      class: 'rb-stage' + (on ? ' is-current' : '') + (done ? ' is-done' : ''),
      role: 'listitem',
      title: s.name + ' · ' + s.mins + ' min',
    },
      h('i', { class: 'rb-stage-bar', style: 'width:' + pct + '%' }),
      h('b', { text: s.name }),
      h('small', { text: s.mins + ' min' }));
  }));
}

function rbTimerView() {
  const info = rbSegInfo(RB.seg);
  const rem = Math.max(0, info.secs - RB.elapsed);
  return h('div', { class: 'rb-timer' + (RB.timeUp ? ' is-over' : '') + (RB.busy ? ' is-busy' : ''), id: 'rbTimer' },
    h('div', { class: 'rb-timer-top' },
      h('b', { class: 'rb-clock', id: 'rbClock', text: fmt(rem) }),
      h('span', { class: 'rb-timer-label', id: 'rbTimerLabel', text: RB.busy ? (RB.busyLabel || 'Timer paused') : RB.timeUp ? 'Time is up · Finish this one, then move on' : info.name + ' · ' + info.mins + ' min' })),
    h('div', { class: 'rb-bar' }, h('i', { id: 'rbBar', style: 'width:' + Math.min(100, RB.elapsed / info.secs * 100) + '%' })));
}

function rbStageEnd(text) {
  return h('section', { class: 'panel rb-panel' },
    h('p', { class: 'notice', text }),
    h('div', { class: 'row' },
      h('button', { class: 'btn primary', onclick: () => rbAdvanceSeg() }, RB.recallOnly ? 'Finish recall' : 'Next part')));
}

/* ---------- 回忆 ---------- */
/* Old cards may only hold a Chinese cue; that is never shown. Ask once for an English situation cue and keep it on the card. */
const RB_CUE_BUSY = new Set();
/* One review card per lesson pattern, not one per sentence: every review shows the next situation from that lesson,
   so the learner uses "Can I ...?" in a new setting each time instead of repeating ten near-identical sentences.
   Card fields: pat (unit id), frame, k (which sentence is current), en and cue of the current sentence. */
const patSents = unit => [...(unit?.pattern?.sentences || []), ...(unit?.pattern?.swaps || [])].filter(s => s?.en && s?.cue);
function addPatternCard(unit, from) {
  if (Object.values(S.srs).some(v => v.pat === unit.id)) return;
  const s = patSents(unit)[0]; if (!s) return;
  const id = 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  S.srs[id] = { en: s.en, cue: s.cue, pat: unit.id, frame: unit.pattern.frame || '', k: 0, src: 'Rebirth ' + unit.id,
    t: from?.t || Date.now(), due: from ? from.due : Date.now(), ivl: from?.ivl || 0, ease: from?.ease || 2.5, reps: from?.reps || 0 };
  save(); if (typeof updateBadge === 'function') updateBadge();
}
/* Called by schedule() after a passed review: move the card on to the lesson's next situation. */
function patRotate(v) {
  const list = patSents(rbUnits().find(u => u.id === v.pat));
  if (!list.length) return;
  v.k = ((v.k || 0) + 1) % list.length; v.en = list[v.k].en; v.cue = list[v.k].cue;
}
/* Older lessons added every sentence as its own card. Merge them into one pattern card per lesson, keeping the schedule
   of the card reviewed most often. Cards the learner added or fixed by hand are left alone. */
function patMigrate() {
  if (!COURSE) return;
  const byUnit = {};
  for (const [id, v] of Object.entries(S.srs)) { const m = /^Rebirth (s\d+-u\d+)$/.exec(v.src || ''); if (m && !v.pat) (byUnit[m[1]] ||= []).push([id, v]); }
  for (const [uid, list] of Object.entries(byUnit)) {
    const unit = rbUnits().find(u => u.id === uid);
    if (!unit || !patSents(unit).length) continue;
    const ours = new Set(patSents(unit).map(s => s.en));
    const mine = list.filter(([, v]) => ours.has(v.en)); if (!mine.length) continue;
    const keep = mine.slice().sort((a, b) => (b[1].reps || 0) - (a[1].reps || 0) || a[1].due - b[1].due)[0][1];
    for (const [id] of mine) delete S.srs[id];
    addPatternCard(unit, keep);
  }
}
const patLine = v => (v.pat && v.frame ? h('div', { class: 'small muted', text: 'Pattern: ' + v.frame }) : null);

function rbCardCue(card) {
  const existing = typeof cueOf === 'function' ? cueOf(card) : (card.cue || '');
  if (existing) return existing;
  if (!card.en) return '…';
  if (!RB_CUE_BUSY.has(card.en)) {
    RB_CUE_BUSY.add(card.en);
    aiText(LEARNER + '\n\nWrite a one-line English situation cue (max 12 words, no translation, do not include the sentence itself) that makes a learner say this sentence: "' + card.en + '"\nExample cue: At a café. Ask for a coffee.\nJSON: {"cue": "..."}', { cache: true, think: false })
      .then(j => { if (j?.cue) { card.cue = String(j.cue).trim(); save(); } })
      .catch(() => {})
      .finally(() => { RB_CUE_BUSY.delete(card.en); if (card.cue && RB.seg === 'recall') renderCourse(); });
  }
  return '…';
}
function rbRecallPanel() {
  if (!RB.cards.length) {
    return h('section', { class: 'panel rb-panel' },
      h('p', { class: 'notice', text: 'No old sentences are due today.' }),
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', onclick: () => rbAdvanceSeg() }, RB.recallOnly ? 'Finish recall' : 'Next part')));
  }
  if (RB.idx >= RB.cards.length) return rbStageEnd('All old sentences reviewed.');
  const it = RB.cards[RB.idx];
  const card = it.card;
  const r = RB.result;
  const isWord = !!card.cloze;
  const newSay = !isWord && typeof isSentenceCard === 'function' && isSentenceCard(card) && !!cueOf(card);
  const stepHint = isWord ? 'Read the sentence with the gap, then say the whole sentence'
    : newSay && card.nf ? 'The cue uses a verb. Say it with a noun phrase instead'
      : newSay ? 'Use the phrase in a sentence of your own'
        : card.tpl ? 'Read the cue and say the whole sentence with this pattern'
          : 'Read the cue, then say the whole sentence';
  const kids = [
    rbStepHead('Recall ' + (RB.idx + 1) + ' / ' + RB.cards.length, stepHint),
    isWord ? h('p', { class: 'rb-cue', text: clozeOf(card.en, card.cloze) })
      : card.tpl ? h('div', null, h('p', { class: 'rb-cue', text: rbCardCue(card) }), h('div', { class: 'tpl-frame' }, 'Use this pattern: ', tplFrame(card.tpl)))
        : newSay ? h('div', null, card.nf ? h('div', { class: 'row' }, nounTag(card.nf.line)) : null, h('p', { class: 'rb-cue', text: rbCardCue(card) }))
          : h('div', null, patLine(card), h('p', { class: 'rb-cue', text: rbCardCue(card) })),
  ];
  if (isWord && cueOf(card)) kids.push(h('p', { class: 'hint', text: cueOf(card) }));
  if (r) {
    if (r.verdict) {
      kids.push(h('p', { class: 'hint' }, 'You said: ', markChunkHeard(r.text, card.en)));
      kids.push(h('div', { class: 'row' },
        h('span', { class: 'tag ' + (r.verdict.ok ? 'good' : 'lamp'), text: r.verdict.ok ? 'Good use' : 'Can be better' }),
        r.verdict.note ? h('span', { class: 'hint', text: r.verdict.note }) : null));
      if (r.verdict.better) kids.push(h('p', { class: 'hint' }, 'Better: ', h('b', { text: r.verdict.better })));
      kids.push(...rbEn(card.en));
    } else {
      kids.push(...rbEn(card.en));
      kids.push(diffView(card.en, r.text, r.words));
    }
    kids.push(h('div', { class: 'row' },
      h('span', { class: 'tag ' + (r.grade >= 2 ? 'good' : 'lamp'), text: RB_GRADE[r.grade] }),
      h('span', { class: 'hint', text: 'Started after ' + (Number.isFinite(+r.onset) ? (+r.onset).toFixed(1) + ' s' : '—') })));
    kids.push(h('div', { class: 'row' },
      h('button', { class: 'btn primary', onclick: () => rbAfterItem(RB.cards.length) }, rbAdvanceLabel(RB.idx + 1 >= RB.cards.length ? (RB.recallOnly ? 'Finish recall' : 'Next part') : 'Next'))));
  } else if (RB.busy) {
    kids.push(rbBusy());
  } else {
    kids.push(h('div', { class: 'row' },
      micButton('rb-recall-' + RB.idx, rbGuard(blob => rbRecallSay(blob, it.id, card)), ['Say it', 'Stop'])));
  }
  return h('section', { class: 'panel rb-panel' }, ...kids);
}

async function rbRecallSay(blob, id, card) {
  const newSay = !card.cloze && typeof isSentenceCard === 'function' && isSentenceCard(card) && !!cueOf(card);
  const j = await rbStt(blob, newSay ? '' : card.en, { unit: rbNorm().unit, seg: 'recall', card: id });
  if (!j.text) { alertBox('I could not hear you. Please try again.'); renderCourse(); return; }
  let grade;
  if (newSay) {
    const used = chunkUsed(card.en, j.text);
    let verdict = { ok: false, note: '', better: '' };
    if (used) {
      RB.busy = true; RB.busyLabel = 'Checking…'; renderCourse();
      try { verdict = await chunkJudge(card, j.text); }
      catch { verdict = { ok: true, note: '', better: '' }; }
      finally { RB.busy = false; RB.busyLabel = ''; }
    }
    grade = chunkGrade(used, verdict, j.onset, false).g;
    RB.result = { text: j.text || '', words: j.words, grade, onset: j.onset, verdict };
  } else {
    const a = align(card.en, j.text || '', j.words);
    const s = a.score / 100; // align 给的是百分数
    const fast = Number.isFinite(+j.onset) && +j.onset <= RB_FAST_ONSET;
    grade = s >= 0.9 && fast ? 3 : s >= 0.75 ? 2 : s >= 0.5 ? 1 : 0;
    RB.result = { text: j.text || '', words: j.words, grade, onset: j.onset, align: a };
  }
  if (S.srs[id]) {
    S.srs[id] = schedule(S.srs[id], grade);
    save();
    if (typeof updateBadge === 'function') updateBadge();
  }
  say(card.en);
  renderCourse();
}

/* ---------- 声音 ---------- */
function rbSoundPanel() {
  const unit = rbUnits()[rbNorm().unit];
  const sound = unit?.sound || {};
  const total = RB.items.length;
  const head = [
    h('h3', { class: 'rb-subtitle', text: sound.title || 'Sound' }),
    rbNote(sound.note),
    rbLink(sound.link),
  ].filter(Boolean);
  if (!total) return h('section', { class: 'panel rb-panel' }, ...head, h('p', { class: 'notice', text: 'This lesson has no sound practice.' }), h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: () => rbAdvanceSeg() }, 'Next part')));
  if (RB.idx >= total) return h('section', { class: 'panel rb-panel' }, ...head, h('p', { class: 'notice', text: 'Sound practice done.' }), h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: () => rbAdvanceSeg() }, rbAdvanceLabel('Next part'))));
  const item = RB.items[RB.idx];
  const r = RB.result;
  const kids = [
    ...head,
    rbStepHead('Sound ' + (RB.idx + 1) + ' / ' + total, 'Listen to the stress first, then say it'),
    h('p', { class: 'rb-en', text: item.text || '' }),
    h('p', { class: 'rb-mark', text: item.mark || '' }),
  ];
  if (r) {
    if (r.text != null) kids.push(diffView(item.text || '', r.text, r.words));
    kids.push(h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: e => say(item.text || '', e.currentTarget) }, ic('speak'), 'Original'),
      h('button', { class: 'btn', onclick: () => playBlobUrl(r.url) }, ic('speak'), 'Your voice'),
      h('button', { class: 'btn', onclick: () => { RB.result = null; renderCourse(); } }, 'Try again'),
      h('button', { class: 'btn primary', onclick: () => rbAfterItem(total) }, rbAdvanceLabel(RB.idx + 1 >= total ? 'Next part' : 'Next'))));
  } else {
    kids.push(h('div', { class: 'row' },
      h('button', { class: 'btn', onclick: e => say(item.text || '', e.currentTarget) }, ic('speak'), 'Listen'),
      micButton('rb-sound-' + RB.idx, rbGuard(blob => rbSoundSay(blob, item)), ['Say it', 'Stop'])));
  }
  return h('section', { class: 'panel rb-panel' }, ...kids);
}

async function rbSoundSay(blob, item) {
  /* Stress and rhythm are judged by ear, not by speech recognition: play the recording back straight away.
     Whisper is slow and unreliable on a single word, so only sentences are transcribed, and in the background. */
  const idx = RB.idx;
  if (RB.soundUrl) URL.revokeObjectURL(RB.soundUrl);
  RB.soundUrl = URL.createObjectURL(blob);
  const res = RB.result = { url: RB.soundUrl, text: null, words: null };
  renderCourse();
  playBlobUrl(res.url);
  if (!/\s/.test(String(item.text || '').trim())) return;
  sttFull(blob, item.text || '', { kind: 'course', line: 'daily', meta: { unit: rbNorm().unit, seg: 'sound', item: idx } }).then(j => {
    RB.spoken += Number(j.duration) || 0;
    if (RB.seg === 'sound' && RB.result === res && j.text) { res.text = j.text; res.words = j.words; renderCourse(); }
  }).catch(() => {});
}

/* ---------- 新句 ---------- */
function rbPatternPanel() {
  const unit = rbUnits()[rbNorm().unit];
  const p = unit?.pattern || {};
  const total = RB.items.length;
  const head = [
    h('div', { class: 'rb-pattern-head' },
      h('span', { class: 'tag lamp', text: 'Pattern' }),
      h('p', { class: 'rb-frame', text: p.frame || '' }),
      rbNote(p.note)),
  ];
  if (!total) return h('section', { class: 'panel rb-panel' }, ...head, h('p', { class: 'notice', text: 'This lesson has no new sentences.' }), h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: () => rbAdvanceSeg() }, 'Next part')));
  if (RB.idx >= total) return h('section', { class: 'panel rb-panel' }, ...head, h('p', { class: 'notice', text: 'New sentences done.' }), h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: () => rbAdvanceSeg() }, rbAdvanceLabel('Next part'))));
  const item = RB.items[RB.idx];
  const sentence = item.kind === 'sentence';
  const r = RB.result && RB.result.pass === RB.pass ? RB.result : null;
  const kids = [
    ...head,
    rbStepHead((sentence ? 'New sentence ' : 'Swap ') + (RB.idx + 1) + ' / ' + total,
      sentence ? (RB.pass ? 'Use only the key words, and say it again' : 'Say it yourself first, then see the answer') : 'Say the same pattern with new words'),
    h('p', { class: 'rb-cue', text: item.cue || '' }),
  ];
  if (sentence && RB.pass === 1 && !r && item.cue_en) {
    kids.push(h('p', { class: 'rb-hint-en', text: item.cue_en }));
  }
  if (r) {
    kids.push(...rbEn(item.en || ''));
    kids.push(diffView(item.en || '', r.text, r.words));
    if (sentence && RB.pass === 0) {
      kids.push(h('div', { class: 'row' },
        h('button', { class: 'btn primary', onclick: () => { RB.pass = 1; RB.result = null; renderCourse(); } }, 'Say it again (no answer)')));
    } else {
      kids.push(h('div', { class: 'row' },
        h('button', { class: 'btn primary', onclick: () => rbAfterItem(total) }, rbAdvanceLabel(RB.idx + 1 >= total ? 'Next part' : 'Next'))));
    }
  } else if (RB.busy) {
    kids.push(rbBusy());
  } else {
    kids.push(h('div', { class: 'row' },
      micButton('rb-pattern-' + RB.idx + '-' + RB.pass, rbGuard(blob => rbPatternSay(blob, item)), ['Say it', 'Stop'])));
  }
  return h('section', { class: 'panel rb-panel' }, ...kids);
}

async function rbPatternSay(blob, item) {
  const j = await rbStt(blob, item.en || '', { unit: rbNorm().unit, seg: 'pattern', item: RB.idx, pass: RB.pass });
  if (!j.text) { alertBox('I could not hear you. Please try again.'); renderCourse(); return; }
  RB.result = { pass: RB.pass, text: j.text || '', words: j.words };
  if (item.kind === 'sentence' && RB.pass === 0) say(item.en || '');
  renderCourse();
}

/* ---------- 用 ---------- */
function rbUsePrompt(unit) {
  const t = unit?.task || {};
  const p = unit?.pattern || {};
  const examples = [...(p.sentences || []), ...(p.swaps || [])].map(x => x.en).filter(Boolean);
  return [
    'You are playing a role in a short spoken role-play with an adult learner of English (speaking level about A2).',
    'Your role: ' + (t.role || ''),
    "The learner's goal: " + (t.goal || ''),
    ...(unit?.kind === 'mix'
      ? ['Target patterns the learner is reviewing today (they should use at least ' + rbNeed(unit) + ' different ones): ' + rbTargets(unit).map(f => '"' + f + '"').join(', ')]
      : ['Target pattern the learner is practising today: "' + (p.frame || '') + '"']),
    'Example sentences the learner has already drilled (repeating one of these does NOT count as new):',
    examples.join('\n'),
    '',
    'Rules for your reply:',
    '- Stay in role. One or two short sentences, everyday words only. End with a question or a prompt that keeps the learner talking.',
    '- Create natural chances to use the target pattern, but never say the pattern for them and never correct them inside your reply.',
    "- The learner's text comes from speech recognition: ignore punctuation, capitalisation and obvious recognition noise.",
    '',
    'After each learner turn, return JSON only:',
    '{',
    '  "reply": "your next line in role",',
    '  "used": true or false,   // true if this turn contains a sentence built on the target pattern whose wording is not identical to an example sentence. A different object or detail is enough ("I\'d like a large latte" counts when the example is "I\'d like a coffee"). Only a word-for-word repeat of an example is false.',
    '  "slip": null or { "said": "the learner\'s faulty sentence", "hint": "a short hint in simple English (max 15 words) about what is wrong, without giving the correct wording", "fix": "the corrected sentence" },',
    '  "done": true or false    // true when the learner\'s goal has been reached',
    '}',
    'Report at most one slip per turn. A slip is either (a) a mistake that would confuse a listener, or (b) the learner saying something the target pattern is made for but in another, cruder way (for example "I want muffin" when the pattern is "I\'d like ..., please."): then hint nudges them to use today\'s pattern and fix is their sentence rebuilt on the pattern. Small article or plural mistakes that recognition may have caused are not slips. When "used" is true and nothing would confuse a listener, slip is null.',
  ].join('\n');
}

/* Whether a turn used today's pattern is checked here, not left to the model: with thinking off it under-reports
   (it returned false for "I'd like a large latte, please."). The fixed parts of the frame must appear in order, and the
   turn must not be a word-for-word repeat of a drilled sentence. The model's own "used: true" still counts, for variants
   such as "I would like". */
/* Contractions are spelled out on both sides, so "Where is the bank" counts for "Where's the ...?". */
const rbNormEn = s => String(s || '').toLowerCase().replace(/[\u2018\u2019]/g, "'")
  .replace(/\bcan't\b/g, 'can not').replace(/\bwon't\b/g, 'will not').replace(/n't\b/g, ' not')
  .replace(/'m\b/g, ' am').replace(/'re\b/g, ' are').replace(/'ll\b/g, ' will').replace(/'ve\b/g, ' have').replace(/'d\b/g, ' would')
  .replace(/\b(it|that|what|where|there|here|who|how|he|she)'s\b/g, '$1 is')
  .replace(/[^a-z0-9' ]+/g, ' ').replace(/\s+/g, ' ').trim();
/* A mix lesson (kind "mix") has no new pattern: pattern.frames lists the block's patterns and the learner has to use
   rbNeed() different ones in the role-play. A normal unit has one pattern.frame and needs it twice. */
const rbTargets = unit => (Array.isArray(unit?.pattern?.frames) && unit.pattern.frames.length ? unit.pattern.frames : [unit?.pattern?.frame || '']).filter(Boolean);
const rbNeed = unit => (unit?.kind === 'mix' ? 3 : 2);
function rbFrameHit(text, frame) {
  const parts = String(frame || '').split('...').map(rbNormEn).filter(x => x && x !== 'please');
  if (!parts.length) return false;
  let at = 0;
  for (const part of parts) {
    const i = text.indexOf(' ' + part + ' ', at);
    if (i < 0) return false;
    at = i + part.length + 1;
  }
  return true;
}
/* The target patterns this turn used (empty when it only repeated a drilled sentence word for word). */
function rbFramesUsed(said, unit) {
  const p = unit?.pattern || {};
  const drilled = [...(p.sentences || []), ...(p.swaps || [])].map(x => rbNormEn(x.en));
  if (drilled.includes(rbNormEn(said))) return [];
  const text = ' ' + rbNormEn(said) + ' ';
  return rbTargets(unit).filter(f => rbFrameHit(text, f));
}
const rbFrameUsed = (said, unit) => rbFramesUsed(said, unit).length > 0;

function rbUseMessages(unit) {
  return [
    { role: 'system', content: rbUsePrompt(unit) },
    /* Earlier assistant turns go back as JSON too: shown as plain text, the model copies that and stops returning JSON. */
    ...(RB.use?.history || []).map(m => ({ role: m.role, content: m.role === 'assistant' ? JSON.stringify({ reply: m.text }) : m.text })),
  ];
}

function rbInitUse(unit) {
  const opener = unit?.task?.opener || '';
  RB.use = {
    history: opener ? [{ role: 'assistant', text: opener }] : [],
    n: 0, done: false, slip: null, turn: 0, error: '',
  };
  if (opener) setTimeout(() => say(opener), 250);
}

function rbDialogView() {
  const rows = RB.use?.history || [];
  return h('div', { class: 'rb-dialog' }, rows.map(m => h('div', { class: 'rb-turn ' + (m.role === 'assistant' ? 'ai' : 'me') },
    h('span', { class: 'rb-who', text: m.role === 'assistant' ? 'AI' : 'You' }),
    m.role === 'assistant' ? h('p', null, wordify(m.text, { src: 'Rebirth ' + (rbUnits()[rbNorm().unit]?.id || '') })) : h('p', { text: m.text }),
    m.role === 'assistant' ? h('div', { class: 'row' }, sayBtn(m.text, 'Listen again'), rbAnaBtn(m.text)) : null,
    m.role === 'assistant' ? rbAnaView(m.text) : null)));
}

function rbSlipView(unit) {
  const s = RB.use.slip;
  const kids = [
    h('div', { class: 'notice rb-slip' },
      h('p', { class: 'hint warn', text: 'Hint: ' + (s.hint || 'Try to make this sentence smoother') }),
      h('p', { class: 'hint', text: 'Say it the better way (try ' + (s.tries + 1) + ' of 2).' })),
  ];
  if (s.heard) kids.push(h('p', { class: 'hint', text: 'We heard: ' + s.heard }));
  if (RB.busy) kids.push(rbBusy('Listening…'));
  else kids.push(h('div', { class: 'row' },
    micButton('rb-use-retry', rbGuard(blob => rbUseRetry(blob, unit)), ['Say it again', 'Stop'])));
  return h('div', { class: 'rb-slip-wrap' }, ...kids);
}

function rbUsePanel() {
  const unit = rbUnits()[rbNorm().unit];
  const t = unit?.task || {};
  const u = RB.use || (RB.use = { history: [], n: 0, done: false, slip: null, turn: 0, error: '' });
  const kids = [
    h('div', { class: 'notice rb-scene' },
      h('b', { text: 'Scene' }),
      h('p', { text: t.scene || '' }),
      h('p', { class: 'hint', text: 'Goal: ' + (t.goal || '') })),
    h('div', { class: 'rb-step-head' },
      h('span', { class: 'tag ' + (u.n >= rbNeed(unit) ? 'good' : 'lamp'), text: (unit?.kind === 'mix' ? 'Different patterns used: ' : 'Pattern used: ') + u.n + ' / ' + rbNeed(unit) }),
      u.done ? h('span', { class: 'tag good', text: 'Goal reached' }) : null),
    rbDialogView(),
  ];
  if (u.slip && u.slip.resolved) {
    kids.push(h('div', { class: 'notice rb-fix' },
      h('p', { class: 'hint', text: 'A more natural way' }),
      ...rbEn(u.slip.fix),
      h('p', { class: 'hint', text: 'Saved to your phrases' + (u.slip.hint ? ' · ' + u.slip.hint : '') })));
  }
  if (u.slip && !u.slip.resolved) {
    kids.push(rbSlipView(unit));
  } else if (RB.busy) {
    kids.push(rbBusy());
  } else {
    kids.push(h('div', { class: 'row' },
      micButton('rb-use', rbGuard(blob => rbUseSay(blob, unit)), ['Say it', 'Stop']),
      u.n >= rbNeed(unit) ? h('button', { class: 'btn primary', onclick: () => rbAdvanceSeg() }, 'Next part') : null));
  }
  if (!(u.slip && !u.slip.resolved)) kids.push(rbHelpView(unit));
  if (u.n < rbNeed(unit) && RB.timeUp) {
    kids.push(h('p', { class: 'hint warn', text: 'Time is up, but you still need to use ' + (unit?.kind === 'mix' ? 'more of the different patterns' : 'today\'s pattern') + ' (' + u.n + ' / ' + rbNeed(unit) + ').' }));
  }
  if (u.error) kids.push(h('p', { class: 'err', text: u.error }));
  return h('section', { class: 'panel rb-panel' }, ...kids);
}

async function rbUseSay(blob, unit) {
  const u = RB.use;
  const j = await rbStt(blob, '', { unit: rbNorm().unit, seg: 'use', turn: u.turn });
  const said = (j.text || '').trim();
  if (!said) {
    alertBox('I did not hear anything. Please try again.');
    renderCourse();
    return;
  }
  u.history.push({ role: 'user', text: said });
  u.turn += 1;
  u.error = '';
  RB.busy = true;
  RB.busyLabel = 'AI is replying…';
  renderCourse();
  let out;
  try {
    const ask = () => aiText('', { messages: rbUseMessages(unit), json: true, temperature: 0.7, think: false });
    try { out = await ask(); } catch { out = await ask(); } // one retry: a malformed reply is usually a one-off
  } catch (e) {
    u.history.pop();
    u.turn -= 1;
    RB.busy = false;
    RB.busyLabel = '';
    u.error = 'The AI did not reply: ' + (e?.message || e);
    renderCourse();
    return;
  }
  RB.busy = false;
  RB.busyLabel = '';
  if (!out || !out.reply) {
    u.history.pop();
    u.turn -= 1;
    u.error = 'The AI reply was unclear. Please say it again.';
    renderCourse();
    return;
  }
  const reply = String(out.reply).trim();
  u.history.push({ role: 'assistant', text: reply });
  if (unit?.kind === 'mix') {
    // distinct patterns, checked by the program only: the model cannot say which pattern it counted
    u.frames = [...new Set([...(u.frames || []), ...rbFramesUsed(said, unit)])];
    u.n = u.frames.length;
  } else if (out.used === true || rbFrameUsed(said, unit)) u.n += 1;
  if (out.done === true) u.done = true;
  if (out.slip && out.slip.fix) {
    u.slip = {
      said: String(out.slip.said || said),
      hint: String(out.slip.hint || ''),
      fix: String(out.slip.fix),
      tries: 0, resolved: false, heard: '', heardWords: null,
    };
  } else {
    u.slip = null;
  }
  say(reply);
  renderCourse();
}

async function rbUseRetry(blob, unit) {
  const s = RB.use?.slip;
  if (!s || s.resolved || !s.fix) return;
  const j = await rbStt(blob, s.fix, { unit: rbNorm().unit, seg: 'use', retry: true });
  const a = align(s.fix, j.text || '', j.words);
  s.tries += 1;
  s.heard = j.text || '';
  s.heardWords = j.words;
  s.score = a.score;
  s.ok = a.score / 100 >= 0.8;
  if (s.ok || s.tries >= 2) {
    s.resolved = true;
    (S.repairs ||= []).push({ t: Date.now(), fixed: !!s.ok, src: 'course' });
    addChunk(s.fix, s.hint, 'Rebirth fix');
    if (s.ok) say(s.fix);
  }
  renderCourse();
}

/* Stuck: the learner types what they want to say (a few keywords or half a sentence) and gets short ways to say it.
   They still have to say it themselves; the first sentence goes into the chunk book. */
function rbHelpView(unit) {
  const u = RB.use;
  const box = h('div', { class: 'rb-help' });
  if (u.help) {
    box.append(h('p', { class: 'hint', text: 'You can say it like this. Then say it yourself:' }), ...rbEn(u.help.better));
    for (const alt of u.help.also || []) box.append(...rbEn(alt));
    if (u.help.note) box.append(h('p', { class: 'hint', text: u.help.note }));
  }
  const input = h('input', { type: 'text', class: 'rb-help-input', placeholder: 'Stuck? Describe what you want to say', value: u.helpDraft || '' });
  input.oninput = () => { u.helpDraft = input.value; };
  const ask = async () => {
    const want = (u.helpDraft || '').trim();
    if (!want || RB.busy) return;
    RB.busy = true; RB.busyLabel = 'Finding a way to say it…'; renderCourse();
    try {
      const lastAi = [...u.history].reverse().find(m => m.role === 'assistant');
      const j = await aiText(LEARNER + '\n\nIn a role-play (' + (unit?.task?.role || '') + '), the partner said: "' + (lastAi?.text || '') + '"\n'
        + 'The learner is stuck. Scene: ' + (unit?.task?.scene || '') + ' Goal: ' + (unit?.task?.goal || '') + '\n'
        + 'The learner described what they want to say (keywords or broken English):\n"' + want + '"\n'
        + 'Today\'s target pattern' + (unit?.kind === 'mix' ? 's are ' + rbTargets(unit).map(f => '"' + f + '"').join(', ') : ' is "' + (unit?.pattern?.frame || '') + '"') + '. Use one if it fits what they mean; do not force it.\n'
        + 'Give the simple, natural spoken English for what they meant, short enough to say right away. Add up to 2 other natural ways to say it.\n'
        + 'JSON: {"better": "...", "also": ["...", "..."], "note": "one short sentence in simple English about the key word or phrase"}', { think: false });
      if (!j?.better) throw new Error('The AI gave no answer. Please try again.');
      u.help = { better: String(j.better), also: (Array.isArray(j.also) ? j.also : []).map(String).filter(Boolean).slice(0, 2), note: String(j.note || '') };
      u.helpDraft = '';
      gapIngest([{ en: u.help.better, cue: want }], 'Help', 'Rebirth ' + (unit?.id || '')); // the learner's own English description is the cue
      updateBadge();
    } catch (e) { alertBox(e?.message || String(e)); }
    RB.busy = false; RB.busyLabel = ''; renderCourse();
  };
  input.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) ask(); };
  box.append(h('div', { class: 'row' }, input, h('button', { class: 'btn', onclick: ask }, 'How to say it')));
  return box;
}

/* ---------- 快 ---------- */
function rbPrevFast() {
  const cur = rbNorm().unit;
  const list = (typeof RECS !== 'undefined' ? RECS.list : []) || [];
  const rows = list.filter(r => r.kind === 'course' && r.meta?.seg === 'fast' &&
    Number.isFinite(+r.meta?.unit) && +r.meta.unit < cur && r.metrics);
  rows.sort((a, b) => (+b.meta.unit - +a.meta.unit) || (b.t - a.t));
  return rows[0] || null;
}

function rbInitFast(unit) {
  RB.fast = null;
  RB.fastPrev = null;
  RB.fastError = '';
  RB.fastOwner = 'rbfast-' + rbNorm().unit;
  if (typeof loadRecs === 'function') {
    loadRecs().then(() => {
      if (RB.seg === 'fast' && !RB.finished) {
        RB.fastPrev = rbPrevFast();
        renderCourse();
      }
    }).catch(() => {});
  }
}

async function rbStartFast() {
  RB.fast = null;
  RB.fastError = '';
  const blob = await timedRec(RB.fastOwner, 60, renderCourse);
  if (!blob) {
    RB.fastError = 'No sound was recorded. Please try again.';
    renderCourse();
    return;
  }
  RB.busy = true;
  RB.busyLabel = 'Listening…';
  renderCourse();
  try {
    const j = await sttFull(blob, '', { kind: 'course', line: 'daily', meta: { unit: rbNorm().unit, seg: 'fast' } });
    RB.spoken += Number(j.duration) || 0;
    RB.fast = { text: j.text || '', words: j.words, m: j.metrics || {} };
  } catch (e) {
    RB.fastError = 'Could not understand the recording: ' + (e?.message || e);
  } finally {
    RB.busy = false;
    RB.busyLabel = '';
    renderCourse();
  }
}

function rbFastPanel() {
  const unit = rbUnits()[rbNorm().unit];
  const owner = RB.fastOwner || ('rbfast-' + rbNorm().unit);
  const recOn = typeof TMR !== 'undefined' && TMR.owner === owner;
  const kids = [
    h('p', { class: 'rb-cue', text: 'Tell what you just did in that conversation. Speak for 60 seconds without stopping.' }),
    h('p', { class: 'hint', text: 'It stops by itself after 60 seconds. The recording is not sent to the AI.' }),
  ];
  if (recOn) {
    kids.push(timerView(owner, 60));
    kids.push(h('div', { class: 'row' },
      h('button', { class: 'btn rec', onclick: () => Rec.stop() }, ic('stop'), 'Stop')));
  } else if (RB.fast) {
    const f = RB.fast;
    const prev = RB.fastPrev;
    const prevWpm = prev?.metrics?.wpm ?? rbLastLogWpm();
    kids.push(h('p', { class: 'rb-en', text: f.text || '(Nothing was recognised)' }));
    kids.push(metricsView(f.m, prev?.metrics || null));
    kids.push(h('p', { class: 'hint', text: prev ? 'Last lesson: ' + rbMetricsLine(prev.metrics) : (prevWpm != null ? 'Last lesson: speed ' + Math.round(prevWpm) + ' wpm' : 'This is your first one. Next time you can compare.') }));
    kids.push(h('div', { class: 'row' },
      h('button', { class: 'btn primary', onclick: () => rbCompleteLesson() }, 'Finish lesson'),
      h('button', { class: 'btn', onclick: () => { RB.fast = null; RB.fastError = ''; renderCourse(); } }, 'Record again')));
  } else if (RB.busy) {
    kids.push(rbBusy());
  } else {
    if (RB.fastError) kids.push(h('p', { class: 'err', text: RB.fastError }));
    kids.push(h('div', { class: 'row' },
      h('button', { class: 'btn primary', onclick: () => rbStartFast(unit) }, ic('mic'), 'Start 60 s')));
  }
  return h('section', { class: 'panel rb-panel' }, ...kids);
}

/* ================= 收尾 ================= */
function rbFinishCard() {
  const f = RB.finished;
  if (!f) return null;
  if (f.mode === 'recall') {
    return h('div', { class: 'result rb-finish' },
      h('h3', { text: 'Recall done' }),
      h('p', { class: 'hint', text: 'Recall alone does not count toward the countdown.' }),
      h('div', { class: 'row' },
        h('button', { class: 'btn primary', onclick: () => rbStartNext() }, 'Back to today')));
  }
  const more = rbNorm().unit < rbUnits().length;
  return h('div', { class: 'result rb-finish' },
    h('h3', { text: 'Lesson ' + f.n + ' complete' }),
    h('div', { class: 'rb-finish-main' },
      h('b', { class: 'rb-big', text: String(f.left) }),
      h('span', { text: 'lessons to go' })),
    h('p', { class: 'hint', text: f.toMilestone + ' to the next milestone.' }),
    h('p', { class: 'hint', text: 'Spoken today: ' + f.today + ' s.' }),
    more ? null : h('p', { class: 'hint', text: 'New lessons are still being made. For now, you can do recall only.' }),
    h('div', { class: 'row' },
      more ? h('button', { class: 'btn primary', onclick: () => rbStartNext() }, 'Next lesson')
        : h('button', { class: 'btn primary', onclick: () => rbStartNext() }, 'Back to today'),
      h('button', { class: 'btn', onclick: () => setTab('chunks') }, 'See my phrases')));
}

/* ================= 主渲染 ================= */
function rbPanel(unit) {
  if (RB.seg === 'recall') return rbRecallPanel();
  if (RB.seg === 'sound') return rbSoundPanel();
  if (RB.seg === 'pattern') return rbPatternPanel();
  if (RB.seg === 'use') return rbUsePanel();
  if (RB.seg === 'fast') return rbFastPanel();
  return h('section', { class: 'panel rb-panel' }, h('p', { class: 'notice', text: 'This part is empty.' }));
}

function renderCourse() {
  const root = $('#view-today');
  if (!root || root.hidden) return;
  if (typeof PL !== 'undefined' && PL.on) { renderPlacement(root); return; }
  if (!S.profile || ST.edit) { renderStart(root); return; }
  rbNorm();
  const frag = [todayPlan()];
  const gc = guideCard();
  if (gc) frag.push(gc);
  if (!COURSE) {
    frag.push(h('p', { class: 'err', text: 'The course did not load: ' + (COURSE_ERROR || 'check static/course.json') }));
    root.replaceChildren(...frag);
    return;
  }
  if (RB.finished) {
    frag.push(rbFinishCard());
    const y = window.scrollY;
    root.replaceChildren(...frag);
    window.scrollTo(0, y);
    return;
  }
  const units = rbUnits();
  if (RB.recallOnly) {
    frag.push(h('header', { class: 'lesson-head' },
      h('h2', { class: 'lesson-title', text: 'Recall only' }),
      h('p', { class: 'intro', text: 'Review old sentences that are due. This does not count toward the countdown.' })));
    frag.push(rbCountdownView(), rbStagesView(), rbTimerView(), rbRecallPanel());
    const y = window.scrollY;
    root.replaceChildren(...frag);
    window.scrollTo(0, y);
    return;
  }
  if (rbNorm().unit >= units.length) {
    frag.push(h('header', { class: 'lesson-head', id: 'rbLessonAnchor' },
      h('h2', { class: 'lesson-title', text: 'New lessons are coming' }),
      h('p', { class: 'intro', text: 'The next lesson is not ready yet. Today you can review old sentences. This does not count toward the countdown.' })));
    frag.push(rbCountdownView());
    frag.push(h('div', { class: 'row' },
      h('button', { class: 'btn primary', onclick: () => rbStartRecallOnly() }, 'Recall only')));
    const y = window.scrollY;
    root.replaceChildren(...frag);
    window.scrollTo(0, y);
    return;
  }
  if (RB.unit !== rbNorm().unit) rbResetForUnit(rbNorm().unit);
  const unit = units[rbNorm().unit];
  /* The clock only starts when the learner says so: opening the app must not start a lesson. */
  if (!RB.started) {
    const cur = rbNorm().cur;
    const resume = cur && Number(cur.unit) === rbNorm().unit && cur.seg !== 'recall' ? rbSegInfo(cur.seg) : null;
    const placed = !!(S.rb && S.rb.place);
    frag.push(rbUnitHead(unit), rbCountdownView(), rbStagesView());
    frag.push(h('section', { class: 'panel rb-panel' },
      placed ? null : h('p', { class: 'rbpl-start-hint', text: 'Take a quick speaking check first (about 10 minutes) to find where to start.' }),
      h('p', { class: 'hint', text: 'One lesson takes 25 minutes and has five parts: recall old sentences, one sound, new sentences, a task with the AI, and a fast retell. Waiting time does not count.' }),
      h('div', { class: 'row' },
        placed ? null : h('button', { class: 'btn', onclick: () => startPlacement() }, 'Start speaking check'),
        h('button', { class: 'btn primary', onclick: () => { RB.started = true; renderCourse(); } }, resume ? 'Continue (' + resume.name + ')' : 'Start lesson ' + (rbNorm().n + 1))),
      placed ? h('div', { class: 'row rbpl-restart' },
        typeof viewSavedPlacement === 'function' ? h('button', { class: 'btn ghost', onclick: () => viewSavedPlacement() }, 'View speaking check result') : null,
        h('button', { class: 'btn ghost', onclick: () => startPlacement() }, 'Redo speaking check')) : null));
    const y0 = window.scrollY;
    root.replaceChildren(...frag);
    window.scrollTo(0, y0);
    return;
  }
  rbEnsureSeg(unit);
  frag.push(rbUnitHead(unit));
  frag.push(rbCountdownView());
  frag.push(rbStagesView());
  frag.push(rbTimerView());
  if (RB.recallSkipped && RB.seg === 'sound') frag.push(h('p', { class: 'notice', text: 'No old sentences are due today.' }));
  frag.push(rbPanel(unit));
  const y = window.scrollY;
  root.replaceChildren(...frag);
  window.scrollTo(0, y);
}
