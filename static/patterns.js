'use strict';
/* Patterns: every sentence pattern in the course, each one practisable on its own, any time, in any order.
   One drill = the pattern's sentences and swaps: read the situation, say the sentence, then hear and compare. */
const PT = { unit: null, i: 0, heard: null, show: false, busy: false, err: '', said: 0 };
function ptItems(u) { return [...(u.pattern?.sentences || []), ...(u.pattern?.swaps || [])].filter(x => x?.en); }
function ptRerender() { if (TAB === 'patterns') renderPatterns(); }
async function ptSay(blob) {
  const u = PT.unit, it = ptItems(u)[PT.i];
  PT.busy = true; PT.err = ''; ptRerender();
  try {
    const j = await sttFull(blob, it.en, { kind: 'course', meta: { seg: 'patterns', unit: u.id, i: PT.i } });
    PT.heard = j; PT.show = true; PT.said++;
    markDay('rb');
  } catch (e) { PT.err = e.message; }
  PT.busy = false; ptRerender();
}
function renderPatterns() {
  const root = $('#view-patterns');
  const units = (typeof rbUnits === 'function' ? rbUnits() : []).filter(u => u.kind !== 'mix' && u.pattern?.frame);
  if (!PT.unit) {
    reput(root, 
      h('header', { class: 'lesson-head' }, h('h2', { class: 'lesson-title', text: 'Patterns' }),
        h('p', { class: 'intro', text: 'The basic sentence patterns from the speaking course. Pick any one and practise it on its own: read the situation, say the sentence, then compare.' })),
      units.length ? h('div', { class: 'pt-grid' }, units.map(u => h('button', { class: 'pt-card', onclick: () => { Object.assign(PT, { unit: u, i: 0, heard: null, show: false, err: '', said: 0 }); ptRerender(); } },
        h('b', { class: 'pt-frame', text: u.pattern.frame }), h('span', { class: 'muted small', text: u.title + ' · ' + ptItems(u).length + ' sentences' })))) :
        h('p', { class: 'err', text: 'The course data did not load.' }));
    return;
  }
  const u = PT.unit, items = ptItems(u), it = items[PT.i];
  const kids = [h('header', { class: 'lesson-head' },
    h('button', { class: 'btn ghost', onclick: () => { PT.unit = null; ptRerender(); } }, ic('left'), 'All patterns'),
    h('h2', { class: 'lesson-title', text: u.pattern.frame }), h('p', { class: 'intro', text: u.can || '' })),
  u.pattern.note ? h('details', { class: 'card' }, h('summary', { text: 'How it works' }), typeof rbNote === 'function' ? rbNote(u.pattern.note) : h('p', { text: u.pattern.note })) : null,
  h('p', { class: 'rw-step', text: 'Sentence ' + (PT.i + 1) + ' of ' + items.length })];
  kids.push(h('div', { class: 'card' },
    h('p', { class: 'rw-prompt', text: it.cue || '' }),
    it.cue_en ? h('p', { class: 'muted' }, 'Words to use: ', h('b', { text: it.cue_en })) : null,
    h('div', { class: 'row' }, recButton('pt', ptRerender, ptSay), h('button', { class: 'btn ghost', onclick: () => { PT.show = true; ptRerender(); } }, 'Show the sentence')),
    PT.busy ? h('p', { class: 'thinking', text: 'Listening…' }) : null,
    PT.err ? h('p', { class: 'err', text: PT.err }) : null,
    PT.heard ? diffView(it.en, PT.heard.text, PT.heard.words) : null,
    PT.show ? h('div', { class: 'row' }, h('p', { class: 'grow rb-en' }, wordify(it.en)), ...playBtns(it.en)) : null,
    h('div', { class: 'row' },
      h('button', { class: 'btn', disabled: PT.i === 0, onclick: () => { PT.i--; PT.heard = null; PT.show = false; ptRerender(); } }, 'Back'),
      h('button', { class: 'btn primary', onclick: () => {
        if (PT.i + 1 < items.length) { PT.i++; PT.heard = null; PT.show = false; } else { PT.unit = null; }
        ptRerender();
      } }, PT.i + 1 < items.length ? 'Next' : 'Finish'))));
  reput(root, ...kids);
}
