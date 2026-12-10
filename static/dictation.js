'use strict';
/* Dictation: hear a sentence (at most 3 plays, Slow only after the first), type it, compare word by word,
   tag every miss, shadow it once. Level-up after 3 sessions in a row at 90% or more.

S.dict = { level: 'A2', sessions: [{ t, date, level, n, ok, total, acc, tags: {new, missed, linking, ending, spelling}, src }] }
Material: sentences written for the learner's level (with words they are learning) and read by rotating voices;
from B2 up, half the session is real speech from the shadowing lessons; or sentences from an imported text. */
const DT_N = 8, DT_MAX_PLAYS = 3, DT_UP = 0.9;
const DT_TAGS = { new: 'new word', missed: 'known word I didn’t catch', linking: 'linking / weak form', ending: 'grammar ending', spelling: 'spelling' };
const DT_VOICES = ['Ava_v3.1', 'Andy_v3.1', 'Brian_v3.1', 'Abby_v3.1', 'David_v3.1', 'Beth_v3.1'];
const WEAK_WORDS = new Set('a an the of to and or have has had is are was were am be been can could would will shall should do does did for at in on from that as some but them him her his your you it its there than then just'.split(' '));
const REDUCED = { wanna: ['want', 'to'], gonna: ['going', 'to'], gotta: ['got', 'to'], hafta: ['have', 'to'], kinda: ['kind', 'of'], sorta: ['sort', 'of'], lotta: ['lot', 'of'], lemme: ['let', 'me'], gimme: ['give', 'me'], dunno: ['don\'t', 'know'], outta: ['out', 'of'] };
const CONTR = { "i'm": 'i am', "you're": 'you are', "we're": 'we are', "they're": 'they are', "he's": 'he is', "she's": 'she is', "it's": 'it is', "that's": 'that is', "there's": 'there is', "what's": 'what is', "i've": 'i have', "you've": 'you have', "we've": 'we have', "they've": 'they have', "i'll": 'i will', "you'll": 'you will', "we'll": 'we will', "they'll": 'they will', "i'd": 'i would', "you'd": 'you would', "don't": 'do not', "doesn't": 'does not', "didn't": 'did not', "can't": 'cannot', "won't": 'will not', "isn't": 'is not', "aren't": 'are not', "wasn't": 'was not', "weren't": 'were not', "haven't": 'have not', "hasn't": 'has not', "couldn't": 'could not', "wouldn't": 'would not', "shouldn't": 'should not', "let's": 'let us' };
const NUMS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];

const DT = { on: false, items: [], i: 0, plays: 0, slow: 0, typed: '', res: null, shadow: null, busy: '', err: '', results: [], src: '', summary: null, why: {} };
function dtState() { return (S.dict ||= { level: S.profile?.levels?.listening || 'A2', sessions: [] }); }
function dtRerender() { if (TAB === 'dictation') renderDictation(); }

/* ---------- material ---------- */
function learningWords(n) {
  return Object.entries(S.words).filter(([, v]) => v.status === 'learning' || v.status === 'new').sort((a, b) => (a[1].seen || 0) - (b[1].seen || 0)).slice(0, n).map(([k, v]) => v.w || k);
}
async function dtWritten(n, level) {
  const targets = learningWords(Math.min(4, n));
  const len = { A1: '5 to 9', A2: '6 to 12', B1: '9 to 16', B2: '12 to 20', C1: '14 to 24', C2: '14 to 26' }[level] || '9 to 16';
  const j = await aiText('Write ' + n + ' sentences for a dictation exercise for an adult learner whose listening level is CEFR ' + level + '.\n'
    + 'Each sentence has ' + len + ' words. Natural spoken American English about everyday life, study and work, the kind of thing people really say. '
    + 'At least 98% of the words must be words a ' + level + ' learner already knows. Use contractions, small grammar words and endings (-s, -ed) the way people really speak, because the learner must learn to hear them. '
    + (targets.length ? 'Use each of these words the learner is learning in one sentence, with a meaning that is clear from the sentence: ' + targets.join(', ') + '. ' : '')
    + 'No names that are hard to spell, no numbers over twenty. JSON: {"sentences": ["...", "..."]}', { think: false, temperature: 0.9 });
  return (j.sentences || []).map(String).filter(t => t.split(/\s+/).length >= 3).slice(0, n).map((text, k) => ({ text, voice: DT_VOICES[k % DT_VOICES.length] }));
}
async function dtReal(n) {
  const ielts = (typeof LESSONS !== 'undefined' ? LESSONS : []).filter(l => l.f);
  for (let tries = 0; tries < 6; tries++) {
    const L = ielts[Math.floor(Math.random() * ielts.length)]; if (!L) break;
    let tr; try { tr = await api('/api/transcript?path=' + encodeURIComponent(L.f)); } catch { continue; }
    // the middle of the episode only: the start and end are the host talking about the show
    const all = tr.sentences || [], body = all.slice(Math.floor(all.length * 0.15), Math.floor(all.length * 0.9));
    const sents = body.filter((s, k) => !body[k - 1]?.text.includes(s.text) && !s.text.includes(body[k - 1]?.text || '\u0000')).filter(s => { const w = s.text.split(/\s+/).length; return w >= 6 && w <= 22 && !/IELTS|episode|host|Ryan|video|subscribe|description|podcast|shadowing|exercise|exam|part (one|two|three)|link/i.test(s.text); });
    if (sents.length < n) continue;
    const at = Math.floor(Math.random() * (sents.length - n));
    return sents.slice(at, at + n).map(s => ({ text: s.text.replace(/IELTSCAST/gi, 'IELTSCast'), clip: { path: L.f, s: s.s, e: s.e } }));
  }
  return [];
}
async function dtStart(src = 'auto', textItems = null) {
  const st = dtState();
  DT.busy = 'Getting sentences ready…'; DT.err = ''; DT.on = true; DT.summary = null; dtRerender();
  try {
    let items = [];
    if (textItems) { items = textItems.slice(0, 10).map((text, k) => ({ text, voice: DT_VOICES[k % DT_VOICES.length] })); src = 'text'; }
    else {
      if (lvlIdx(st.level) >= 3) items = await dtReal(Math.floor(DT_N / 2));
      items = items.concat(await dtWritten(DT_N - items.length, st.level));
      src = items.some(x => x.clip) ? 'mixed' : 'written';
    }
    if (!items.length) throw new Error('No sentences came back. Try again.');
    Object.assign(DT, { items, i: 0, plays: 0, slow: 0, typed: '', res: null, shadow: null, results: [], src, why: {} });
  } catch (e) { DT.err = e.message; DT.on = false; }
  DT.busy = ''; dtRerender();
}

/* ---------- playback ---------- */
let dtAudio = null, dtBtn = null;
function stopDtAudio(except) {
  if (dtAudio && dtAudio !== except) {
    try { dtAudio.pause(); } catch {}
    dtAudio = null;
    dtBtn?.classList.remove('speaking');
    dtBtn = null;
  }
}
function dtPlay(item, rate, btn) {
  if (!item.clip) { say(item.text, btn, { rate, voice: item.voice }); return; }
  const same = !!btn && dtBtn === btn && dtAudio && !dtAudio.paused;
  pauseAll();
  if (same) return;
  const a = new Audio('/api/media?path=' + encodeURIComponent(item.clip.path));
  dtAudio = a; dtBtn = btn || null; btn?.classList.add('speaking'); a.preservesPitch = true;
  const done = () => { if (dtAudio === a) { dtAudio = null; dtBtn?.classList.remove('speaking'); dtBtn = null; } };
  a.addEventListener('loadedmetadata', () => {
    if (dtAudio !== a) return;
    a.currentTime = Math.max(0, item.clip.s - 0.05);
    a.playbackRate = rate;
    a.play().catch(done);
  }, { once: true });
  a.addEventListener('timeupdate', () => { if (a.currentTime >= item.clip.e + 0.15) a.pause(); });
  a.addEventListener('pause', done);
  a.addEventListener('ended', done);
  a.addEventListener('error', done);
}

/* ---------- comparison ---------- */
const dn = t => String(t || '').toLowerCase().replace(/[’‘]/g, "'").replace(/^[^a-z0-9']+|[^a-z0-9']+$/g, '');
function dtTokens(text) { return String(text || '').split(/\s+/).map(w => ({ disp: w, n: dn(w) })).filter(t => t.n); }
/* Bring the typed words into the reference's form where both are fine: I am / I'm, 2 / two, wanna / want to. */
function dtCanon(ref, typed) {
  const rset = new Set(ref.map(t => t.n));
  const out = [];
  for (let k = 0; k < typed.length; k++) {
    const t = typed[k].n, nx = typed[k + 1]?.n;
    const contr = Object.entries(CONTR).find(([c, ex]) => rset.has(c) && ex === t + ' ' + nx);
    if (contr) { out.push({ disp: typed[k].disp + ' ' + typed[k + 1].disp, n: contr[0] }); k++; continue; }
    if (CONTR[t] && !rset.has(t)) { for (const p of CONTR[t].split(' ')) out.push({ disp: p, n: p, from: typed[k].disp }); continue; }
    if (/^\d+$/.test(t) && NUMS[+t] && rset.has(NUMS[+t])) { out.push({ disp: typed[k].disp, n: NUMS[+t] }); continue; }
    const ni = NUMS.indexOf(t); if (ni >= 0 && rset.has(String(ni))) { out.push({ disp: typed[k].disp, n: String(ni) }); continue; }
    out.push(typed[k]);
  }
  return out;
}
const stem = w => w.replace(/'s$/, '').replace(/(ies|ied)$/, 'y').replace(/(es|ed|ing|s|d)$/, '');
/* Same word, different grammar ending: zone/zones, require/requires, stay/stayed, make/making, study/studied. */
function endingOnly(a, b) {
  if (!a || !b || a === b) return false;
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  const tail = l.slice(s.length);
  if (s.length >= 3 && l.startsWith(s) && ['s', 'es', 'd', 'ed', 'ing', "'s", "s'", "'"].includes(tail)) return true;
  if (s.endsWith('e') && l === s.slice(0, -1) + 'ing') return true;
  if (s.endsWith('y') && (l === s.slice(0, -1) + 'ies' || l === s.slice(0, -1) + 'ied')) return true;
  return stem(a) === stem(b) && stem(a).length >= 3;
}
function dtAlign(ref, typed) {
  const n = ref.length, m = typed.length;
  const cost = (a, b) => (a === b ? 0 : endingOnly(a, b) || lev(a, b) <= Math.max(1, Math.floor(a.length / 4)) ? 0.6 : 1);
  const D = Array.from({ length: n + 1 }, (_, i) => Array.from({ length: m + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) D[i][j] = Math.min(D[i - 1][j] + 1, D[i][j - 1] + 1, D[i - 1][j - 1] + cost(ref[i - 1].n, typed[j - 1].n));
  const pairs = []; let i = n, j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && D[i][j] === D[i - 1][j - 1] + cost(ref[i - 1].n, typed[j - 1].n)) { pairs.unshift([i - 1, j - 1]); i--; j--; }
    else if (i > 0 && D[i][j] === D[i - 1][j] + 1) { pairs.unshift([i - 1, null]); i--; }
    else { pairs.unshift([null, j - 1]); j--; }
  }
  return pairs;
}
function rankLimit(level) { return { A1: 800, A2: 1500, B1: 2500 }[level] || 3000; }
async function dtCheck() {
  const item = DT.items[DT.i];
  const ref = dtTokens(item.text), typed = dtCanon(ref, dtTokens(DT.typed));
  const pairs = dtAlign(ref, typed);
  // two reference words typed as one ("alot", "wanna") count as linking
  const rows = [];
  for (let k = 0; k < pairs.length; k++) {
    const [ri, ti] = pairs[k];
    if (ri == null) { rows.push({ extra: typed[ti].disp }); continue; }
    const r = ref[ri], t = ti == null ? null : typed[ti];
    if (t && t.n === r.n) { rows.push({ ref: r.disp, n: r.n, ok: true }); continue; }
    rows.push({ ref: r.disp, n: r.n, typed: t?.disp || '', tn: t?.n || '', ok: false });
  }
  for (let k = 0; k < rows.length; k++) {
    const x = rows[k]; if (x.ok || x.extra != null) continue;
    const red = REDUCED[x.tn]; const nextRef = rows[k + 1]?.n;
    if ((red && red[0] === x.n) || (x.tn && nextRef && x.tn === x.n + nextRef)) { x.tag = 'linking'; if (rows[k + 1] && !rows[k + 1].ok) rows[k + 1].tag = 'linking'; }
  }
  const unknown = [...new Set(rows.filter(x => x.ok === false && !x.tag).map(x => x.n))];
  let info = {};
  try { if (unknown.length) info = (await post('/api/words/info', { words: unknown })).info; } catch {}
  const written = S.profile?.levels?.written || dtState().level;
  for (const x of rows) {
    if (x.ok !== false || x.tag) continue;
    if (endingOnly(x.tn, x.n)) { x.tag = 'ending'; continue; }
    if (x.tn && lev(x.tn, x.n) <= Math.max(1, Math.floor(x.n.length / 4))) { x.tag = 'spelling'; continue; }
    if ((!x.tn && WEAK_WORDS.has(x.n)) || REDUCED[x.n] || REDUCED[x.tn]) { x.tag = 'linking'; continue; }
    const f = info[x.n] || {}, lemma = f.lemma || x.n, mine = S.words[lemma];
    const known = mine ? mine.status !== 'new' : (f.rank && f.rank <= rankLimit(written)) || (f.cefr && lvlIdx(f.cefr) <= lvlIdx(written));
    x.tag = known ? 'missed' : 'new'; x.lemma = lemma;
  }
  for (const x of rows) if (x.tag === 'new') addWord(x.lemma || x.n, { w: x.n, src: 'dictation', ctx: item.text });
  for (const x of rows) if (x.ok && S.words[x.n]) noteEncounter(x.n, 'dictation');
  const total = rows.filter(x => x.ok != null).length, ok = rows.filter(x => x.ok).length;
  DT.res = { rows, ok, total };
  DT.results[DT.i] = { text: item.text, typed: DT.typed, ok, total, plays: DT.plays, slow: DT.slow, tags: rows.filter(x => x.tag).map(x => x.tag) };
}
function dtRetag(x) {
  const keys = Object.keys(DT_TAGS); const was = x.tag;
  x.tag = keys[(keys.indexOf(x.tag) + 1) % keys.length];
  const r = DT.results[DT.i]; if (r) r.tags = DT.res.rows.filter(y => y.tag).map(y => y.tag);
  if (x.tag === 'new') addWord(x.lemma || x.n, { w: x.n, src: 'dictation', ctx: DT.items[DT.i].text });
  else if (was === 'new' && S.words[x.lemma || x.n]?.src === 'dictation' && S.words[x.lemma || x.n].status === 'new') removeWord(x.lemma || x.n);
  dtRerender();
}
async function dtWhy(x) {
  const key = DT.i + ':' + x.n;
  DT.why[key] = { busy: true }; dtRerender();
  try {
    const j = await aiText('A learner did a dictation. The sentence was: "' + DT.items[DT.i].text + '". For the word "' + x.ref + '" they typed '
      + (x.typed ? '"' + x.typed + '"' : 'nothing') + '. The likely reason: ' + DT_TAGS[x.tag] + '.\n'
      + 'Explain why this word was hard to hear and how it really sounds in this sentence (weak form, linking with the next or previous word, a dropped sound, a stressed or unstressed syllable). '
      + 'Then give one tip for next time. Simple English, at most 3 short sentences. JSON: {"why": "...", "sounds_like": "how the words around it run together, written simply, e.g. wanna, gedit, kinda, or an empty string"}', { think: false, cache: true });
    DT.why[key] = j;
  } catch (e) { DT.why[key] = { error: e.message }; }
  dtRerender();
}
async function dtShadow(blob) {
  DT.shadow = { busy: true }; dtRerender();
  try {
    const ref = DT.items[DT.i].text, j = await sttFull(blob, ref, { kind: 'dictation', meta: { ref, level: dtState().level } });
    DT.shadow = { heard: j.text, words: j.words };
  } catch (e) { DT.shadow = { error: e.message }; }
  dtRerender();
}
function dtNext() {
  stopSay(); if (dtAudio) dtAudio.pause();
  if (DT.i + 1 < DT.items.length) { Object.assign(DT, { i: DT.i + 1, plays: 0, slow: 0, typed: '', res: null, shadow: null }); dtRerender(); return; }
  dtFinish();
}
function dtFinish() {
  const st = dtState(), rs = DT.results.filter(Boolean);
  const ok = rs.reduce((a, r) => a + r.ok, 0), total = rs.reduce((a, r) => a + r.total, 0);
  const tags = {}; for (const r of rs) for (const t of r.tags) tags[t] = (tags[t] || 0) + 1;
  const sess = { t: Date.now(), date: today(), level: st.level, n: rs.length, ok, total, acc: total ? ok / total : 0, tags, src: DT.src };
  if (DT.src !== 'text') st.sessions.push(sess);
  let up = null;
  const last = st.sessions.slice(-3);
  if (DT.src !== 'text' && last.length === 3 && last.every(s => s.level === st.level && s.acc >= DT_UP) && st.level !== 'C2') {
    up = lvlUp(st.level); st.level = up;
    if (S.profile?.levels) S.profile.levels.listening = up;
  }
  markDay('dt'); save();
  DT.summary = { ...sess, up, items: DT.items.map((it, k) => ({ ...it, r: DT.results[k] })) };
  DT.on = false; dtRerender();
}

/* ---------- view ---------- */
function dtSessionsInRow() {
  const st = dtState(); let n = 0;
  for (let k = st.sessions.length - 1; k >= 0; k--) { const s = st.sessions[k]; if (s.level !== st.level || s.acc < DT_UP) break; n++; }
  return n;
}
function renderDictation() {
  const root = $('#view-dictation'); const st = dtState();
  const kids = [h('header', { class: 'lesson-head' }, h('h2', { class: 'lesson-title', text: 'Dictation' }),
    h('p', { class: 'intro', text: 'Have paper and a pen ready. Write each sentence by hand as you listen, then type what you wrote and check it. You will see exactly which words you missed and why.' }))];
  if (DT.busy) { kids.push(h('p', { class: 'thinking', text: DT.busy })); reput(root, ...kids); return; }
  if (DT.summary) {
    const s = DT.summary;
    kids.push(h('div', { class: 'card' },
      h('h3', { text: 'Done: ' + pct(s.ok, s.total) + '% of words right' }), h('p', { class: 'muted', text: s.ok + ' of ' + s.total + ' words · level ' + s.level }),
      s.up ? h('p', { class: 'good', text: 'Three sessions in a row at 90% or more. Your dictation level is now ' + s.up + '.' }) : null,
      Object.keys(s.tags).length ? h('p', {}, 'Misses: ', Object.entries(s.tags).sort((a, b) => b[1] - a[1]).map(([k, v], i) => [i ? ' · ' : '', DT_TAGS[k] + ' ' + v])) : h('p', { class: 'good', text: 'No misses.' }),
      h('ol', { class: 'dt-list' }, s.items.map((it, k) => h('li', {}, h('span', { class: 'grow' }, wordify(it.text)), it.r ? h('span', { class: 'mono muted', text: ' ' + it.r.ok + '/' + it.r.total + ' ' }) : null,
        h('button', { class: 'btn ghost', title: 'Play', onclick: e => dtPlay(it, 1, e.currentTarget) }, ic('speak')),
        h('button', { class: 'btn ghost', onclick: e => dtPlay(it, 0.75, e.currentTarget) }, 'Slow')))),
      h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: () => dtStart() }, 'Another dictation'), h('button', { class: 'btn ghost', onclick: () => { DT.summary = null; dtRerender(); } }, 'Close'))));
    reput(root, ...kids); return;
  }
  if (!DT.on) {
    const n = dtSessionsInRow(), recent = st.sessions.slice(-5).reverse();
    kids.push(h('div', { class: 'card' },
      h('p', {}, 'Your level: ', h('b', { text: st.level }), ' · ', DT_N + ' sentences, about 7 minutes.'),
      h('p', { class: 'hint', text: 'Up to 3 plays per sentence. Slow (0.75×) unlocks after the first play. Three sessions in a row at 90% or more moves you up a level' + (n ? ' — you have ' + n + ' so far.' : '.') }),
      h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: () => dtStart() }, 'Give me today’s dictation'),
        h('label', { class: 'small' }, 'Level ', h('select', { onchange: e => { st.level = e.target.value; save(); dtRerender(); } }, LEVELS.map(l => h('option', { value: l, selected: l === st.level }, l))))),
      DT.err ? h('p', { class: 'err', text: DT.err }) : null,
      recent.length ? h('table', { class: 'words-table' }, h('thead', {}, h('tr', {}, ['Date', 'Level', 'Right', 'Top miss'].map(t => h('th', { text: t })))),
        h('tbody', {}, recent.map(s => h('tr', {}, h('td', { class: 'mono', text: s.date }), h('td', { text: s.level }), h('td', { class: 'mono', text: Math.round(s.acc * 100) + '% (' + s.ok + '/' + s.total + ')' }),
          h('td', { text: (Object.entries(s.tags || {}).sort((a, b) => b[1] - a[1])[0] || [''])[0] ? DT_TAGS[Object.entries(s.tags).sort((a, b) => b[1] - a[1])[0][0]] : '—' }))))) : null));
    reput(root, ...kids); return;
  }
  const item = DT.items[DT.i];
  const input = h('textarea', { class: 'dt-input', rows: 2, placeholder: 'Type what you wrote on paper', disabled: !!DT.res, autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false', oninput: e => { DT.typed = e.target.value; } }, DT.typed);
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (!DT.res && DT.typed.trim()) submit(); } });
  const submit = async () => { DT.busy = ''; await dtCheck(); dtRerender(); };
  const left = DT_MAX_PLAYS - DT.plays, done = !!DT.res;
  kids.push(h('p', { class: 'rw-step', text: 'Sentence ' + (DT.i + 1) + ' of ' + DT.items.length + (item.clip ? ' · real speech' : '') }));
  kids.push(h('div', { class: 'card dt-card' },
    h('div', { class: 'row' },
      h('button', { class: 'btn primary', id: 'dtPlayBtn', disabled: !done && left <= 0, onclick: e => {
        if (!done) { DT.plays++; dtRerender(); dtPlay(item, 1, document.getElementById('dtPlayBtn')); }
        else dtPlay(item, 1, e.currentTarget);
      } }, ic('speak'), 'Play'),
      h('button', { class: 'btn', id: 'dtSlowBtn', disabled: !done && (DT.plays < 1 || left <= 0), title: DT.plays < 1 ? 'Play it once at normal speed first' : '', onclick: e => {
        if (!done) { DT.plays++; DT.slow++; dtRerender(); dtPlay(item, 0.75, document.getElementById('dtSlowBtn')); }
        else dtPlay(item, 0.75, e.currentTarget);
      } }, 'Slow 0.75×'),
      h('span', { class: 'muted small', text: done ? '' : left > 0 ? left + ' play' + (left > 1 ? 's' : '') + ' left' : 'No plays left: type what you have' })),
    input,
    done ? null : h('div', { class: 'row' }, h('button', { class: 'btn primary', disabled: !DT.typed.trim() && DT.plays === 0, onclick: submit }, 'Check my dictation'),
      h('button', { class: 'btn ghost', onclick: () => { DT.typed = DT.typed || ''; submit(); } }, 'I couldn’t catch it'))));
  if (done) {
    const R = DT.res;
    kids.push(h('div', { class: 'card' },
      h('p', { class: 'dt-diff' }, R.rows.map(x => x.extra != null ? h('s', { class: 'dt-extra', text: x.extra + ' ' }) : h('span', { class: x.ok ? 'hit' : 'miss', title: x.tag ? DT_TAGS[x.tag] : '', text: x.ref + ' ' }))),
      h('p', { class: 'muted small', text: R.ok + ' of ' + R.total + ' words right' }),
      R.rows.filter(x => x.tag).map(x => {
        const w = DT.why[DT.i + ':' + x.n];
        return h('div', { class: 'dt-miss' },
          h('div', { class: 'row wrap' }, h('b', { text: x.ref.replace(/^[^\w'’]+|[^\w'’]+$/g, '') }), h('span', { class: 'muted', text: x.typed ? 'you typed “' + x.typed + '”' : 'missed' }),
            h('button', { class: 'chip tag-' + x.tag, title: 'Tap to change the reason', onclick: () => dtRetag(x) }, DT_TAGS[x.tag]),
            h('span', { class: 'grow' }),
            h('button', { class: 'btn ghost', disabled: w?.busy, onclick: () => dtWhy(x) }, w?.busy ? 'Thinking…' : 'Why did I miss this?')),
          w?.why ? h('p', { class: 'hint' }, w.why, w.sounds_like ? h('span', { class: 'mono', text: ' (sounds like: ' + w.sounds_like + ')' }) : null) : null,
          w?.error ? h('p', { class: 'err', text: w.error }) : null);
      }),
      R.rows.some(x => x.tag === 'new') ? h('p', { class: 'hint', text: 'New words were saved to Words with this sentence.' }) : null));
    const sh = DT.shadow;
    kids.push(h('div', { class: 'card' }, h('h3', { class: 'sub-h', text: 'Now say it once' }),
      h('p', { class: 'hint', text: 'Shadow the sentence: same speed, same stress, the small words too.' }),
      h('div', { class: 'row' }, ...playBtns(item.text, { voice: item.voice }).map(b => (item.clip ? null : b)),
        item.clip ? h('button', { class: 'btn', onclick: e => dtPlay(item, 1, e.currentTarget) }, ic('speak'), 'Play') : null,
        recButton('dt-shadow', dtRerender, dtShadow)),
      sh?.busy ? h('p', { class: 'thinking', text: 'Listening…' }) : sh?.error ? h('p', { class: 'err', text: sh.error }) : sh ? diffView(item.text, sh.heard, sh.words) : null,
      h('div', { class: 'row' }, h('button', { class: 'btn primary', onclick: dtNext }, DT.i + 1 < DT.items.length ? 'Next sentence' : 'Finish'))));
  }
  reput(root, ...kids);
  if (!done) input.focus();
}
