'use strict';
/* Look Up: English-only word cards (POST /api/lookup, cached on disk by the server), the Look Up page,
   the word pop-up for any clickable word, and small shared helpers for the new English-only pages. */

/* ---------- shared helpers ---------- */
const LEVELS = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
const lvlIdx = l => Math.max(0, LEVELS.indexOf(l));
const lvlUp = l => LEVELS[Math.min(LEVELS.length - 1, lvlIdx(l) + 1)];
// DAY_MS comes from evidence.js
/* Day boundary at 4:00, like the chunk scheduler: a review "in 1 day" is due from 4:00 tomorrow. */
function dayStart(t = Date.now()) { const d = new Date(t); if (d.getHours() < 4) d.setDate(d.getDate() - 1); d.setHours(4, 0, 0, 0); return d.getTime(); }
const inDays = n => dayStart() + n * DAY_MS;
const fmtDate = t => (t ? ymd(new Date(t)) : '');
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
function playBtns(text, opts = {}) {
  const p = h('button', { class: 'btn', title: 'Play', onclick: e => say(text, e.currentTarget, { voice: opts.voice }) }, ic('speak'), opts.short ? null : 'Play');
  const s = h('button', { class: 'btn ghost', title: 'Slow (0.75×)', onclick: e => say(text, e.currentTarget, { rate: 0.75, voice: opts.voice }) }, 'Slow');
  return [p, s];
}
/* A record button for the new pages: owner names the page, rerender repaints it, onBlob gets the audio. */
function recButton(owner, rerender, onBlob, labels = ['Say it', 'Stop']) {
  const on = Rec.isOn(owner);
  return h('button', { class: 'btn ' + (on ? 'rec' : ''), onclick: async () => {
    if (Rec.isOn(owner)) { Rec.stop(); return; }
    try { await Rec.start(owner); } catch (e) { alertBox(e.message); return; }
    Rec.safetyCap(180);
    rerender();
    const blob = await Rec.done; rerender(); if (blob.size > 800) onBlob(blob);
  } }, on ? [h('span', { class: 'rec-dot', style: 'background:#fff' }), labels[1]] : [ic('mic'), labels[0]]);
}

/* ---------- card data ---------- */
const LK = new Map(); // key -> promise
function lookup(q, mode = 'card', extra = {}) {
  const key = mode + '\n' + q.toLowerCase() + '\n' + JSON.stringify(extra);
  if (!LK.has(key)) LK.set(key, post('/api/lookup', { q, mode, ...extra }).catch(e => { LK.delete(key); throw e; }));
  return LK.get(key);
}
const cambridgeUrl = w => 'https://dictionary.cambridge.org/dictionary/english/' + encodeURIComponent(w.trim().toLowerCase().replace(/\s+/g, '-'));
const oxfordUrl = w => 'https://www.oxfordlearnersdictionaries.com/search/american_english/?q=' + encodeURIComponent(w.trim());
function extLink(label, url) { return h('a', { class: 'ext', href: url, target: '_blank', rel: 'noopener' }, label); }

/* Full card. opts: { sentence, src, compact } */
function lookupCardView(q, opts = {}) {
  const box = h('div', { class: 'lk-card' }, h('p', { class: 'thinking', text: 'Looking up “' + q + '”…' }));
  const st = { simpler: [], step: 0, more: [], busy: '', err: '', answered: null };
  let card = null, here = null;
  const paint = () => {
    if (!card) return;
    const head = card.word || q, lemma = card.lemma || head.toLowerCase();
    const kids = [];
    kids.push(h('div', { class: 'lk-head' },
      h('h2', { class: 'lk-word', text: head }),
      card.pos ? h('span', { class: 'lk-pos', text: card.pos }) : null,
      card.ipa ? h('span', { class: 'lk-ipa', text: '/' + card.ipa + '/' }) : null,
      card.cefr ? h('span', { class: 'tag', text: card.cefr }) : null,
      h('span', { class: 'grow' }), ...playBtns(head)));
    if (here?.here) kids.push(h('p', { class: 'lk-here' }, h('span', { class: 'lk-label', text: 'In this sentence' }), here.here,
      here.note ? h('span', { class: 'hint warn', text: ' ' + here.note }) : null));
    kids.push(h('p', { class: 'lk-meaning', text: card.meaning || '' }));
    if (card.also) kids.push(h('p', { class: 'lk-also' }, h('span', { class: 'lk-label', text: 'Also' }), card.also));
    if (card.picture) kids.push(h('p', { class: 'lk-picture' }, h('span', { class: 'lk-label', text: 'Picture it' }), card.picture));
    for (const s of st.simpler) kids.push(h('div', { class: 'lk-simpler' },
      h('span', { class: 'lk-label', text: s.compare ? 'Like “' + s.compare + '”' : 'In simpler words' }),
      (s.lines || []).map(l => h('p', { text: String(l) }))));
    if (!opts.compact) {
      const ex = (card.examples || []).map(e => (typeof e === 'string' ? { kind: '', text: e } : e)).concat(st.more.map(t => ({ kind: 'more', text: t })));
      if (ex.length) kids.push(h('div', { class: 'lk-sec' }, h('h3', { class: 'sub-h', text: 'Examples' }),
        ex.map(e => h('div', { class: 'lk-ex' }, e.kind && e.kind !== 'more' ? h('span', { class: 'lk-kind', text: e.kind }) : null,
          h('span', { class: 'grow' }, wordify(e.text)), playBtns(e.text, { short: true })[0]))));
      if (card.collocations?.length) kids.push(h('div', { class: 'lk-sec' }, h('h3', { class: 'sub-h', text: 'Goes with' }),
        h('div', { class: 'lk-chips' }, card.collocations.map(c => h('button', { class: 'chip', title: 'Play', onclick: e => say(String(c), e.currentTarget) }, String(c))))));
      const fam = (card.family || []).filter(f => f?.word);
      if (fam.length) kids.push(h('div', { class: 'lk-sec' }, h('h3', { class: 'sub-h', text: 'Word family' }),
        h('p', {}, fam.map((f, i) => [i ? ' · ' : '', h('b', { text: f.word }), f.pos ? h('span', { class: 'muted', text: ' ' + f.pos }) : null]))));
      const syn = (card.synonyms || []).filter(x => x?.word);
      if (syn.length || card.opposite) kids.push(h('div', { class: 'lk-sec' }, h('h3', { class: 'sub-h', text: 'Close words' }),
        syn.map(x => h('p', {}, h('b', { text: x.word }), ' — ', x.diff || '')),
        card.opposite ? h('p', {}, h('span', { class: 'lk-label', text: 'Opposite' }), h('b', { text: card.opposite })) : null));
      const c = card.check;
      if (c?.question && Array.isArray(c.options)) {
        const fb = st.answered == null ? null : h('p', { class: st.answered === +c.answer ? 'good' : 'warn' },
          st.answered === +c.answer ? 'Right. ' : 'Not quite. The answer is “' + c.options[+c.answer] + '”. ', c.why || '');
        kids.push(h('div', { class: 'lk-sec lk-check' }, h('h3', { class: 'sub-h', text: 'Quick check' }), h('p', { text: c.question }),
          h('div', { class: 'row wrap' }, c.options.map((o, i) => h('button', {
            class: 'btn' + (st.answered === i ? (i === +c.answer ? ' done' : ' warn') : ''), disabled: st.answered != null,
            onclick: () => { st.answered = i; opts.onCheck?.(i === +c.answer); paint(); } }, String(o)))), fb));
      }
    }
    const saved = !!S.words?.[lemma];
    kids.push(h('div', { class: 'row wrap lk-actions' },
      h('button', { class: 'btn', disabled: !!st.busy || st.step >= 3, onclick: simpler }, st.busy === 'simpler' ? 'Thinking…' : st.step >= 3 ? 'No simpler way' : 'Simpler'),
      opts.compact ? null : h('button', { class: 'btn', disabled: !!st.busy, onclick: more }, st.busy === 'more' ? 'Writing…' : 'More examples'),
      h('button', { class: 'btn ' + (saved ? 'done' : 'primary'), onclick: () => {
        if (S.words[lemma]) removeWord(lemma); else addWord(lemma, { w: head, src: opts.src || 'lookup', ctx: opts.sentence || '' });
        paint();
      } }, saved ? 'Saved · tap to remove' : 'Save'),
      opts.compact ? h('button', { class: 'btn ghost', onclick: () => { closeWordCard(); openLookUp(head); } }, 'Full card') : null,
      h('span', { class: 'grow' }),
      extLink('Cambridge', cambridgeUrl(head)), extLink('Oxford', oxfordUrl(head))));
    if (st.err) kids.push(h('p', { class: 'err', text: st.err }));
    reput(box, ...kids);
    opts.onPaint?.();
  };
  async function simpler() {
    st.busy = 'simpler'; st.err = ''; paint();
    try {
      const step = st.step + 1;
      const known = Object.entries(S.words || {}).filter(([, v]) => v.status === 'known').map(([k]) => k).slice(-40);
      const r = await lookup(card.word || q, 'simpler', { step, meaning: card.meaning, known: step === 3 ? known : [] });
      st.simpler.push(r); st.step = step;
    } catch (e) { st.err = e.message; }
    st.busy = ''; paint();
  }
  async function more() {
    st.busy = 'more'; st.err = ''; paint();
    try {
      const n = Math.floor(st.more.length / 3) + 1;
      const r = await lookup(card.word || q, 'more', { n, have: (card.examples || []).map(e => e.text || e).concat(st.more) });
      st.more.push(...(r.examples || []).map(String));
    } catch (e) { st.err = e.message; }
    st.busy = ''; paint();
  }
  lookup(q).then(c => {
    card = c;
    noteEncounter(c.lemma || q, 'lookup');
    paint();
    if (opts.sentence) lookup(q, 'here', { sentence: opts.sentence }).then(r => { here = r; paint(); }).catch(() => {});
  }).catch(e => { reput(box, h('p', { class: 'err', text: e.message }), h('button', { class: 'btn', onclick: () => box.replaceWith(lookupCardView(q, opts)) }, 'Try again')); opts.onPaint?.(); });
  return box;
}

/* ---------- Look Up page ---------- */
const LU = { q: '', view: null };
function openLookUp(q) { LU.q = String(q || '').trim(); LU.view = null; setTab('lookup'); window.scrollTo({ top: 0, behavior: 'smooth' }); }
function luHist() { return (S.wmeta.look ||= []); }
function renderLookUp() {
  const root = $('#view-lookup');
  const input = h('input', { type: 'search', class: 'lk-input', placeholder: 'Type a word or phrase', value: LU.q, autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
  const go = () => {
    const q = input.value.trim(); if (!q) return;
    LU.q = q; LU.view = null;
    const hist = luHist(); const i = hist.indexOf(q.toLowerCase()); if (i >= 0) hist.splice(i, 1); hist.unshift(q.toLowerCase()); hist.length = Math.min(hist.length, 30); save();
    renderLookUp();
  };
  input.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
  if (LU.q && !LU.view) LU.view = lookupCardView(LU.q, { src: 'lookup' });
  const hist = luHist().filter(w => w !== LU.q.toLowerCase()).slice(0, 16);
  reput(root, 
    h('header', { class: 'lesson-head' }, h('h2', { class: 'lesson-title', text: 'Words' }),
      h('p', { class: 'intro', text: 'Every word is explained in simple English. Not clear yet? Tap Simpler.' })),
    h('div', { class: 'row lk-search' }, input, h('button', { class: 'btn primary', onclick: go }, 'Look up')),
    LU.view,
    hist.length ? h('div', { class: 'lk-sec' }, h('h3', { class: 'sub-h', text: 'Recent' }),
      h('div', { class: 'lk-chips' }, hist.map(w => h('button', { class: 'chip', onclick: () => { input.value = w; go(); } }, w)))) : null);
  if (!LU.q) input.focus();
}

/* ---------- pop-up for a clicked word (replaces the old Chinese dictionary card) ---------- */
let WPOP = null, WEL = null;
function wordCardOnKey(e) { if (e.key === 'Escape') closeWordCard(); }
function closeWordCard() {
  if (WPOP) { WPOP.remove(); WPOP = null; }
  WEL = null;
  document.removeEventListener('keydown', wordCardOnKey);
  window.removeEventListener('scroll', closeWordCard);
  window.removeEventListener('resize', positionWordPop);
}
function positionWordPop() {
  if (!WPOP || !WEL) return;
  if (window.innerWidth < 600) { WPOP.style.left = ''; WPOP.style.top = ''; WPOP.style.maxHeight = ''; return; }
  const pad = 8, r = WEL.getBoundingClientRect(), w = WPOP.offsetWidth || 380;
  const roomBelow = window.innerHeight - r.bottom - 8 - pad, roomAbove = r.top - 8 - pad;
  WPOP.style.maxHeight = '';
  const natural = WPOP.offsetHeight || 0, below = natural <= roomBelow || roomBelow >= roomAbove;
  const hh = Math.min(natural, below ? roomBelow : roomAbove);
  WPOP.style.maxHeight = Math.max(140, hh) + 'px';
  WPOP.style.left = Math.round(Math.max(pad, Math.min(r.left + r.width / 2 - w / 2, window.innerWidth - w - pad))) + 'px';
  WPOP.style.top = Math.round(below ? r.bottom + 8 : r.top - 8 - hh) + 'px';
}
function openWordCard(el) {
  closeWordCard();
  const word = String(el.textContent || '').trim();
  const sentence = el.dataset.s || '';
  const box = h('div', { class: 'wordpop', role: 'dialog', 'aria-label': 'Word card' },
    h('div', { class: 'row' }, h('span', { class: 'grow' }),
      h('button', { class: 'btn ghost icon-btn', title: 'Close', 'aria-label': 'Close', onclick: closeWordCard }, ic('x'))),
    lookupCardView(word, { sentence, compact: true, src: el.dataset.mine === '1' ? 'my sentence' : 'lookup', onPaint: () => positionWordPop() }));
  WPOP = box; WEL = el;
  document.body.append(box);
  positionWordPop();
  document.addEventListener('keydown', wordCardOnKey);
  window.addEventListener('scroll', closeWordCard, { passive: true });
  window.addEventListener('resize', positionWordPop);
}
document.addEventListener('click', e => {
  const w = e.target.closest?.('.w');
  if (w) { if (window.getSelection?.().toString()) return; openWordCard(w); return; }
  if (WPOP && !e.composedPath().includes(WPOP)) closeWordCard();
});
