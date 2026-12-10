'use strict';
/* 自言自语：不看稿、对着自己说。三种练法，录音都存成 kind 'solo'（meta.mode 区分），进「进步」页的流利度曲线。
页面在 app.js 的 renderSolo。

nonstop  60 秒不停说：不许停。只看「卡住」（服务器从音频算：静音 ≥ 2 秒算一次，见 app.py stop_metrics）、
         不停顿秒数（flow_s）、最长一口气（longest_s）和填充词。不点评内容：这一项只练不停，不练准确。
picture  看图描述：自己选一张照片（只在本机显示，不上传），或描述眼前的房间、实验室。可以让 AI 点评内容。
day      睡前复述今天：按时间顺序讲今天，试着用上最近学的语块；说完标出用上了哪几个。可以让 AI 点评内容。
*/
const SOLO_MODES = {
  nonstop: { zh: '60 seconds non-stop', secs: 60, intro: 'Start talking as soon as you see the topic and do not stop for 60 seconds. If you get stuck, say "let me think", say it another way, or just keep going. Right or wrong does not matter. We only count how often you stop.' },
  picture: { zh: 'Describe a picture', secs: 90, intro: 'Pick a photo (it stays on this computer) or describe the place you are in now. Start with the big picture, then the details: what is there, where, what is happening, how it feels.' },
  day: { zh: 'Retell your day', secs: 60, intro: 'Spend 1 minute telling your day in order: what you did, what went well, what was annoying. Try to use the phrases below.' },
};
// Everyday prompts for 60 seconds non-stop: things you can talk about without preparing, nothing you need facts for.
const SOLO_TOPICS = [
  ['What did you have for breakfast, and why?'],
  ['Describe the way from your home to your lab or office.'],
  ['Talk about a phone app you use every day.'],
  ['What would you do with a free day tomorrow?'],
  ['Describe your favourite place to eat near your university.'],
  ['Talk about a person who helped you recently.'],
  ['What is something you want to buy, and why?'],
  ['Describe the weather today and how it changed your plans.'],
  ['Talk about your hometown in winter.'],
  ['What is the most annoying part of your research right now?'],
  ['Describe a TV show or video you watched recently.'],
  ['Talk about how you usually spend your weekends.'],
  ['What is a skill you want to learn, and how would you start?'],
  ['Describe your desk right now.'],
  ['Talk about a time you got lost.'],
  ['What do you usually do when you can not sleep?'],
  ['Describe a good teacher you had.'],
  ['Talk about cooking: what can you make, what can you not?'],
  ['What is the best way to relax after a long day?'],
  ['Describe a trip you would like to take.'],
  ['Talk about your phone: what you like and what annoys you.'],
  ['What are the good and bad sides of living in a dorm?'],
  ['Describe your morning routine.'],
  ['Talk about something you changed your mind about.'],
  ['What makes a good group meeting?'],
  ['Describe a small thing that made you happy this week.'],
  ['Talk about how you use English in your daily life.'],
  ['What would you tell a new student in your lab?'],
  ['Describe the last time you went shopping.'],
  ['Talk about a sport or exercise you do, or wish you did.'],
];
const SOLO_SCENES = [
  ['Describe the room you are in right now: what you see, where things are, and what it feels like.'],
  ['Describe your lab or the place you usually work: the space, the equipment, the people.'],
  ['Look out of the nearest window and describe what you see.'],
];
const soloPick = (list, not) => { const pool = list.filter(x => x[0] !== not); return pool[Math.floor(Math.random() * pool.length)] || list[0]; };

/* Chunks to try in Retell your day and in every AI chat scene: today's lesson chunk, then the newest chunk-sized cards from the last 3 days. */
function recentChunks(max = 5) {
  const out = [], seen = new Set(), add = (en, zh) => { const k = en.trim().toLowerCase(); if (k && !seen.has(k)) { seen.add(k); out.push({ en: en.trim(), zh: zh || '' }); } };
  const L = typeof LESSONS !== 'undefined' ? LESSONS[S.prefs.cur - 1] : null;
  if (L?.x) add(L.x, 'Phrase of the day');
  Object.values(S.srs).filter(v => isSentenceCard(v) && Date.now() - (v.t || 0) < 3 * 864e5)
    .sort((a, b) => b.t - a.t).forEach(v => add(v.en, v.cue || ''));
  return out.slice(0, max);
}
/* Which of the suggested chunks the transcript used (same matcher as chunk review). */
const soloUsed = (chunks, text) => chunks.filter(c => chunkUsed(c.en, text)).map(c => c.en);

/* AI feedback for Describe a picture / Retell your day, in the shape renderReview draws. Errors go into the error log. */
async function soloReview(mode, topic, text, chunks = [], stuck = []) {
  const task = mode === 'day' ? 'The learner retold their own day in English for one minute, in order.'
    : 'The learner described a picture or the place they are in for about a minute. Task: "' + topic + '"';
  const j = await aiText(LEARNER + '\n\n' + task
    + (chunks.length ? '\nThey were encouraged to use these chunks: ' + chunks.map(c => '"' + c.en + '"').join(', ') + '.' : '')
    + '\nSpeech-to-text transcript (ignore punctuation and obvious mis-hearings):\n---\n' + text.slice(0, 6000) + '\n---\n'
    + 'This is free speaking practice, not an exam: no band score. Focus on what would make them easier to understand and more natural, '
    + (mode === 'day' ? 'especially past tenses, time order words and linking.' : 'especially words for positions, objects and actions they were missing.')
    + '\nJSON: {"comment": "two simple English sentences: one thing done well, one thing most worth fixing", "corrected": "their speech with grammar and word choice fixed, same meaning", '
    + '"natural": "a more fluent, natural version, about the same length", "fixes": [{"original": "...", "better": "...", "why": "one short simple English sentence"}], '
    + '"chunks": [{"en": "a useful multi-word chunk for what they were trying to say", "meaning": "a short simple English explanation"}]}. At most 5 fixes. Exactly 4 chunks.' + gapPromptPart(stuck) + errPromptPart());
  const src = (SOLO_MODES[mode]?.zh || 'Talk to Yourself') + (mode === 'day' ? '' : ' · ' + topic.slice(0, 40));
  if (j) { j.errKeys = errIngest(j.errors, src); j.cards = gapIngest(j.gaps, 'Stuck', src); }
  return j;
}
/* 60 seconds non-stop has no content review (it only trains not stopping), but where they got stuck can still become cards. */
async function soloGapCards(text, stuck) {
  const j = await aiText(LEARNER + '\n\nThe learner talked for a minute without preparing. Speech-to-text transcript (ignore punctuation and obvious mis-hearings):\n---\n'
    + text.slice(0, 4000) + '\n---\n' + gapPromptPart(stuck) + 'JSON: {"gaps": [...]}', { think: false });
  return gapIngest(j?.gaps, 'Stuck', SOLO_MODES.nonstop.zh);
}

/* Past attempts of one mode from the recordings archive (oldest first), and first vs latest for 60 seconds non-stop. */
const soloRecs = mode => RECS.list.filter(r => r.kind === 'solo' && r.meta?.mode === mode).sort((a, b) => a.t - b.t);
function soloTrend(mode) {
  const rs = soloRecs(mode).filter(r => r.metrics?.flow_s != null);
  if (!rs.length) return null;
  const pick = r => ({ date: r.date, stops: r.metrics.stops, flow: r.metrics.flow_s, longest: r.metrics.longest_s, fillers: r.metrics.fillers_per100 });
  // one point per day: that day's best flow, so a bad second try does not hide a good first one
  const byDay = {};
  for (const r of rs) if (!byDay[r.date] || r.metrics.flow_s > byDay[r.date].metrics.flow_s) byDay[r.date] = r;
  return { n: rs.length, first: pick(rs[0]), last: pick(rs[rs.length - 1]),
    points: Object.keys(byDay).sort().map(d => ({ x: d, y: byDay[d].metrics.flow_s })) };
}
