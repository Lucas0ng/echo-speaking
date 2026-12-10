'use strict';
/* 个人错误日志：数据和调度。页面在 app.js 的「错误本」。

S.errs[key] = {
  key, cat, title, rule,
  status: 'active' | 'queued' | 'done',   // at most ERR_MAX_ACTIVE active at once
  seen: [{ t, said, better, src }],        // each time the AI found it in free speech
  tries: [{ t, zh (the drill cue), said, ok, note, better, due }],  // deploy / recheck attempts; due = was it a scheduled recheck; ok null = unsure, not counted
  drills: [{ cue, en, zh }],               // English situation cues whose answer needs this pattern (zh = same text as cue, kept for app.js) (made on first practice)
  due: null | ms,   // null: needs a deploy now (fresh, or failed); otherwise when the 48 h recheck opens
  t, act, grad,     // created, activated, graduated
}
One fix cycle: deploy right away (say a new sentence with the pattern) → recheck after 48 h → pass = graduated.
A failed recheck, or the error showing up again in free speech, starts the cycle over.
*/
const ERR_MAX_ACTIVE = 5, ERR_GAP = 48 * 3600e3;
const ERR_CATS = {
  article: 'Articles', tense: 'Tense', agreement: 'Agreement', plural: 'Singular/plural', preposition: 'Prepositions',
  word_choice: 'Word choice', collocation: 'Collocation', word_order: 'Word order', missing_word: 'Missing word', other: 'Other',
};
const errSlug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
const errList = st => Object.values(S.errs).filter(e => !st || e.status === st);
function errPromote() {
  const q = errList('queued').sort((a, b) => b.seen.length - a.seen.length || a.t - b.t);
  while (errList('active').length < ERR_MAX_ACTIVE && q.length) Object.assign(q.shift(), { status: 'active', act: Date.now(), due: null });
}
/* Text to append to a review prompt so the AI also returns `errors` in its JSON. */
function errPromptPart() {
  const known = Object.values(S.errs).sort((a, b) => b.t - a.t).slice(0, 40).map(e => e.key + ' = ' + (e.title || e.key.replace(/-/g, ' '))).join('\n');
  return '\nAlso include "errors": the 1–3 grammar or word-choice errors in the learner\'s speech that most hurt understanding or look like habits (not one-off slips). '
    + 'Skip pronunciation, punctuation, capitalisation and anything that could be a speech-to-text mishearing. Empty list if there are none.\n'
    + 'Each: {"key": "short-english-slug naming the error pattern, e.g. missing-3sg-s", "cat": one of ' + Object.keys(ERR_CATS).map(k => '"' + k + '"').join(' | ')
    + ', "title": "short English name of the error pattern, max 6 words", "rule": "one simple English sentence with a correct example", "said": "the learner\'s exact words", "better": "the corrected words"}.\n'
    + (known ? 'If an error is the same pattern as one already in the learner\'s log, reuse its key exactly:\n' + known + '\n' : '');
}
/* Merge errors found by the AI into the log. Returns the keys touched. */
function errIngest(list, src) {
  if (!Array.isArray(list)) return [];
  const now = Date.now(), out = [];
  for (const x of list.slice(0, 3)) {
    const key = errSlug(x?.key); if (!key || !x.said) continue;
    let e = S.errs[key];
    if (!e) e = S.errs[key] = { key, cat: ERR_CATS[x.cat] ? x.cat : 'other', title: String(x.title || key.replace(/-/g, ' ')), rule: String(x.rule || ''), status: 'queued', seen: [], tries: [], drills: [], due: null, t: now, act: null, grad: null };
    e.seen.push({ t: now, said: String(x.said).slice(0, 300), better: String(x.better || '').slice(0, 300), src: src || '' });
    if (e.status === 'done') { e.status = 'queued'; e.grad = null; }
    else if (e.status === 'active') e.due = null; // came back in free speech: deploy again
    out.push(key);
  }
  errPromote(); save();
  return out;
}
/* What to practise now: active errors that need a deploy, then those whose recheck is open. */
function errDueList() {
  const now = Date.now();
  return errList('active').filter(e => e.due == null || e.due <= now).sort((a, b) => (a.due ?? 0) - (b.due ?? 0));
}
async function errDrills(e) {
  if (e.drills?.length && !e.drills.some(d => /[\u3400-\u9fff]/.test(d.cue || d.zh || ''))) return e.drills; // drills made before the English-only switch are made again
  const ex = e.seen.slice(-3).map(s => '"' + s.said + '" → "' + s.better + '"').join('\n');
  const j = await aiText(LEARNER + '\n\nThe learner keeps making this error: ' + (e.title || e.key.replace(/-/g, ' ')) + ' (' + e.cat + '). Rule: ' + (e.rule || '') + '\nWhat they said:\n' + ex
    + '\nWrite 4 short English situation cues (two about daily life, two about study or research life), for example "At a café. Ask for a coffee.", where a natural spoken answer needs this exact pattern, so saying it aloud tests whether the error is fixed. The cue must not contain the answer. Use different words from the examples. Each answer under 15 words.\nJSON: {"drills": [{"cue": "...", "en": "..."}]}', { think: false });
  e.drills = (j?.drills || []).filter(d => d?.cue && d?.en).slice(0, 4).map(d => ({ cue: String(d.cue), zh: String(d.cue), en: String(d.en) }));
  if (!e.drills.length) throw new Error('The AI did not make good practice questions. Please try again.');
  save(); return e.drills;
}
/* Next drill to use: the one least recently tried. */
function errNextDrill(e) {
  const last = c => Math.max(0, ...e.tries.filter(t => t.zh === c).map(t => t.t));
  return [...(e.drills || [])].sort((a, b) => last(a.zh || a.cue) - last(b.zh || b.cue))[0] || null;
}
/* Words of a sentence, lowercased, for checking that a quote really comes from it. */
const errWords = s => String(s || '').toLowerCase().replace(/[’‘]/g, "'").replace(/[^a-z0-9' ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
/* Judge a spoken answer: local rules first, then the AI, then a check on the AI's answer.
   unsure = this attempt says nothing either way (too short, not English, pattern not used, or a pass the AI could not
   point at in their words), so it does not move the fix cycle; only a clear pass or a clear miss does. */
async function errJudge(e, drill, said) {
  const unsure = note => ({ ok: false, unsure: true, note, better: '' });
  if (/[\u3400-\u9fff]/.test(said)) return unsure('I heard another language. Please say it again in English.');
  const words = errWords(said);
  if (words.length < 3) return unsure('Too short to tell. Say a full sentence.');
  const j = await aiText(LEARNER + '\n\nThe learner is fixing a recurring error: ' + (e.title || e.key.replace(/-/g, ' ')) + '. Rule: ' + (e.rule || '')
    + '\nThey were asked to say an answer for this situation: ' + (drill.cue || drill.zh) + '\nOne good answer: ' + drill.en
    + '\nSpeech-to-text of what they said (ignore punctuation, capitalisation and obvious mishearings; a different sentence is fine if it is correct):\n"' + said + '"\n'
    + 'Judge ONLY this pattern. Other mistakes do not fail it.\n'
    + 'JSON: {"used": true if their sentence contains a place where this pattern is needed, false if it avoids the pattern entirely, '
    + '"ok": true if every such place is right, "evidence": "the words from THEIR sentence where the pattern appears, copied exactly, 1–6 words", '
    + '"note": "one short simple English sentence: is this point right and why; you may mention another clear mistake", "better": "their sentence, corrected"}');
  const note = String(j?.note || ''), better = String(j?.better || '');
  if (j?.used === false) return { ...unsure('This sentence does not use the pattern, so it does not count. Try one that needs it.' + (note ? ' ' + note : '')), better };
  // A pass must point at where the pattern is in their own words; a miss needs no proof to count against nothing.
  const ev = errWords(j?.evidence);
  const found = ev.length > 0 && (' ' + words.join(' ') + ' ').includes(' ' + ev.join(' ') + ' ');
  if (j?.ok && !found) return { ...unsure('The AI could not point to the pattern in your sentence, so this try does not count.' + (note ? ' ' + note : '')), better };
  return { ok: !!j.ok, unsure: false, note, better, evidence: ev.join(' ') };
}
/* Record an attempt and move the error along its fix cycle. Returns 'deployed' | 'graduated' | 'again' | 'practice' | 'unsure'. */
function errRecord(e, drill, said, verdict) {
  const now = Date.now(), sched = e.due != null && e.due <= now, deploy = e.due == null;
  e.tries.push({ t: now, zh: drill.zh || drill.cue, said, ok: verdict.unsure ? null : verdict.ok, note: verdict.note, better: verdict.better, due: sched });
  let r = 'practice';
  if (verdict.unsure) r = 'unsure';
  else if (deploy && verdict.ok) { e.due = now + ERR_GAP; r = 'deployed'; }
  else if (sched && verdict.ok) { Object.assign(e, { status: 'done', grad: now, due: null }); errPromote(); r = 'graduated'; }
  else if (!verdict.ok && (deploy || sched)) { e.due = null; r = 'again'; }
  save(); return r;
}
/* For charts: occurrences per ISO week (Monday date) for one error, and cumulative graduations by day. */
function errWeekly(e) {
  const by = {};
  for (const s of e.seen) { const d = new Date(s.t); d.setDate(d.getDate() - (d.getDay() + 6) % 7); const k = ymd(d); by[k] = (by[k] || 0) + 1; }
  return Object.keys(by).sort().map(x => ({ x, y: by[x] }));
}
function errGradCurve() {
  const days = errList('done').map(e => ymd(new Date(e.grad))).sort();
  return days.reduce((a, d) => { if (a.length && a[a.length - 1].x === d) a[a.length - 1].y++; else a.push({ x: d, y: (a.length ? a[a.length - 1].y : 0) + 1 }); return a; }, []);
}

/* Shadowing misses: sentences shadowed with words missing or unclear land here to shadow again.
   S.redo = [{ ref, clip: { path, s, e } | null, src, t, missed: [words], tries: [{ t, score }] }]. Two takes at 85% or more and it leaves the list. */
const REDO_IN = 75, REDO_OK = 85;
function shadowMisses(ref, a, src, clip) {
  if (!Array.isArray(S.redo)) S.redo = [];
  const missed = a.toks.filter((t, k) => a.hit[k] !== true).map(t => t.replace(/[^A-Za-z'’-]/g, '')).filter(Boolean);
  const cur = S.redo.find(x => x.ref === ref);
  if (cur) { cur.tries.push({ t: Date.now(), score: a.score }); redoSettle(cur); save(); return; }
  if (a.score >= REDO_IN || !missed.length) return;
  S.redo.push({ ref, clip: clip || null, src: src || '', t: Date.now(), missed: missed.slice(0, 8), tries: [{ t: Date.now(), score: a.score }] });
  save();
}
function redoSettle(x) {
  const good = x.tries.filter(t => t.score >= REDO_OK).length;
  if (good >= 2) S.redo = S.redo.filter(y => y !== x);
}
const RD = { busy: null, res: {} };
async function redoTake(x, blob) {
  RD.busy = x.ref; renderErrors();
  try {
    const j = await sttFull(blob, x.ref, { kind: 'shadow', meta: { src: 'Fix-it List', ref: x.ref } });
    const a = align(x.ref, j.text, j.words);
    RD.res[x.ref] = { heard: j.text, words: j.words, score: a.score };
    x.tries.push({ t: Date.now(), score: a.score }); redoSettle(x); save(); markDay('er');
  } catch (e) { RD.res[x.ref] = { error: e.message }; }
  RD.busy = null; renderErrors();
}
function redoSection() {
  const list = (S.redo || []).slice().sort((a, b) => a.t - b.t);
  if (!list.length) return null;
  return h('section', { class: 'card' }, h('h3', { text: 'Sentences to shadow again' }),
    h('p', { class: 'hint', text: 'From your shadowing: sentences where words were missing or unclear. Two takes at ' + REDO_OK + '% or more and a sentence leaves the list.' }),
    list.slice(0, 12).map(x => {
      const r = RD.res[x.ref];
      return h('div', { class: 'redo-item' },
        h('p', {}, wordify(x.ref)),
        h('p', { class: 'muted small', text: 'Unclear: ' + x.missed.join(', ') + ' · best so far ' + Math.max(...x.tries.map(t => t.score)) + '%' + (x.src ? ' · ' + x.src : '') }),
        h('div', { class: 'row' },
          x.clip ? h('button', { class: 'btn', onclick: e => dtPlay({ text: x.ref, clip: x.clip }, 1, e.currentTarget) }, ic('speak'), 'Original') : playBtns(x.ref)[0],
          x.clip ? h('button', { class: 'btn ghost', onclick: e => dtPlay({ text: x.ref, clip: x.clip }, 0.75, e.currentTarget) }, 'Slow') : playBtns(x.ref)[1],
          recButton('err-redo-' + x.t, renderErrors, blob => redoTake(x, blob), ['Shadow it', 'Stop']),
          h('button', { class: 'btn ghost', title: 'Remove', onclick: () => { S.redo = S.redo.filter(y => y !== x); save(); renderErrors(); } }, ic('x'))),
        RD.busy === x.ref ? h('p', { class: 'thinking', text: 'Listening…' }) : r?.error ? h('p', { class: 'err', text: r.error }) : r ? diffView(x.ref, r.heard, r.words) : null);
    }));
}
