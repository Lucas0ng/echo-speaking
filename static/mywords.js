'use strict';
/* My Words, today's 5 new words, and word review.

S.words[lemma] = { w: as shown, t: added (ms), src: lookup|dictation|list|basic1000|story|my sentence,
  ctx: the sentence it was met in, status: new|learning|known, step: 0-4 (index into REVIEW_DAYS), due: ms | null,
  seen: encounters (looked up, heard in dictation, reviewed, used), hist: [[t, ok 0|1, kind]] (last 20), learned: ms }
S.wmeta = { day: { date, list: [lemmas], done: [lemmas] }, look: [recent look-ups] }
Status: new = saved, not yet taught; learning = taught, on the review ladder; known = passed the 30-day review or "I know it". */
const REVIEW_DAYS = [1, 3, 7, 14, 30];
const DAILY_N = 5;

function addWord(lemma, { w = '', src = 'lookup', ctx = '' } = {}) {
  lemma = String(lemma || '').trim().toLowerCase(); if (!lemma) return;
  const cur = S.words[lemma];
  if (cur) { if (ctx && !cur.ctx) cur.ctx = ctx; save(); return cur; }
  S.words[lemma] = { w: w || lemma, t: Date.now(), src, ctx, status: 'new', step: 0, due: null, seen: 1, hist: [] };
  save(); updateWordBadge(); return S.words[lemma];
}
function removeWord(lemma) { delete S.words[lemma]; save(); updateWordBadge(); }
function noteEncounter(lemma, kind) {
  const v = S.words?.[String(lemma || '').toLowerCase()]; if (!v) return;
  const last = v.lastSeen || 0;
  if (Date.now() - last < 60e3) return; // the same look at the same word does not count twice
  v.seen = (v.seen || 0) + 1; v.lastSeen = Date.now(); save();
}
const wordsDue = () => Object.entries(S.words).filter(([, v]) => v.status === 'learning' && v.due && v.due <= Date.now()).sort((a, b) => a[1].due - b[1].due);
function teachWord(lemma) {
  const v = S.words[lemma]; if (!v) return;
  v.status = 'learning'; v.step = 0; v.due = inDays(REVIEW_DAYS[0]); v.learned = Date.now(); save();
}
function gradeWord(lemma, ok, kind) {
  const v = S.words[lemma]; if (!v) return;
  (v.hist ||= []).push([Date.now(), ok ? 1 : 0, kind]); if (v.hist.length > 20) v.hist.shift();
  v.seen = (v.seen || 0) + 1;
  if (!ok) { v.step = 0; v.due = inDays(REVIEW_DAYS[0]); v.status = 'learning'; }
  else if (v.step >= REVIEW_DAYS.length - 1) { v.status = 'known'; v.due = null; v.knownAt = Date.now(); }
  else { v.step += 1; v.due = inDays(REVIEW_DAYS[v.step]); }
  markDay('wd'); save(); updateWordBadge();
}
function updateWordBadge() {
  const b = $('#wordBadge'); if (!b) return;
  const n = wordsDue().length + dailyLeft();
  b.hidden = !n; b.textContent = n;
  updateReviewBadge();
}

/* ---------- today's 5 ---------- */
function dailyLeft() { const d = S.wmeta?.day; return d && d.date === today() ? d.list.filter(w => !d.done.includes(w)).length : DAILY_N; }
async function ensureDaily() {
  const m = S.wmeta; const d = m.day;
  if (d && d.date === today() && d.list.length >= DAILY_N) return d;
  const day = d && d.date === today() ? d : { date: today(), list: [], done: [] };
  // the learner's own words first (missed in dictation, saved from Look Up), oldest first
  for (const [k] of Object.entries(S.words).filter(([, v]) => v.status === 'new' && v.src !== 'list' && v.src !== 'basic1000').sort((a, b) => a[1].t - b[1].t)) {
    if (day.list.length >= DAILY_N) break;
    if (!day.list.includes(k)) day.list.push(k);
  }
  if (day.list.length < DAILY_N) {
    const prof = S.profile || {};
    const r = await post('/api/words/pick', { list: prof.wordList === 'basic1000' ? 'basic1000' : 'level', level: prof.levels?.written || 'B1',
      exclude: Object.keys(S.words), n: DAILY_N - day.list.length });
    for (const w of r.words) { addWord(w, { src: prof.wordList === 'basic1000' ? 'basic1000' : 'list' }); day.list.push(w); }
  }
  m.day = day; save(); updateWordBadge();
  return day;
}
async function replaceDaily(lemma) {
  const d = S.wmeta.day; const i = d.list.indexOf(lemma); if (i < 0) return;
  const prof = S.profile || {};
  const r = await post('/api/words/pick', { list: prof.wordList === 'basic1000' ? 'basic1000' : 'level', level: prof.levels?.written || 'B1', exclude: Object.keys(S.words), n: 1 });
  d.list.splice(i, 1);
  if (r.words[0]) { addWord(r.words[0], { src: prof.wordList === 'basic1000' ? 'basic1000' : 'list' }); d.list.splice(i, 0, r.words[0]); }
  save();
}

/* ---------- use it in your own sentence (said or typed), judged in English ---------- */
async function judgeUse(word, meaning, sentence) {
  return aiText('A learner is practising the word "' + word + '"' + (meaning ? ' (meaning: ' + meaning + ')' : '') + '. Their sentence: "' + sentence + '".\n'
    + 'JSON: {"ok": true if the word is used with the right meaning and in a natural way (ignore small slips elsewhere), '
    + '"better": "a natural version of their sentence with the same idea (the same sentence if it is already good)", '
    + '"note": "one or two short sentences in simple English: the main problem and how to fix it, or what was good"}', { think: false });
}
function useBox(st, word, meaning, rerender, owner, onDone) {
  const ta = h('input', { type: 'text', class: 'grow', placeholder: 'Type a sentence with “' + word + '”', value: st.draft || '', oninput: e => { st.draft = e.target.value; } });
  const send = async text => {
    if (!text.trim()) return;
    st.busy = true; st.said = text; rerender();
    try { st.fb = await judgeUse(word, meaning, text); onDone?.(!!st.fb?.ok); } catch (e) { st.fb = { error: e.message }; }
    st.busy = false; rerender();
  };
  ta.addEventListener('keydown', e => { if (e.key === 'Enter') send(ta.value); });
  const fb = st.fb;
  return h('div', { class: 'lk-sec' }, h('h3', { class: 'sub-h', text: 'Use it' }),
    h('p', { class: 'hint', text: 'Write your own sentence with “' + word + '” on paper first, then say it or type it here. Something true about your day is best.' }),
    h('div', { class: 'row' }, recButton(owner, rerender, async blob => {
      st.busy = true; rerender();
      try { const j = await sttFull(blob, '', { kind: 'words', meta: { word } }); st.draft = j.text; await send(j.text); }
      catch (e) { st.fb = { error: e.message }; st.busy = false; rerender(); }
    }), ta, h('button', { class: 'btn', disabled: st.busy, onclick: () => send(ta.value) }, 'Check')),
    st.busy ? h('p', { class: 'thinking', text: 'Checking…' }) : null,
    fb?.error ? h('p', { class: 'err', text: fb.error }) : null,
    fb && !fb.error ? h('div', { class: 'feedback' },
      st.said ? h('p', { class: 'muted' }, 'You: ', st.said) : null,
      h('p', { class: fb.ok ? 'good' : 'warn', text: fb.note || (fb.ok ? 'Good.' : '') }),
      fb.better && fb.better !== st.said ? h('p', {}, h('b', { text: 'Better: ' }), wordify(fb.better), ' ', playBtns(fb.better, { short: true })[0]) : null) : null);
}

/* ---------- Review tab: today's new words, then due words ---------- */
const RW = { mode: null, lemma: null, kind: null, st: {}, card: null, answer: '', result: null, loading: false, err: '', done: 0, right: 0 };
const RW_KINDS = ['meaning', 'gap', 'spell', 'use'];
function rwRerender() { if (TAB === 'review') renderWordReview(); }
function rwPickKind(v) { return RW_KINDS[(v.hist?.length || 0) % RW_KINDS.length]; }
async function rwLoad(lemma) {
  RW.lemma = lemma; RW.card = null; RW.answer = ''; RW.result = null; RW.st = {}; RW.err = ''; RW.loading = true; rwRerender();
  try { RW.card = await lookup(S.words[lemma]?.w || lemma); } catch (e) { RW.err = e.message; }
  RW.loading = false; rwRerender();
}
function rwNextDue() {
  const due = wordsDue();
  if (!due.length) { RW.mode = null; RW.lemma = null; rwRerender(); return; }
  RW.mode = 'review'; RW.kind = rwPickKind(due[0][1]); rwLoad(due[0][0]);
}
function rwNextNew() {
  const d = S.wmeta.day;
  const next = d?.date === today() ? d.list.find(w => !d.done.includes(w)) : null;
  if (!next) { RW.mode = null; RW.lemma = null; rwRerender(); return; }
  RW.mode = 'new'; RW.kind = null; RW.st = {}; RW.ask = S.words[next]?.src === 'list' || S.words[next]?.src === 'basic1000';
  RW.lemma = next; RW.cardView = null; rwRerender();
}
const rwSame = (a, b, lemma) => { const x = wordKey(a), y = wordKey(b); return !!x && (x === y || x === lemma || (x.startsWith(lemma.slice(0, Math.max(3, lemma.length - 2))) && Math.abs(x.length - lemma.length) <= 3)); };
const escRe = s => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function rwQuestion() {
  const v = S.words[RW.lemma], c = RW.card || {}, w = c.word || v.w || RW.lemma;
  const ex = (c.examples || []).map(e => e.text || e).concat(v.ctx ? [v.ctx] : []);
  const stemRe = escRe(RW.lemma.slice(0, Math.max(3, RW.lemma.length - 2)));
  const gapSrc = ex.find(t => new RegExp('\\b' + stemRe, 'i').test(t));
  let kind = RW.kind;
  if (kind === 'gap' && !gapSrc) kind = 'meaning';
  const input = h('input', { type: 'text', class: 'grow', placeholder: 'Type the word', value: RW.answer, autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false', oninput: e => { RW.answer = e.target.value; } });
  const check = () => {
    const ok = rwSame(RW.answer, w, RW.lemma);
    RW.result = { ok }; RW.done++; if (ok) RW.right++;
    gradeWord(RW.lemma, ok, kind); rwRerender();
  };
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !RW.result) check(); });
  if (kind === 'use') {
    return h('div', {}, h('p', { class: 'rw-prompt' }, 'Use ', h('b', { text: w }), ' in your own sentence.'), h('p', { class: 'muted', text: c.meaning || '' }),
      useBox(RW.st, w, c.meaning, rwRerender, 'rw-use', ok => { if (!RW.result) { RW.result = { ok }; RW.done++; if (ok) RW.right++; gradeWord(RW.lemma, ok, 'use'); } }));
  }
  const prompt = kind === 'meaning' ? [h('p', { class: 'rw-label', text: 'Which word means this?' }), h('p', { class: 'rw-prompt', text: c.meaning || '' }), c.picture ? h('p', { class: 'muted', text: c.picture.replace(new RegExp(stemRe + '\\w*', 'ig'), '_____') }) : null]
    : kind === 'gap' ? [h('p', { class: 'rw-label', text: 'Fill the gap' }), h('p', { class: 'rw-prompt', text: gapSrc.replace(new RegExp('\\b' + stemRe + '[\\w\']*', 'i'), '_____') })]
      : [h('p', { class: 'rw-label', text: 'Listen and spell it' }), h('div', { class: 'row' }, ...playBtns(w))];
  return h('div', {}, ...prompt, h('div', { class: 'row' }, input, h('button', { class: 'btn primary', disabled: !!RW.result, onclick: check }, 'Check')));
}
function renderWordReview() {
  const root = $('#view-review');
  const day = S.wmeta.day?.date === today() ? S.wmeta.day : null;
  const due = wordsDue();
  const kids = [h('header', { class: 'lesson-head' }, h('h2', { class: 'lesson-title', text: 'Word review' }),
    h('p', { class: 'intro', text: 'Five new words a day, then the words that are due. Answer first, then see the card.' }))];
  if (!S.profile) kids.push(h('p', { class: 'notice' }, 'Set your levels first, so the new words fit you. ', h('a', { href: '#today', onclick: e => { e.preventDefault(); setTab('today'); } }, 'Go to Start')));
  if (!RW.mode) {
    const left = day ? day.list.filter(w => !day.done.includes(w)).length : DAILY_N;
    kids.push(h('div', { class: 'card rw-home' },
      h('div', { class: 'row wrap' },
        h('div', { class: 'grow' }, h('h3', { text: 'Today’s new words' }), h('p', { class: 'muted', text: left ? left + ' of ' + DAILY_N + ' to go' : 'All ' + DAILY_N + ' done today' })),
        h('button', { class: 'btn primary', disabled: !left || !S.profile || RW.loading, onclick: async () => { RW.loading = true; rwRerender(); try { await ensureDaily(); rwNextNew(); } catch (e) { RW.err = e.message; } RW.loading = false; rwRerender(); } }, RW.loading ? 'Picking words…' : 'Learn')),
      h('div', { class: 'row wrap' },
        h('div', { class: 'grow' }, h('h3', { text: 'Review' }), h('p', { class: 'muted', text: due.length ? due.length + ' word' + (due.length > 1 ? 's' : '') + ' due' : 'Nothing due' })),
        h('button', { class: 'btn primary', disabled: !due.length, onclick: () => { RW.done = 0; RW.right = 0; rwNextDue(); } }, 'Review time')),
      RW.done ? h('p', { class: 'hint', text: 'This round: ' + RW.right + ' of ' + RW.done + ' right.' }) : null,
      RW.err ? h('p', { class: 'err', text: RW.err }) : null));
    reput(root, ...kids); return;
  }
  const v = S.words[RW.lemma];
  if (!v) { RW.mode = null; renderWordReview(); return; }
  if (RW.mode === 'new') {
    const d = S.wmeta.day;
    kids.push(h('p', { class: 'rw-step', text: 'New word ' + (d.done.length + 1) + ' of ' + d.list.length }));
    if (RW.ask) {
      kids.push(h('div', { class: 'card' }, h('h2', { class: 'lk-word', text: v.w }), h('div', { class: 'row' }, ...playBtns(v.w)),
        h('p', { text: 'Do you already know this word well — can you use it when you speak?' }),
        h('div', { class: 'row' },
          h('button', { class: 'btn', onclick: async () => { v.status = 'known'; v.src = 'knew'; save(); try { await replaceDaily(RW.lemma); } catch (e) { RW.err = e.message; } rwNextNew(); } }, 'I know it — next word'),
          h('button', { class: 'btn primary', onclick: () => { RW.ask = false; rwRerender(); } }, 'Teach me'))));
    } else {
      RW.cardView ||= lookupCardView(v.w, { src: v.src, sentence: v.ctx });
      kids.push(v.ctx ? h('p', { class: 'muted' }, 'You met it here: ', wordify(v.ctx)) : null, RW.cardView,
        lookupReady(RW.lemma) ? useBox(RW.st, v.w, '', rwRerender, 'rw-new', () => {}) : null,
        h('div', { class: 'row' },
          h('button', { class: 'btn primary', onclick: () => { teachWord(RW.lemma); d.done.push(RW.lemma); save(); updateWordBadge(); markDay('wd'); rwNextNew(); } }, d.done.length + 1 >= d.list.length ? 'Done' : 'Next word'),
          h('button', { class: 'btn ghost', onclick: () => { RW.mode = null; rwRerender(); } }, 'Stop for now')));
    }
    reput(root, ...kids); return;
  }
  // review
  kids.push(h('p', { class: 'rw-step', text: due.length + (RW.result ? 0 : 0) + ' due' + (RW.done ? ' · ' + RW.right + ' of ' + RW.done + ' right so far' : '') }));
  if (RW.loading) kids.push(h('p', { class: 'thinking', text: 'Getting the card…' }));
  else if (RW.err) kids.push(h('p', { class: 'err', text: RW.err }));
  else {
    kids.push(h('div', { class: 'card rw-q' }, rwQuestion()));
    if (RW.result) {
      kids.push(h('p', { class: RW.result.ok ? 'good' : 'warn', text: RW.result.ok
        ? 'Right. ' + (S.words[RW.lemma]?.status === 'known' ? 'You know this word now.' : 'Next review in ' + REVIEW_DAYS[S.words[RW.lemma].step] + ' days.')
        : 'Not this time. The word is “' + (RW.card?.word || v.w) + '”. You will see it again tomorrow.' }));
      kids.push(lookupCardView(v.w, { compact: false, src: v.src }));
      kids.push(h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: rwNextDue }, wordsDue().length ? 'Next' : 'Finish'),
        h('button', { class: 'btn ghost', onclick: () => { RW.mode = null; rwRerender(); } }, 'Stop for now')));
    }
  }
  reput(root, ...kids);
}
const lookupReady = () => true;

/* ---------- My Words tab ---------- */
const MW = { filter: 'all', story: null, busy: false, err: '', answers: {} };
function weekWords() { const since = Date.now() - 7 * DAY_MS; return Object.entries(S.words).filter(([, v]) => (v.learned || v.t) >= since && v.src !== 'knew'); }
async function makeStory() {
  const picked = weekWords().slice(0, 12);
  const ws = picked.map(([k, v]) => v.w || k);
  if (ws.length < 2) { MW.err = 'Learn a few words this week first.'; renderMyWords(); return; }
  MW.busy = true; MW.err = ''; MW.answers = {}; renderMyWords();
  try {
    const lvl = S.profile?.levels?.listening || 'B1';
    MW.story = await aiText('Write a short story (120 to 180 words) for an adult learner at CEFR ' + lvl + ' listening level. Use all of these words naturally, each at least once: '
      + ws.join(', ') + '. Everyday life, past tense, simple clear sentences, a small surprise at the end. Then write 4 questions that check understanding of the story '
      + 'and of the words. JSON: {"title": "...", "story": "...", "questions": [{"q": "...", "options": ["three short answers"], "answer": 0}]}', { think: false });
    for (const [k] of picked) noteEncounter(k, 'story');
  } catch (e) { MW.err = e.message; }
  MW.busy = false; renderMyWords();
}
function renderMyWords() {
  const root = $('#view-words');
  const all = Object.entries(S.words).filter(([, v]) => v.src !== 'knew');
  const n = s => all.filter(([, v]) => v.status === s).length;
  const rows = all.filter(([, v]) => MW.filter === 'all' || v.status === MW.filter).sort((a, b) => (b[1].t || 0) - (a[1].t || 0));
  const kids = [h('header', { class: 'section-head' }, h('h2', { text: 'My words' }),
    h('p', { class: 'intro', text: 'A word counts as known after you get it right at the 30-day review. Meeting it 8 to 12 times in different places helps it stick.' }))];
  kids.push(h('div', { class: 'row wrap' },
    seg(['all', 'new', 'learning', 'known'], MW.filter, v => { MW.filter = v; renderMyWords(); },
      v => (v === 'all' ? 'All ' + all.length : v[0].toUpperCase() + v.slice(1) + ' ' + n(v))),
    h('span', { class: 'grow' }),
    h('button', { class: 'btn', disabled: MW.busy, onclick: makeStory }, MW.busy ? 'Writing…' : 'Story & quiz with this week’s words')));
  if (MW.err) kids.push(h('p', { class: 'err', text: MW.err }));
  if (MW.story?.story) {
    const s = MW.story;
    kids.push(h('div', { class: 'card story' }, h('h3', { text: s.title || 'Story' }), h('div', { class: 'row' }, ...playBtns(s.story)),
      h('p', { class: 'story-text' }, wordify(s.story)),
      (s.questions || []).map((q, qi) => h('div', { class: 'lk-check' }, h('p', { text: (qi + 1) + '. ' + q.q }),
        h('div', { class: 'row wrap' }, (q.options || []).map((o, i) => h('button', {
          class: 'btn' + (MW.answers[qi] === i ? (i === +q.answer ? ' done' : ' warn') : ''), disabled: MW.answers[qi] != null,
          onclick: () => { MW.answers[qi] = i; renderMyWords(); } }, String(o)))),
        MW.answers[qi] != null && MW.answers[qi] !== +q.answer ? h('p', { class: 'warn', text: 'Answer: ' + q.options[+q.answer] }) : null))));
  }
  if (!rows.length) kids.push(h('p', { class: 'hint', text: 'No words here yet. Look up a word above and tap Save, or miss a few in Dictation.' }));
  else kids.push(h('div', { class: 'table-wrap' }, h('table', { class: 'words-table' },
    h('thead', {}, h('tr', {}, ['Word', 'Status', 'Met it in', 'Added', 'Next review', 'Seen', ''].map(t => h('th', { text: t })))),
    h('tbody', {}, rows.map(([k, v]) => h('tr', {},
      h('td', {}, h('button', { class: 'linkish', onclick: () => openLookUp(v.w || k) }, v.w || k)),
      h('td', {}, h('span', { class: 'tag st-' + v.status, text: v.status })),
      h('td', { class: 'ctx' }, v.ctx ? wordify(v.ctx) : h('span', { class: 'muted', text: v.src === 'basic1000' ? 'Basic 1000' : v.src === 'list' ? 'Word list' : '' })),
      h('td', { class: 'mono', text: fmtDate(v.t) }),
      h('td', { class: 'mono', text: v.status === 'learning' ? fmtDate(v.due) : '' }),
      h('td', { class: 'mono', text: String(v.seen || 0) }),
      h('td', {}, h('button', { class: 'btn ghost icon-btn', title: 'Remove', 'aria-label': 'Remove', onclick: () => { removeWord(k); renderMyWords(); } }, ic('x')))))))));
  reput(root, ...kids);
}

/* ---------- Progress: words, recall, dictation, mistakes this week ---------- */
const WR = { busy: false, text: '', err: '' };
function weekStats() {
  const since = Date.now() - 7 * DAY_MS;
  const W = Object.values(S.words).filter(v => v.src !== 'knew');
  const answers = W.flatMap(v => (v.hist || []).filter(x => x[0] >= since));
  const dts = (S.dict?.sessions || []).filter(s => s.t >= since);
  const tags = {}; for (const s of dts) for (const [k, n] of Object.entries(s.tags || {})) tags[k] = (tags[k] || 0) + n;
  return {
    known: W.filter(v => v.status === 'known').length, learning: W.filter(v => v.status === 'learning').length, added: W.filter(v => v.t >= since).length,
    right: answers.filter(x => x[1]).length, answered: answers.length,
    dtOk: dts.reduce((a, s) => a + s.ok, 0), dtTotal: dts.reduce((a, s) => a + s.total, 0), dtN: dts.length,
    tags: Object.entries(tags).sort((a, b) => b[1] - a[1]),
    errs: Object.values(S.errs || {}).filter(e => e.seen?.some(x => x.t >= since)).map(e => e.title || e.key),
    redo: (S.redo || []).length,
  };
}
function dictByLevel() {
  const by = {};
  for (const s of S.dict?.sessions || []) (by[s.level] ||= { ok: 0, total: 0, n: 0 }), by[s.level].ok += s.ok, by[s.level].total += s.total, by[s.level].n++;
  return LEVELS.filter(l => by[l]).map(l => [l, by[l]]);
}
async function weeklyReport() {
  const w = weekStats();
  WR.busy = true; WR.err = ''; renderProgress();
  try {
    const facts = 'Words: ' + w.known + ' known, ' + w.learning + ' learning, ' + w.added + ' added this week. Word reviews this week: ' + w.right + ' right out of ' + w.answered + '. '
      + 'Dictation this week: ' + w.dtN + ' sessions, ' + w.dtOk + ' of ' + w.dtTotal + ' words right. Dictation misses by type: ' + (w.tags.map(([k, n]) => DT_TAGS[k] + ' ' + n).join(', ') || 'none') + '. '
      + 'Grammar habits seen in free speaking this week: ' + (w.errs.join('; ') || 'none') + '. Sentences waiting to be shadowed again: ' + w.redo + '. Days practised this week: ' + weekDays() + ' of 7.';
    const j = await aiText('Write a short weekly report for an English learner, from these numbers only (do not invent any): ' + facts
      + '\nThree short paragraphs in simple English: what went well, the one thing that held them back most, and the one thing to do next week (concrete and based on the biggest number above; keep their current dictation level, which is ' + (S.dict?.level || '?') + '). No headings, no lists. JSON: {"report": "..."}', { think: false });
    WR.text = j.report || '';
  } catch (e) { WR.err = e.message; }
  WR.busy = false; renderProgress();
}
function weekDays() { let n = 0; for (let k = 0; k < 7; k++) { const d = new Date(Date.now() - k * DAY_MS); if (Object.keys(S.days[ymd(d)] || {}).length) n++; } return n; }
function progressWordsSection() {
  const w = weekStats(), lv = dictByLevel();
  const stat = (n, label, sub) => h('div', { class: 'stat' }, h('b', { text: n }), h('span', { text: label }), sub ? h('span', { class: 'muted small', text: sub }) : null);
  return h('div', { class: 'section' },
    h('div', { class: 'row' }, h('h2', { class: 'grow', text: 'Words and listening' }),
      h('button', { class: 'btn', disabled: WR.busy, onclick: weeklyReport }, WR.busy ? 'Writing…' : 'Weekly report')),
    h('div', { class: 'stats' },
      stat(w.known, 'words known', w.learning + ' learning · ' + w.added + ' added this week'),
      stat(w.answered ? pct(w.right, w.answered) + '%' : '—', 'recall this week', w.right + ' of ' + w.answered + ' review answers right'),
      stat(w.dtTotal ? pct(w.dtOk, w.dtTotal) + '%' : '—', 'dictation this week', w.dtOk + ' of ' + w.dtTotal + ' words, ' + w.dtN + ' sessions'),
      stat(weekDays() + ' / 7', 'days practised this week')),
    lv.length ? h('table', { class: 'words-table' }, h('thead', {}, h('tr', {}, ['Dictation level', 'Sessions', 'Words right'].map(t => h('th', { text: t })))),
      h('tbody', {}, lv.map(([l, x]) => h('tr', {}, h('td', { text: l }), h('td', { class: 'mono', text: x.n }), h('td', { class: 'mono', text: pct(x.ok, x.total) + '% (' + x.ok + '/' + x.total + ')' }))))) : null,
    h('p', {}, h('b', { text: 'Top mistake types this week: ' }), w.tags.length ? w.tags.slice(0, 3).map(([k, n]) => DT_TAGS[k] + ' (' + n + ')').join(' · ') : 'no dictation yet this week'),
    WR.err ? h('p', { class: 'err', text: WR.err }) : null,
    WR.text ? h('div', { class: 'card story' }, WR.text.split(/\n+/).map(p => h('p', {}, wordify(p)))) : null);
}
