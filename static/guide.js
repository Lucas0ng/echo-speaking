'use strict';
/* 首次打开的引导 + 「怎么用」页 + 每页右上角的「?」。
文字都在这里；渲染也在这个文件（guideCard、renderHelp、togglePageHelp），app.js 只在 renderToday 和 setTab 里调用。

引导是「今天」页顶部的「开始使用」清单卡，不是弹窗：有一步要去别的页面做（基准录音在「进步」页），回来清单还在。
S.prefs.guided 为空时显示；点「开始第 1 课」或「收起」就记上日期，以后从「怎么用」页可以重新打开。
每一步都看真实状态打勾（读到课程、AI key 能用、录过基准录音），不是点了「下一步」就算完成。
*/

// One line per page: what you practise there and why. Shown by the page's "?" and on the help page. `zh` is the page name (kept as the field name).
const PAGE_HELP = {
  today: { zh: 'Today', what: 'Your daily lesson. Do the parts in order: shadow the sentences, learn one phrase, then speak.', why: 'You copy the original audio first, then learn one natural phrase, then use it in your own words the same day.' },
  lookup: { zh: 'Look Up', what: 'Type a word or tap any word in the app. The card explains it in simple English. Simpler explains it again with easier words. Save puts it in My Words.', why: '' },
  dictation: { zh: 'Dictation', what: 'Listen, type every word, check. Each miss gets a reason you can change. Three sessions in a row at 90% or more moves you up a level.', why: '' },
  review: { zh: 'Review', what: 'Your 5 new words for today, then the words that are due. You answer first, then see the card. Right answers come back after 1, 3, 7, 14 and 30 days; a wrong answer comes back tomorrow.', why: '' },
  words: { zh: 'My Words', what: 'Every word you saved or missed, with the sentence you met it in. Story & quiz uses this week\'s words.', why: '' },
  patterns: { zh: 'Patterns', what: 'The basic sentence patterns from the speaking course, one at a time.', why: '' },
  ielts: { zh: 'IELTS Shadowing', what: 'Listen to a short passage and say it along with the speaker, sentence by sentence. Each sentence gets one thing to focus on, and your voice is compared with the original.', why: 'Copying real speakers is the fastest way to get smooth rhythm and stress.' },
  mine: { zh: 'My Materials', what: 'Your own audio and texts, in folders.', why: 'Your files stay on this computer. Nothing is uploaded.' },
  retell: { zh: '4/3/2 Retell', what: 'Tell the same story three times: in 4 minutes, then 3, then 2.', why: 'The content stays the same and the time gets shorter, so you get smoother each time. It is one of the most used fluency exercises in research.' },
  solo: { zh: 'Talk to Yourself', what: 'Talk for 60 seconds without stopping, describe a picture, or retell your day before bed. Places where you got stuck become cards.', why: 'You can speak without a partner. It trains not stopping, not being perfect.' },
  chunks: { zh: 'Phrases', what: 'Phrases you learned, reviewed on a schedule. You see a short cue and say a whole sentence. Speech recognition checks it. The red number is how many are due today.', why: 'Knowing a phrase is not the same as being able to say it. Every review asks you to say it, and how smooth you are sets the next review.' },
  errors: { zh: 'Fix-it List', what: 'The mistakes that keep coming back in your speaking. You work on up to 5 at a time and check again after 48 hours. Say it right and it is cleared.', why: 'Fewer and more exact: only your own real mistakes, one at a time.' },
  pron: { zh: 'Sounds', what: 'Take a sound check to find the sounds you mix up, then practise with word pairs: listen first, then say them.', why: 'The goal is to be understood, not to sound like someone else. You only practise the sounds that really hurt understanding.' },
  chat: { zh: 'AI Chat', what: 'Chat with the AI about a topic, or practise everyday places like a restaurant or asking directions.', why: 'The AI does not stop you to fix mistakes. It only asks you to say it another way when it does not understand. You get feedback at the end, so you keep talking.' },
  progress: { zh: 'Progress', what: 'All your recordings, with speed, fillers and run length counted from them. You can compare your first baseline recording with now.', why: 'Progress is shown by recordings and numbers. There are no scores or grades, only the trend.' },
  settings: { zh: 'Settings', what: 'Add your AI key, check how the transcripts are going, and choose a reading voice.', why: '' },
};

// The daily routine shown at the top of the help page.
const ROUTINE = [
  { when: 'Every day · about 15 minutes', items: [
    ['Today › Warm-up', 'About 2 minutes. Talk for 1 minute about an earlier topic without notes, then compare with the natural phrases from last time.'],
    ['Today › Shadowing', 'About 5 minutes. Shadow 5 sentences. Each one has one thing to focus on (linking, stress or intonation). Your voice is compared with the original.'],
    ['Today › Phrase of the day', 'About 3 minutes. Listen to a natural phrase, then use it in a sentence of your own.'],
    ['Today › Speak', 'About 3 minutes. Talk for 1–2 minutes on the topic without notes. In the feedback, fix one mistake yourself first, then see how a native speaker would say it.'],
    ['Today › Finish', 'About 2 minutes. Do a few due cards in Phrases and the Fix-it List. Extra practice at the bottom is optional.'],
  ] },
  { when: '2–3 times a week', items: [
    ['Extra practice', 'The bottom of Today suggests 4/3/2 Retell, AI Chat, Talk to Yourself or Sounds, depending on what you have not done for a while.'],
    ['Progress', 'Look at the last 7 days and listen to a recording from a week ago.'],
  ] },
  { when: 'Once a month', items: [
    ['Baseline recording', 'Record the same 1-minute question again. Today reminds you when it is time. Listen to it next to your first one to hear the change.'],
  ] },
];

const TIPS = [
  'Tap any English word to look it up. The example is a sentence you said yourself.',
  'All recordings, transcripts and progress are stored only in the data folder on this computer. Back up that folder.',
  'Shadowing, recording and the numbers work on this computer without AI. Explanations, feedback and chat need an AI key.',
  'If a page gets stuck, press ⌘R to reload. You will not lose progress.',
];

// Guide steps. `check` returns true when the step is really done; the renderer shows ✓ and lets you move on either way.
const GUIDE_STEPS = [
  { id: 'welcome', title: 'Welcome to Echo',
    body: ['Echo is a speaking practice app that makes you talk. It takes about 15 minutes a day.', 'Three rules: say every step out loud; every recording is saved automatically; progress is shown by recordings and real numbers, with no streaks and no scores.', 'These 4 steps set up the app. It takes about 3 minutes.'] },
  { id: 'lessons', title: 'Course files',
    body: ['The lessons come from the IELTS folder on your computer (IELTSCast shadowing and BBC The English We Speak). Sentence subtitles are made on this computer in the background. It is free and needs no internet.'],
    check: () => N > 0 },
  { id: 'ai', title: 'AI service (you can skip this for now)',
    body: ['Explanations, feedback on what you say, and AI Chat need an AI API key. We suggest DeepSeek: sign up at platform.deepseek.com, add a few dollars, create an API key and paste it below.', 'The key is stored only on this computer. You can still practise shadowing and recording without it.'],
    check: () => !!STATUS.providers?.[STATUS.text_provider] && !GUIDE.keyBad },  // a saved key whose test just failed doesn't count
  { id: 'mic', title: 'Microphone and your first baseline recording',
    body: ['First check that your microphone works. Then record a 1-minute baseline: introduce yourself.', 'Each month, record the same question again and compare. It is the clearest proof of progress.'],
    check: () => RECS.list.some(r => r.kind === 'baseline') },
  { id: 'start', title: 'How to practise every day',
    body: ['Open Today and do the parts in order.', 'When a red number shows on the left, do the due cards in Phrases and the Fix-it List.', 'Tap the "?" at the top right, or Help on the left, any time you want an explanation.'] },
];

/* ================= 渲染 ================= */
/* GUIDE.open is only in memory: which step is expanded, the microphone result, and the AI test message. */
const GUIDE = { open: null, micOk: null, keyMsg: '', keyBad: false };
let HELP_FOCUS = null;
let HELP_POP = null;

const guideNext = id => {
  const i = GUIDE_STEPS.findIndex(s => s.id === id);
  return (GUIDE_STEPS[i + 1] || GUIDE_STEPS[i]).id;
};
function guideDefaultOpen() {
  if (!GUIDE_STEPS.some(s => s.check && s.check())) return 'welcome';
  const next = GUIDE_STEPS.find(s => s.check && !s.check());
  return next ? next.id : 'start';
}

function guideLessonsBody() {
  if (N > 0) return [h('p', { class: 'hint', text: 'Found ' + N + ' lessons. Subtitles are ready for ' + STATUS.ielts_transcribed + ' of ' + STATUS.lessons + ' episodes. The rest are made slowly in the background. Lesson 1 already works.' })];
  return [
    h('p', { class: 'hint', text: STATUS.lesson_error || 'No lessons found.' }),
    h('p', { class: 'hint', text: 'Open config.json in the project folder, set media_dir to the path of your course folder, then quit and reopen Echo.' }),
  ];
}

function guideAiBody() {
  if (GUIDE_STEPS.find(s => s.id === 'ai').check()) {
    return [h('p', { class: 'hint', text: (GUIDE.keyMsg === 'Connected.' ? 'Connected. ' : '') + 'It works. To change the key or model, go to Settings.' })];
  }
  const sel = h('select', { 'aria-label': 'Choose AI service' },
    [['deepseek', 'DeepSeek'], ['glm', 'GLM']].map(([v, label]) =>
      h('option', { value: v, selected: (STATUS.text_provider || 'deepseek') === v }, label)));
  const key = h('input', { class: 'text', type: 'password', placeholder: 'Paste API key', autocomplete: 'off' });
  const btn = h('button', { class: 'btn primary' }, 'Save and test');
  btn.onclick = async () => {
    const value = key.value.trim();
    if (!value) { GUIDE.keyMsg = 'Paste the key first'; renderToday(); return; }
    const provider = sel.value;
    btn.disabled = true; btn.textContent = 'Testing…';
    try {
      await post('/api/config', { text_provider: provider, providers: { [provider]: { api_key: value } } });
      await post('/api/config/test', { provider });
      GUIDE.keyMsg = 'Connected.'; GUIDE.keyBad = false;
    } catch (e) {
      GUIDE.keyMsg = e.message + ' (Check the model name and address in Settings.)'; GUIDE.keyBad = true;
    }
    try { STATUS = await api('/api/status'); } catch {}
    renderToday();
  };
  return [
    h('div', { class: 'guide-ai' },
      h('div', { class: 'row' }, sel, h('button', { class: 'btn ghost', onclick: () => { GUIDE.open = guideNext('ai'); renderToday(); } }, 'Skip for now')),
      key,
      h('div', { class: 'row' }, btn),
      GUIDE.keyMsg ? h('p', { class: 'hint', text: GUIDE.keyMsg }) : null),
  ];
}

function guideMicBody() {
  if (GUIDE_STEPS.find(s => s.id === 'mic').check()) {
    return [h('p', { class: 'hint', text: 'Your first baseline recording is saved. Today will remind you to record again in about 4 weeks.' })];
  }
  const msg = h('p', { class: 'hint' });
  if (GUIDE.micOk === true) msg.textContent = 'The microphone works.';
  else if (typeof GUIDE.micOk === 'string') msg.textContent = 'The microphone could not open: ' + GUIDE.micOk + '. Allow Echo in System Settings › Privacy & Security › Microphone.';
  const test = h('button', { class: 'btn' }, 'Test microphone');
  test.onclick = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach(t => t.stop());
      GUIDE.micOk = true;
    } catch (e) { GUIDE.micOk = e.message; }
    renderToday();
  };
  return [
    h('div', { class: 'row' }, test, h('button', { class: 'btn primary', onclick: () => setTab('progress') }, 'Record baseline')),
    msg,
  ];
}

function guideStartBody() {
  return [h('button', { class: 'btn primary', onclick: () => { S.prefs.guided = today(); save(); renderToday(); window.scrollTo({ top: 0 }); } },
    S.prefs.cur > 1 ? 'Start today\'s lesson' : 'Start lesson 1')];
}

function guideStepBody(step) {
  const box = h('div', { class: 'guide-body' });
  for (const p of step.body || []) box.append(h('p', { class: 'hint', text: p }));
  const extra = step.id === 'lessons' ? guideLessonsBody()
    : step.id === 'ai' ? guideAiBody()
    : step.id === 'mic' ? guideMicBody()
    : step.id === 'start' ? guideStartBody() : [];
  box.append(...extra.filter(Boolean));
  return box;
}

function guideCard() {
  if (S.prefs.guided) return null;
  if (GUIDE.open == null) GUIDE.open = guideDefaultOpen();
  const remaining = GUIDE_STEPS.filter(s => s.check && !s.check()).length;
  const head = h('div', { class: 'guide-head row' },
    h('h2', { text: 'Get started' }),
    h('span', { class: 'hint grow', text: remaining + (remaining === 1 ? ' step left' : ' steps left') }),
    h('button', { class: 'btn ghost small', onclick: () => {
      S.prefs.guided = today(); save(); renderToday();
      alertBox('You can open this again from Help on the left.');
    } }, 'Hide'));
  const list = h('ol', { class: 'guide-steps' });
  GUIDE_STEPS.forEach((step, i) => {
    const done = !!(step.check && step.check());
    const open = GUIDE.open === step.id;
    const title = h('button', { class: 'guide-step-title', 'aria-expanded': String(open), onclick: () => { GUIDE.open = step.id; renderToday(); } },
      h('span', { class: 'guide-n' }, done ? ic('check') : String(i + 1)),
      h('b', { text: step.title }));
    const li = h('li', { class: 'guide-step' + (done ? ' is-done' : '') + (open ? ' is-open' : '') }, title);
    if (open) li.append(guideStepBody(step));
    list.append(li);
  });
  return h('section', { class: 'guide' }, head, list);
}

/* ================= 「怎么用」页 ================= */
function helpFocusKey() {
  if (HELP_FOCUS) { const k = HELP_FOCUS; HELP_FOCUS = null; return k; }
  const q = new URLSearchParams(location.search);
  const k = q.get('help');
  if (k) {
    q.delete('help');
    const qs = q.toString();
    history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
  }
  return k;
}

function renderHelp() {
  const root = $('#view-help'); if (root.hidden) return;
  const frag = [
    h('h2', { class: 'page-title', text: 'Help' }),
    h('p', { class: 'intro', text: 'About 15 minutes a day. One idea: say every step out loud.' }),
  ];
  const routine = h('section', { class: 'section' }, h('h2', { text: 'Your daily routine' }));
  for (const group of ROUTINE) {
    routine.append(h('div', { class: 'help-group' },
      h('h3', { class: 'help-when', text: group.when }),
      h('div', { class: 'help-list' }, group.items.map(([name, desc]) =>
        h('div', { class: 'help-item' }, h('b', { text: name }), h('span', { class: 'hint', text: desc }))))));
  }
  frag.push(routine);
  const pages = h('section', { class: 'section' }, h('h2', { text: 'What each page is for' }));
  for (const [key, p] of Object.entries(PAGE_HELP)) {
    pages.append(h('div', { class: 'help-page', id: 'help-' + key },
      h('a', { href: '#' + key, onclick: e => { e.preventDefault(); setTab(key); } }, p.zh),
      h('p', { text: p.what }),
      p.why ? h('p', { class: 'hint', text: p.why }) : null));
  }
  frag.push(pages);
  frag.push(h('section', { class: 'section' }, h('h2', { text: 'Tips' }),
    h('ul', { class: 'tips' }, TIPS.map(t => h('li', { text: t })))));
  frag.push(h('div', { class: 'row' },
    h('button', { class: 'btn', onclick: () => { delete S.prefs.guided; save(); setTab('today'); } }, 'Show the get-started list again')));
  root.replaceChildren(...frag);

  const want = helpFocusKey();
  if (want && PAGE_HELP[want]) {
    const row = document.getElementById('help-' + want);
    if (row) {
      row.scrollIntoView({ block: 'center' });
      row.classList.add('flash');
      setTimeout(() => row.classList.remove('flash'), 1500);
    }
  }
}

/* ================= 右上角的「?」 ================= */
function closePageHelp() {
  if (HELP_POP) { HELP_POP.remove(); HELP_POP = null; }
  const btn = document.getElementById('pageHelp');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function togglePageHelp(force) {
  const btn = document.getElementById('pageHelp'); if (!btn) return;
  if (force === false) { closePageHelp(); return; }
  if (HELP_POP) { closePageHelp(); return; }
  if (TAB === 'help' || btn.hidden) return;
  const p = PAGE_HELP[TAB];
  if (!p) return;
  const pop = h('div', { class: 'help-pop', role: 'dialog', 'aria-label': p.zh + ' help' },
    h('b', { text: p.zh }),
    h('p', { text: p.what }),
    p.why ? h('p', { class: 'hint', text: p.why }) : null,
    h('a', { class: 'help-more', href: '#help', onclick: e => {
      e.preventDefault();
      const key = TAB;
      closePageHelp();
      HELP_FOCUS = key;
      setTab('help');
    } }, 'Full help'));
  $('.main').append(pop);
  HELP_POP = pop;
  btn.setAttribute('aria-expanded', 'true');
}

document.getElementById('pageHelp')?.addEventListener('click', e => { e.stopPropagation(); togglePageHelp(); });
document.addEventListener('click', e => {
  if (!HELP_POP) return;
  if (e.target.closest && (e.target.closest('#pageHelp') || e.target.closest('.help-pop'))) return;
  closePageHelp();
});
document.addEventListener('keydown', e => { if (e.key === 'Escape' && HELP_POP) closePageHelp(); });
