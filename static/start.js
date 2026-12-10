'use strict';
/* Start: the learner's exam scores -> three CEFR levels (written, listening, spoken), and which word list the daily 5 come from.

S.profile = { t, scores: { ielts: {r,l,w,s}, toefl: {scale: 'new'|'old', r,l,w,s}, pte: {r,l,w,s}, det: {r,l,w,s}, cet4: {total}, cet6: {total}, cetsp: {grade},
  self: {written, listening, spoken} }, levels: { written, listening, spoken }, why: { written, listening, spoken }, wordList: 'level' | 'basic1000' }
Conversions: IELTS (IELTS/Cambridge), TOEFL 1-6 and its 0-30 concordance (ETS, read 2026-12-10), PTE (Pearson) and Duolingo (DET) are the
publishers' own tables. CET has no official CEFR table: CET-4 is placed at B1 and CET-6 520+ at B2 by way of China's Standards of English
(CET-4 ~ CSE 4, CET-6 ~ CSE 5-6). The CET spoken test grades are our own estimate. */
const ST = { edit: false, draft: null, msg: '' };
const EXAMS = [
  { id: 'ielts', name: 'IELTS', parts: ['r', 'l', 'w', 's'], hint: 'band 0–9' },
  { id: 'toefl', name: 'TOEFL iBT', parts: ['r', 'l', 'w', 's'], hint: 'new 1–6 or old 0–30 per section' },
  { id: 'cet4', name: 'CET-4', parts: ['total'], hint: 'total score, out of 710' },
  { id: 'cet6', name: 'CET-6', parts: ['total'], hint: 'total score, out of 710' },
  { id: 'cetsp', name: 'CET Spoken Test', parts: ['grade'], hint: 'grade A, B, C or D' },
  { id: 'pte', name: 'PTE Academic', parts: ['r', 'l', 'w', 's'], hint: '10–90 per skill' },
  { id: 'det', name: 'Duolingo English Test', parts: ['r', 'l', 'w', 's'], hint: '10–160 per subscore' },
];
const PART_NAME = { r: 'Reading', l: 'Listening', w: 'Writing', s: 'Speaking', total: 'Total', grade: 'Grade' };
const band = (x, cuts) => { for (const [min, l] of cuts) if (x >= min) return l; return 'A1'; };
const TOEFL_OLD = { // lowest 0-30 section score for each 1-6 band, ETS concordance
  r: [[29, 6], [27, 5.5], [24, 5], [22, 4.5], [18, 4], [12, 3.5], [6, 3], [4, 2.5], [3, 2], [2, 1.5], [0, 1]],
  l: [[28, 6], [26, 5.5], [22, 5], [20, 4.5], [17, 4], [13, 3.5], [9, 3], [6, 2.5], [4, 2], [2, 1.5], [0, 1]],
  w: [[29, 6], [27, 5.5], [24, 5], [21, 4.5], [17, 4], [15, 3.5], [13, 3], [11, 2.5], [7, 2], [3, 1.5], [0, 1]],
  s: [[28, 6], [27, 5.5], [25, 5], [23, 4.5], [20, 4], [18, 3.5], [16, 3], [13, 2.5], [10, 2], [5, 1.5], [0, 1]],
};
const toeflNew = b => band(b, [[6, 'C2'], [5, 'C1'], [4, 'B2'], [3, 'B1'], [2, 'A2'], [1, 'A1']]);
function toCefr(exam, part, v, scale) {
  if (exam === 'cetsp') return { A: 'B2', B: 'B1', C: 'A2', D: 'A1' }[String(v).trim().toUpperCase()] || null;
  const x = parseFloat(v); if (!isFinite(x)) return null;
  switch (exam) {
    case 'ielts': return x > 9 ? null : band(x, [[8.5, 'C2'], [7, 'C1'], [5.5, 'B2'], [4, 'B1'], [0, 'A2']]);
    case 'toefl': {
      if (scale === 'old' || x > 6) { const b = (TOEFL_OLD[part] || TOEFL_OLD.r).find(([min]) => x >= min); return x > 30 ? null : toeflNew(b ? b[1] : 1); }
      return toeflNew(x);
    }
    case 'pte': return band(x, [[85, 'C2'], [76, 'C1'], [59, 'B2'], [43, 'B1'], [30, 'A2'], [0, 'A1']]);
    case 'det': return band(x, [[155, 'C2'], [130, 'C1'], [100, 'B2'], [60, 'B1'], [0, 'A2']]);
    case 'cet4': return x > 710 ? null : band(x, [[425, 'B1'], [0, 'A2']]);
    case 'cet6': return x > 710 ? null : band(x, [[520, 'B2'], [0, 'B1']]);
  }
  return null;
}
const SELF = {
  written: ['I can read signs and very short notes.', 'I can read short, simple emails and messages.', 'I can read clear texts about everyday topics and my field.',
    'I can read articles and reports and get the details.', 'I can read long, difficult texts without much trouble.', 'I can read almost anything with ease.'],
  listening: ['I catch only single words and very slow phrases.', 'I can follow slow, clear speech about simple everyday things.', 'I can follow clear everyday talk when people speak at a normal speed.',
    'I can follow most talks and TV shows on familiar topics.', 'I can follow fast speech and films without much effort.', 'I understand anything, even fast native speech with accents.'],
  spoken: ['I can say a few words and very simple sentences.', 'I can handle simple, short exchanges, slowly.', 'I can talk about everyday things, but I often stop to find words.',
    'I can keep a conversation going and explain my view.', 'I can speak fluently, without searching for words much.', 'I can speak as easily and precisely as in my first language.'],
};
/* Levels from the scores; the highest score for a skill wins. */
function stLevels(sc) {
  const got = { written: [], listening: [], spoken: [] };
  for (const ex of EXAMS) {
    const v = sc[ex.id]; if (!v) continue;
    for (const p of ex.parts) {
      if (v[p] == null || v[p] === '') continue;
      const l = toCefr(ex.id, p, v[p], v.scale); if (!l) continue;
      const label = ex.name + ' ' + (p === 'total' || p === 'grade' ? '' : PART_NAME[p].toLowerCase() + ' ') + v[p] + ' → ' + l;
      const skills = p === 'r' || p === 'w' ? ['written'] : p === 'l' ? ['listening'] : p === 's' || p === 'grade' ? ['spoken'] : ['written', 'listening'];
      for (const k of skills) got[k].push([l, label]);
    }
  }
  if (sc.self) for (const k of Object.keys(got)) if (sc.self[k] && !got[k].length) got[k].push([sc.self[k], 'your own estimate → ' + sc.self[k]]);
  const out = { levels: {}, why: {} };
  for (const k of Object.keys(got)) {
    const best = got[k].sort((a, b) => lvlIdx(b[0]) - lvlIdx(a[0]))[0];
    if (best) { out.levels[k] = best[0]; out.why[k] = best[1]; }
  }
  if (!out.levels.written && (out.levels.listening || out.levels.spoken)) { out.levels.written = out.levels.listening || out.levels.spoken; out.why.written = 'same as your listening'; }
  if (out.levels.written && !out.levels.listening) { out.levels.listening = LEVELS[Math.max(0, lvlIdx(out.levels.written) - 1)]; out.why.listening = 'one level below written (no listening score)'; }
  if (out.levels.written && !out.levels.spoken) { out.levels.spoken = LEVELS[Math.min(2, Math.max(0, lvlIdx(out.levels.written) - 1))]; out.why.spoken = 'one level below written, at most B1 (no speaking score) — the speaking check can tell you more'; }
  return out;
}
function startEdit() { ST.edit = true; ST.draft = null; setTab('today'); }
function renderStart(root) {
  const prev = S.profile;
  const d = ST.draft ||= { scores: JSON.parse(JSON.stringify(prev?.scores || {})), wordList: prev?.wordList || 'level', over: { ...(prev?.over || {}) } };
  const sc = d.scores;
  const res = stLevels(sc);
  for (const k of Object.keys(d.over)) if (d.over[k]) { res.levels[k] = d.over[k]; res.why[k] = 'set by you'; }
  const rerender = () => renderStart(root);
  const examBox = ex => {
    const on = !!sc[ex.id];
    const kids = [h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: on, onchange: e => { if (e.target.checked) sc[ex.id] = ex.id === 'toefl' ? { scale: 'new' } : {}; else delete sc[ex.id]; rerender(); } }),
      h('b', { text: ex.name }), h('span', { class: 'muted small', text: ex.hint }))];
    if (on) {
      const v = sc[ex.id];
      kids.push(h('div', { class: 'row wrap st-parts' },
        ex.id === 'toefl' ? seg(['new', 'old'], v.scale || 'new', s => { v.scale = s; rerender(); }, s => (s === 'new' ? '1–6 (since 2026)' : '0–30 (before 2026)')) : null,
        ex.parts.map(p => h('label', { class: 'st-part' }, PART_NAME[p],
          h('input', { type: 'text', inputmode: ex.id === 'cetsp' ? 'text' : 'decimal', value: v[p] ?? '', size: ex.id === 'cetsp' ? 2 : 5,
            onchange: e => { v[p] = e.target.value.trim(); rerender(); } }),
          v[p] ? h('span', { class: 'tag', text: toCefr(ex.id, p, v[p], v.scale) || '?' }) : null))));
    }
    return h('div', { class: 'st-exam' + (on ? ' on' : '') }, kids);
  };
  const selfBox = h('div', { class: 'st-exam' + (sc.self ? ' on' : '') },
    h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: !!sc.self, onchange: e => { if (e.target.checked) sc.self = {}; else delete sc.self; rerender(); } }),
      h('b', { text: 'No recent score' }), h('span', { class: 'muted small', text: 'pick the sentence that sounds most like you' })),
    sc.self ? ['written', 'listening', 'spoken'].map(k => h('label', { class: 'st-self' }, h('span', { class: 'lk-label', text: k === 'written' ? 'Reading' : k[0].toUpperCase() + k.slice(1) }),
      h('select', { onchange: e => { sc.self[k] = e.target.value; rerender(); } }, h('option', { value: '' }, '—'),
        SELF[k].map((t, i) => h('option', { value: LEVELS[i], selected: sc.self[k] === LEVELS[i] }, t))))) : null);
  const lvlRow = k => h('div', { class: 'st-level' }, h('span', { class: 'lk-label', text: { written: 'Written', listening: 'Listening', spoken: 'Spoken' }[k] }),
    h('select', { onchange: e => { d.over[k] = e.target.value || null; rerender(); } }, h('option', { value: '' }, res.levels[k] ? res.levels[k] + ' (from your scores)' : '—'),
      LEVELS.map(l => h('option', { value: l, selected: d.over[k] === l }, l))),
    h('span', { class: 'muted small', text: res.why[k] || '' }));
  const ready = res.levels.written && res.levels.listening && res.levels.spoken;
  reput(root, 
    h('header', { class: 'lesson-head' }, h('h2', { class: 'lesson-title', text: prev ? 'Your levels' : 'Welcome to Echo' }),
      h('p', { class: 'intro', text: 'Everything in Echo is in English. Tell us your English scores first, so the words, the dictation and the speaking lessons start at the right level. Keep paper and a pen next to you: you write by hand in Dictation and when you learn new words.' })),
    h('div', { class: 'card' }, h('h3', { text: 'Your scores' }), h('p', { class: 'hint', text: 'Fill in any you have. The best recent one counts for each skill.' }), EXAMS.map(examBox), selfBox),
    h('div', { class: 'card' }, h('h3', { text: 'Your levels' }), lvlRow('written'), lvlRow('listening'), lvlRow('spoken'),
      h('p', { class: 'hint', text: 'Written sets your daily new words. Listening sets your dictation level. Spoken records your level — Stage 1 speaking lessons are ready now, and higher stages are being added.' }),
      S.rb?.place ? h('p', { class: 'hint', text: 'Your speaking check on ' + S.rb.place.date + ' says: start at level ' + S.rb.place.start + ' of 6.' }) : null,
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: () => { if (typeof startPlacement === 'function') { ST.edit = false; setTab('today'); startPlacement(); } } }, S.rb?.place ? 'Redo speaking check' : 'Take the 10-minute speaking check'),
        S.rb?.place && typeof viewSavedPlacement === 'function' ? h('button', { class: 'btn ghost', onclick: () => { ST.edit = false; setTab('today'); viewSavedPlacement(); } }, 'View result') : null)),
    h('div', { class: 'card' }, h('h3', { text: 'Your 5 new words a day come from' }),
      seg(['level', 'basic1000'], d.wordList, v => { d.wordList = v; rerender(); }, v => (v === 'level' ? 'Words at my level' : 'Basic 1000')),
      h('p', { class: 'hint', text: d.wordList === 'basic1000'
        ? 'The 1,000 most common English words, in order. Best if speaking still feels hard: these are the words you need most.'
        : 'Words at your written level (' + (res.levels.written || '?') + ') and up. You can skip any word you already know.' })),
    h('div', { class: 'row' },
      h('button', { class: 'btn primary', disabled: !ready, onclick: () => {
        S.profile = { t: Date.now(), scores: sc, over: d.over, levels: res.levels, why: res.why, wordList: d.wordList };
        const st = dtState(); if (!st.sessions.length || ST.edit) st.level = res.levels.listening;
        ST.edit = false; ST.draft = null; save(); renderHeader(); setTab('today');
      } }, prev ? 'Save' : 'Start'),
      prev ? h('button', { class: 'btn ghost', onclick: () => { ST.edit = false; ST.draft = null; setTab('today'); } }, 'Cancel') : null,
      ready ? null : h('span', { class: 'hint', text: 'Add at least one score, or pick the sentences under “No recent score”.' })));
}

/* The daily loop at the top of Today: dictation, the 5 new words, due reviews, then the speaking lesson below. */
function todayPlan() {
  const L = S.profile?.levels || {};
  const dtToday = (S.dict?.sessions || []).filter(s => s.date === today());
  const rbToday = (S.rb?.log || []).filter(x => x && x.date === today());
  const left = dailyLeft(), due = wordsDue().length, nPh = dueList().length, nFix = errDueList().length;
  const plural = (n, w) => n + ' ' + w + (n > 1 ? 's' : '');
  const revParts = [due && plural(due, 'word'), nPh && plural(nPh, 'phrase'), nFix && plural(nFix, 'fix-it item')].filter(Boolean);
  const revTab = due ? 'review' : nPh ? 'chunks' : nFix ? 'errors' : null;
  const step = (n, title, sub, done, action, label) => h('div', { class: 'tp-step' + (done ? ' done' : '') },
    h('span', { class: 'tp-n', text: done ? '✓' : String(n) }),
    h('div', { class: 'grow' }, h('b', { text: title }), h('p', { class: 'muted small', text: sub })),
    action ? h('button', { class: 'btn' + (done ? ' ghost' : ' primary'), onclick: typeof action === 'function' ? action : () => setTab(action) }, label) : null);
  const jumpLesson = () => {
    const el = document.getElementById('rbLessonAnchor');
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  return h('section', { class: 'card today-plan' },
    h('div', { class: 'row wrap' }, h('h3', { class: 'grow', text: 'Today' }),
      h('span', { class: 'muted small', text: 'Written ' + (L.written || '?') + ' · Listening ' + (S.dict?.level || L.listening || '?') + ' · Spoken ' + (L.spoken || '?') }),
      h('button', { class: 'btn ghost', onclick: startEdit }, 'Change')),
    step(1, 'Dictation', dtToday.length ? 'Done: ' + Math.round(dtToday[dtToday.length - 1].acc * 100) + '% of words right' : '8 sentences at your level, about 7 minutes. Paper and a pen ready.', dtToday.length > 0, 'dictation', dtToday.length ? 'Again' : 'Start'),
    step(2, '5 new words', left ? left + ' of 5 to go. Write each word and your sentence on paper.' : 'All 5 learned', !left, 'review', left ? 'Learn' : 'See them'),
    step(3, 'Review', revParts.length ? revParts.join(' · ') + ' due' : 'Nothing due', !revParts.length, revTab, 'Review'),
    step(4, 'Speaking lesson', rbToday.length ? 'Done: ' + plural(rbToday.length, 'lesson') + ' today' : 'Below: say it, don’t read it (25 min, or skip on busy days).', rbToday.length > 0, jumpLesson, rbToday.length ? 'More' : 'Go'));
}

/* Settings: levels, word list, and opening Echo every morning at 8:00. */
function settingsLearning(status) {
  const L = S.profile?.levels || {};
  const msg = h('span', { class: 'hint' });
  return h('div', { class: 'prov' }, h('h3', { text: 'Learning' }),
    h('p', {}, 'Written ', h('b', { text: L.written || '?' }), ' · Listening ', h('b', { text: S.dict?.level || L.listening || '?' }), ' · Spoken ', h('b', { text: L.spoken || '?' }),
      ' · New words from ', h('b', { text: S.profile?.wordList === 'basic1000' ? 'Basic 1000' : 'words at my level' })),
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: startEdit }, 'Change scores and levels'),
      S.prefs.guided ? h('button', { class: 'btn ghost', onclick: () => { delete S.prefs.guided; save(); setTab('today'); } }, 'Show the get-started list again') : null),
    !status?.platform || status.platform === 'darwin'
      ? h('label', { class: 'row' }, h('input', { type: 'checkbox', checked: !!status?.morning, onchange: async e => {
        const on = e.target.checked; msg.textContent = '…';
        try { await post('/api/morning', { on }); msg.textContent = on ? 'Echo will open every day at 8:00.' : 'Turned off.'; }
        catch (er) { e.target.checked = !on; msg.textContent = er.message; }
      } }), 'Open Echo every morning at 8:00', msg)
      : null);
}
