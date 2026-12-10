/* ================= progress evidence: weekly summary, milestones, chunks used in free speech =================
   Everything here is counted from saved recordings and the progress file. No scores, no estimates. */
const FREE_KINDS = ['talk', 'solo', 'r432', 'baseline', 'chat']; // speaking without a script
const DAY_MS = 864e5;

/* Chunk-book entries that are chunks (2–6 words), not word cloze cards or whole sentences. */
function bookChunks() {
  return Object.entries(S.srs).filter(([, v]) => !v.cloze && v.en && wordsOf(v.en).length >= 2 && wordsOf(v.en).length <= 6);
}
const CHUNK_SKIP = new Set(['someone', 'something', "someone's", "one's", 'sb', 'sth', 'a', 'an', 'the']);
/* Does the transcript contain the chunk? Each keyword by its stem, in order, within a few words of each other.
   Irregular verb forms count as their base (made a decision, took a break), and a 4-letter word drops a final e
   so make/take/have also match making/taking/having. */
const chunkStem = w => w.length > 4 ? w.slice(0, w.length - 2) : w.length === 4 ? w.replace(/e$/, '') : w;
function chunkIn(chunk, text) {
  const keys = wordsOf(chunk).filter(w => !CHUNK_SKIP.has(w)).map(chunkStem);
  if (!keys.length) return false;
  const ws = wordsOf(text), gap = 3, at = (w, k) => w.startsWith(k) || (IRREG[w] || '').startsWith(k);
  for (let i = 0; i < ws.length; i++) {
    if (!at(ws[i], keys[0])) continue;
    let j = i, ok = true;
    for (const k of keys.slice(1)) {
      let f = -1;
      for (let x = j + 1; x <= Math.min(ws.length - 1, j + 1 + gap); x++) if (at(ws[x], k)) { f = x; break; }
      if (f < 0) { ok = false; break; }
      j = f;
    }
    if (ok) return true;
  }
  return false;
}
/* First time each book chunk turned up in free speech at least 12 hours after it was added
   (so the same lesson that taught it doesn't count). Returns [{ id, en, zh, rec }] sorted by date. */
function chunkUses(recs) {
  const free = recs.filter(r => FREE_KINDS.includes(r.kind) && r.text && !r.metrics?.garbled).sort((a, b) => a.t - b.t);
  const out = [];
  for (const [id, v] of bookChunks()) {
    const rec = free.find(r => r.t >= (v.t || 0) + DAY_MS / 2 && chunkIn(v.en, r.text));
    if (rec) out.push({ id, en: v.en, zh: v.cue || '', rec });
  }
  return out.sort((a, b) => a.rec.t - b.rec.t);
}

const median = xs => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
/* The last 7 days against the 7 before. Returns plain lines; a line is left out when there is nothing to compare. */
function weekSummary(recs) {
  const now = Date.now(), wk = [now - 7 * DAY_MS, now], prev = [now - 14 * DAY_MS, now - 7 * DAY_MS];
  const inW = (t, w) => t >= w[0] && t < w[1];
  const dayT = d => new Date(d + 'T12:00:00').getTime();
  const lines = [];
  const days = w => Object.keys(S.days).filter(d => active(d) && inW(dayT(d), w)).length;
  lines.push({ k: 'days', text: 'Practised ' + days(wk) + (days(wk) === 1 ? ' day' : ' days') + ' (last week ' + days(prev) + ')' });

  const curve = recs.filter(inCurve);
  const parts = [];
  for (const x of METRICS) {
    const a = curve.filter(r => inW(r.t, prev)).map(r => r.metrics[x.k]), b = curve.filter(r => inW(r.t, wk)).map(r => r.metrics[x.k]);
    if (a.length < 2 || b.length < 2) continue;
    parts.push(x.zh + ' ' + median(a).toFixed(x.digits) + ' → ' + median(b).toFixed(x.digits) + ' ' + x.unit);
  }
  if (parts.length) lines.push({ k: 'metrics', text: 'Free speaking (median, last week → this week): ' + parts.join(', ') });

  const cats = {};
  for (const e of Object.values(S.errs)) for (const s of e.seen || []) {
    const c = cats[e.cat] || (cats[e.cat] = [0, 0]);
    if (inW(s.t, prev)) c[0]++; else if (inW(s.t, wk)) c[1]++;
  }
  const errParts = Object.entries(cats).filter(([, [a, b]]) => a || b).sort((x, y) => (y[1][0] - y[1][1]) - (x[1][0] - x[1][1]))
    .slice(0, 3).map(([c, [a, b]]) => (ERR_CATS[c] || c) + ' ' + a + ' → ' + b + ' times');
  if (errParts.length) lines.push({ k: 'errors', text: 'Mistakes found in your reviews (last week → this week): ' + errParts.join(', ') });

  const rp = (S.repairs || []).filter(r => inW(r.t, wk));
  if (rp.length) lines.push({ k: 'repairs', text: 'Fixed by yourself: ' + rp.filter(r => r.fixed).length + ' of ' + rp.length });

  const used = chunkUses(recs).filter(u => inW(u.rec.t, wk));
  if (used.length) lines.push({ k: 'chunks', text: 'First time used in free speaking: ' + used.map(u => '"' + u.en + '"').join(', ') });
  const nounUsed = used.filter(u => S.srs[u.id]?.nf);
  if (nounUsed.length) lines.push({ k: 'nouns', text: 'Of these, noun phrases: ' + Object.entries(NOUN_LINE).map(([k, zh]) => zh + ' ' + nounUsed.filter(u => S.srs[u.id].nf.line === k).length).join(', ') });
  return lines;
}

/* Noun cards per line: how many are in the book, and how many have turned up in free speech. Daily and work kept apart. */
function nounCounts(uses) {
  const out = {};
  for (const k of Object.keys(NOUN_LINE)) out[k] = {
    book: Object.values(S.srs).filter(v => v.nf?.line === k).length,
    used: uses.filter(u => S.srs[u.id]?.nf?.line === k).length,
  };
  return out;
}

/* Real tasks, each proven by the first recording that did it. rec is null until reached;
   `at` is set for the repair milestone, which has no single recording. */
function milestones(recs) {
  const free = recs.filter(r => FREE_KINDS.includes(r.kind) && r.metrics && !r.metrics.garbled).sort((a, b) => a.t - b.t);
  const mono = free.filter(r => r.kind !== 'chat');
  const first = f => free.find(f) || null;
  const recWords = r => (r.metrics?.words || 0) || wordsOf(r.text).length;
  const uses = chunkUses(recs);
  const fixed = (S.repairs || []).filter(r => r.fixed);
  return [
    { id: 'min1', title: 'Speak for 1 full minute without notes', how: 'In Talk to Yourself, 4/3/2 Retell or a baseline, one recording of 60 seconds or more and 80 words or more.', rec: mono.find(r => r.duration >= 60 && r.metrics.words >= 80) || null },
    { id: 'min2', title: 'Speak for 2 full minutes without notes', how: 'One recording of 120 seconds or more and 180 words or more (round 1 of 4/3/2 Retell is the easiest place).', rec: mono.find(r => r.duration >= 120 && r.metrics.words >= 180) || null },
    { id: 'research', title: 'Explain your research to a non-expert in 1 minute', how: 'The academic baseline recording on the Progress page, 100 words or more.', rec: mono.find(r => r.kind === 'baseline' && r.meta?.bid === 'research' && r.metrics.words >= 100) || null },
    { id: 'chat30', title: 'Say 30 words or more in one AI Chat turn', how: 'One answer in AI Chat of 30 words or more, not just a few words.', rec: first(r => r.kind === 'chat' && recWords(r) >= 30) },
    { id: 'fluent', title: 'Say 100 words or more with at most 2 um / uh per 100 words', how: 'One free-speaking recording of 100 words or more with 2 or fewer fillers per 100 words.', rec: mono.find(r => r.metrics.words >= 100 && r.metrics.fillers_per100 <= 2) || null },
    { id: 'chunk', title: 'Use a phrase you learned in free speaking', how: 'Say a phrase from Phrases on your own in AI Chat, 4/3/2 Retell or Talk to Yourself, after you learned it.', rec: uses[0]?.rec || null, note: uses[0] ? '"' + uses[0].en + '"' : '' },
    { id: 'task', title: 'Reach a goal in AI Chat', how: 'Every AI Chat scene has a goal. The summary at the end says whether you reached it.', rec: null, at: (S.chatTasks || []).find(x => x.done === 'yes')?.t ?? null, note: (S.chatTasks || []).find(x => x.done === 'yes')?.task ? ' (' + (S.chatTasks || []).find(x => x.done === 'yes').task + ')' : '' },
    { id: 'repair10', title: 'Fix 10 mistakes yourself', how: 'In a speaking lesson (after a hint) or in AI Chat (when you rephrase so they understand), fix yourself 10 times.', rec: null, at: fixed.length >= 10 ? fixed[9].t : null },
  ];
}

/* ================= 「进步证据」界面 =================
   All content comes from recordings already saved; this only lays it out. */
function evidenceSection(recs) {
  const box = h('div', { class: 'section ev' },
    h('h2', { text: 'Your progress in numbers' }),
    h('p', { class: 'hint', text: 'All counted from your recordings. No scores.' }));

  const week = h('div', { class: 'card ev-card' }, h('h3', { text: 'Last 7 days' }));
  for (const line of weekSummary(recs)) week.append(h('p', { text: line.text }));
  box.append(week);

  const done = [], todo = [];
  for (const m of milestones(recs)) (m.rec || m.at != null ? done : todo).push(m);
  const when = m => m.rec ? m.rec.t : m.at;
  done.sort((a, b) => when(a) - when(b));
  const day = t => {
    const d = new Date(t);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  };

  const milestoneList = h('div', { class: 'ev-list' });
  for (const m of done) {
    const rec = m.rec;
    milestoneList.append(h('div', { class: 'ev-item' },
      h('div', { class: 'row ev-line' },
        h('span', { class: 'tag good', text: 'Done' }),
        h('b', { class: 'ev-title' }, m.title, m.note ? h('span', { class: 'ev-note', text: m.note }) : null),
        h('span', { class: 'ev-date', text: rec ? rec.date : day(m.at) })),
      rec ? h('details', {},
        h('summary', { text: 'Listen to the recording' }),
        h('audio', { controls: true, preload: 'none', src: recAudio(rec.id) }),
        h('p', { class: 'small' }, wordify(rec.text || '', { mine: true, src: 'Milestone' }))) : null));
  }
  for (const m of todo) {
    milestoneList.append(h('div', { class: 'ev-item ev-todo' },
      h('div', { class: 'row ev-line' },
        h('span', { class: 'tag', text: 'Not yet' }),
        h('b', { class: 'ev-title', text: m.title })),
      h('p', { class: 'hint', text: m.how })));
  }
  box.append(h('div', { class: 'ev-block' }, h('h3', { text: 'What you have done' }), milestoneList));

  const uses = chunkUses(recs);
  const chunkBlock = h('div', { class: 'ev-block' },
    h('h3', { text: 'Phrases used in free speaking · ' + uses.length }));
  if (!uses.length) {
    chunkBlock.append(h('p', { class: 'hint', text: 'When you say a phrase from Phrases on your own in AI Chat, 4/3/2 Retell or Talk to Yourself, it is counted here.' }));
  } else {
    const shown = uses.length > 8 ? uses.slice(-8) : uses;
    const chunks = h('div', { class: 'ev-chunks' });
    for (const u of shown) {
      chunks.append(h('div', { class: 'ev-chunk' },
        h('b', { class: 'ev-en', text: u.en }),
        u.zh ? h('span', { class: 'ev-zh', text: u.zh }) : null,
        h('span', { class: 'ev-meta', text: u.rec.date + ' · ' + (KIND_ZH[u.rec.kind] || u.rec.kind) })));
    }
    chunkBlock.append(chunks);
    if (uses.length > shown.length) chunkBlock.append(h('p', { class: 'hint ev-more', text: (uses.length - shown.length) + ' more' }));
  }
  const nc = nounCounts(uses);
  if (nc.daily.book || nc.work.book) chunkBlock.append(h('p', { class: 'hint', text: 'Noun phrases · ' + Object.entries(NOUN_LINE).map(([k, zh]) => zh + ': ' + nc[k].book + ' in Phrases, ' + nc[k].used + ' used').join('; ') }));
  box.append(chunkBlock);

  return box;
}
