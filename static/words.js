'use strict';
/* Clickable words. wordify() turns English text into spans of class "w"; clicking one opens the Look Up pop-up (lexicon.js).
dictLookup() still reads the offline ECDICT entry, used only for word forms and phonetics (never shown in Chinese).
Old word cards (S.srs entries with a `cloze` field) are still reviewed in the chunk book. */
const DICT = new Map(), SENSE = new Map();
const wordKey = w => String(w || '').toLowerCase().replace(/[’‘]/g, "'").replace(/^[^a-z]+|[^a-z']+$/g, '').replace(/'s$/, '');
function dictLookup(w) {
  const k = wordKey(w); if (!k) return Promise.resolve(null);
  if (!DICT.has(k)) DICT.set(k, api('/api/dict?w=' + encodeURIComponent(k)).then(j => (j?.found ? j : null)).catch(e => { DICT.delete(k); throw e; }));
  return DICT.get(k);
}
/* Sentence of `text` that contains character offset `at`. */
function sentenceAt(text, at) {
  const re = /[^.!?。！？]+[.!?。！？]*["')\]]*\s*/g; let m;
  while ((m = re.exec(text))) if (at < m.index + m[0].length) return m[0].trim();
  return text.trim();
}
/* Text as a span whose English words are clickable (class "w", data-s = their sentence, data-mine = learner's own words). */
function wordify(text, { mine = false, src = '', clip = null } = {}) {
  text = String(text ?? ''); const box = h('span', { class: 'wordified' }); let last = 0;
  for (const m of text.matchAll(/[A-Za-z][A-Za-z’']*(?:-[A-Za-z]+)*/g)) {
    if (m.index > last) box.append(text.slice(last, m.index));
    box.append(h('span', { class: 'w', 'data-s': sentenceAt(text, m.index), 'data-mine': mine ? '1' : null, 'data-src': src || null, 'data-clip': clip ? JSON.stringify(clip) : null, text: m[0] }));
    last = m.index + m[0].length;
  }
  if (last < text.length) box.append(text.slice(last));
  return box;
}
const clozeOf = (sentence, w) => sentence.replace(new RegExp('(^|[^A-Za-z])' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z])'), '$1_____');
