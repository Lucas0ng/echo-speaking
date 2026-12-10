'use strict';
/* 首次打开的引导 + 每页右上角的「?」。
文字都在这里；渲染也在这个文件（guideCard、togglePageHelp），app.js 只在 renderToday 和 setTab 里调用。

引导是「今天」页顶部的「开始使用」清单卡，不是弹窗：有一步要去别的页面做（基准录音在「进步」页），回来清单还在。
S.prefs.guided 为空时显示；点「开始第 1 课」或「收起」就记上日期，以后从 Settings 可以重新打开。
每一步都看真实状态打勾（读到课程、AI key 能用、录过基准录音），不是点了「下一步」就算完成。
*/

// One line per page: what you practise there and why. Shown by the page's "?". `zh` is the page name (kept as the field name).
const PAGE_HELP = {
  today: { zh: 'Today', what: 'Your plan for today: dictation, 5 new words, review, then one speaking lesson. The lesson goes in order: recall old sentences, one sound point, new sentences, then a short talk.', why: 'Every part asks you to say something out loud, not just read it.' },
  dictation: { zh: 'Dictation', what: 'Listen, type every word you hear, then check. Each miss gets a reason you can change. Three sessions in a row at 90% or more moves you up a level.', why: '' },
  review: { zh: 'Review · Words', what: 'Your 5 new words for today, then the words that are due. You answer first, then see the card. Right answers come back after 1, 3, 7, 14 and 30 days; a wrong answer comes back tomorrow.', why: 'The number on Review in the sidebar counts everything due: words, phrases and the Fix-it List.' },
  chunks: { zh: 'Review · Phrases', what: 'Phrases you learned, reviewed on a schedule. You see a short cue and say a whole sentence. Speech recognition checks it.', why: 'Knowing a phrase is not the same as being able to say it. Every review asks you to say it, and how smooth you are sets the next review.' },
  errors: { zh: 'Review · Fix-it', what: 'The mistakes that keep coming back in your speaking, and sentences you did not say clearly when shadowing. You work on up to 5 mistakes at a time and check again after 48 hours. Say it right and it is cleared.', why: 'Fewer and more exact: only your own real mistakes, one at a time.' },
  words: { zh: 'Words', what: 'Type a word or tap any word in the app. The card explains it in simple English; Simpler explains it again with easier words; Save puts it in your list below. The list has every word you saved or missed, with the sentence you met it in. Story & quiz uses this week\'s words.', why: '' },
  mine: { zh: 'Shadowing', what: 'Say each sentence along with the speaker, then compare your voice with the original. The IELTS course audio is one folder; your own audio and texts go in your own folders.', why: 'Copying real speakers is the fastest way to get smooth rhythm and stress. Your files stay on this computer.' },
  chat: { zh: 'Speak · AI Chat', what: 'Chat with the AI about a topic, or practise everyday places like a restaurant or asking directions.', why: 'The AI does not stop you to fix mistakes. You get feedback at the end, so you keep talking.' },
  retell: { zh: 'Speak · 4/3/2 Retell', what: 'Tell the same story three times: in 4 minutes, then 3, then 2.', why: 'The content stays the same and the time gets shorter, so you get smoother each time.' },
  solo: { zh: 'Speak · Talk to Yourself', what: 'Talk for 60 seconds without stopping, describe a picture, or retell your day before bed. Places where you got stuck become cards.', why: 'You can speak without a partner. It trains not stopping, not being perfect.' },
  patterns: { zh: 'Drills · Patterns', what: 'The basic sentence patterns from the speaking course, one at a time. Read the cue, say the sentence, then compare.', why: 'Good for getting the basic patterns out of your mouth before the lessons ask for them.' },
  pron: { zh: 'Drills · Sounds', what: 'Take a sound check to find the sounds you mix up, then practise with word pairs: listen first, then say them.', why: 'You only practise the sounds that really hurt understanding.' },
  progress: { zh: 'Progress', what: 'Words learned, review and dictation results, the weekly report, and all your recordings with speed, fillers and run length. You can compare your first baseline recording with now.', why: '' },
  settings: { zh: 'Settings', what: 'Your levels and exam scores, the 8:00 morning option, AI keys, transcripts, and the reading voice.', why: '' },
};

// Guide steps. `check` returns true when the step is really done; the renderer shows ✓ and lets you move on either way.
const GUIDE_STEPS = [
  { id: 'welcome', title: 'Welcome to Echo',
    body: ['Echo is a speaking practice app that makes you talk. It takes about 15 minutes a day.', 'Keep paper and a pen next to you when you learn new words: write each new word down with a sentence of your own.', 'Three rules: say every step out loud; every recording is saved automatically; progress is shown by recordings and real numbers, with no streaks and no scores.', 'These 4 steps set up the app. It takes about 3 minutes.'] },
  { id: 'lessons', title: 'Course files',
    body: ['The shadowing audio comes from the IELTS folder on your computer. Sentence subtitles are made on this computer in the background. It is free and needs no internet.'],
    check: () => N > 0 },
  { id: 'ai', title: 'AI service (you can skip this for now)',
    body: ['Explanations, feedback on what you say, and AI Chat need an AI API key. We suggest DeepSeek: sign up at platform.deepseek.com, add a few dollars, create an API key and paste it below.', 'The key is stored only on this computer. You can still practise shadowing and recording without it.'],
    check: () => !!STATUS.providers?.[STATUS.text_provider] && !GUIDE.keyBad },  // a saved key whose test just failed doesn't count
  { id: 'mic', title: 'Microphone and your first baseline recording',
    body: ['First check that your microphone works. Then record a 1-minute baseline: introduce yourself.', 'Each month, record the same question again and compare. It is the clearest proof of progress.'],
    check: () => RECS.list.some(r => r.kind === 'baseline') },
  { id: 'start', title: 'How to practise every day',
    body: ['Open Today and follow the plan from top to bottom.', 'The number on Review shows what is due today.', 'Tap the "?" at the top right of any page for an explanation.'] },
];

/* ================= 渲染 ================= */
/* GUIDE.open is only in memory: which step is expanded, the microphone result, and the AI test message. */
const GUIDE = { open: null, micOk: null, keyMsg: '', keyBad: false };
let HELP_POP = null;

const guideSteps = () => (typeof STATUS !== 'undefined' && STATUS?.cloud
  ? GUIDE_STEPS.filter(s => s.id !== 'lessons' && s.id !== 'ai')
  : GUIDE_STEPS);

const guideNext = id => {
  const steps = guideSteps();
  const i = steps.findIndex(s => s.id === id);
  return (steps[i + 1] || steps[i]).id;
};
function guideDefaultOpen() {
  const steps = guideSteps();
  if (!steps.some(s => s.check && s.check())) return 'welcome';
  const next = steps.find(s => s.check && !s.check());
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
  else if (typeof GUIDE.micOk === 'string') msg.textContent = 'The microphone could not open: ' + GUIDE.micOk + (STATUS?.cloud ? '. Allow microphone access for this site in your browser address bar.' : (typeof IS_MAC === 'undefined' || IS_MAC) ? '. Allow Echo in System Settings › Privacy & Security › Microphone.' : '. Allow microphone access in Windows Settings › Privacy & security › Microphone.');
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
  const steps = guideSteps();
  if (GUIDE.open == null || !steps.some(s => s.id === GUIDE.open)) GUIDE.open = guideDefaultOpen();
  const remaining = steps.filter(s => s.check && !s.check()).length;
  const head = h('div', { class: 'guide-head row' },
    h('h2', { text: 'Get started' }),
    h('span', { class: 'hint grow', text: remaining + (remaining === 1 ? ' step left' : ' steps left') }),
    h('button', { class: 'btn ghost small', onclick: () => {
      S.prefs.guided = today(); save(); renderToday();
      alertBox('You can open this again in Settings.');
    } }, 'Hide'));
  const list = h('ol', { class: 'guide-steps' });
  steps.forEach((step, i) => {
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
  if (btn.hidden) return;
  const p = PAGE_HELP[TAB];
  if (!p) return;
  const pop = h('div', { class: 'help-pop', role: 'dialog', 'aria-label': p.zh + ' help' },
    h('b', { text: p.zh }),
    h('p', { text: p.what }),
    p.why ? h('p', { class: 'hint', text: p.why }) : null);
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
