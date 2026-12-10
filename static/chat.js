'use strict';
/* AI 对话：场景、提示词、求助和对话结束的总结。界面在 app.js 的 renderChat。

两种反馈方式（S.prefs.chatFix）：
  end（默认，不打断）：对话中 AI 不改错、不替你重说。听不懂时像真人一样追问（"Sorry, do you mean…?"），
       你自己换个说法让它听懂，就是一次自我修正。卡住了可以点「求助」要一个说法。错误和更好的说法在结束后统一给。
  each：每轮顺手给一句更自然的说法（以前的方式）。
每个场景都给 AI 一串最近学的语块（recentChunks），让它创造机会让你用上；界面上用上的会打勾。

CHAT.view 里你的每条消息 { role: 'me', text, unclear?, repair?, fb?, help? }：
  unclear  AI 对这句的回复是在追问（没听懂）
  repair   上一句被追问后，这一句让 AI 听懂了
  help     点过「求助」（结束总结时连同最该改的句子一起做成卡片，见 gaps.js）
  move     这句除了回答还做了什么：'asked' 反问了对方，'reacted' 接了对方的话（附和、表示兴趣），'answer' 只是回答。
           真实对话是两个人一起往下聊，只会回答的人聊不下去，所以界面上会标出来，连着两句只回答会提醒一下。
每个场景都有可判定的任务（CHAT.task），结束总结里 AI 判定完成 / 部分完成 / 没完成，没完成时给一句「这样说就能做到」并做成卡片；
结果记在 S.chatTasks。
*/
const SCEN = {
  // Every scene has goals that can be judged at the end: done, partly, or not (chatSummary "task").
  topic: { label: 'Today\'s topic', role: () => 'You are a friendly, curious friend. Chat with the learner about "' + todayTopic().topic + '": ask about their own experience and opinions, react to what they say and follow up on it, like a real conversation. Ask one question at a time.',
    tasks: [['Give your own view and one reason, then ask what your partner thinks', 'make their own view and one reason clear, then ask the partner for their view'],
      ['Tell a real story about this topic, and add details when your partner asks', 'tell a real experience related to the topic, and add details when the partner asks'],
      ['React to what your partner says and ask a follow-up question, at least twice', 'at least twice, react to what the partner said and ask a follow-up question']] },
  research: { label: 'Your research', line: 'academic', role: () => 'You are a friendly professor from another university meeting the learner at a poster session at an international conference. Ask about their research topic, why it matters, their method, results so far, and next steps.',
    tasks: [['Make your research question clear in one sentence (ask your partner to say it back)', 'make the professor able to say their research question back in one sentence; near the end, ask the professor to sum it up'],
      ['Explain why your research matters and who it helps', 'make clear why their research matters and who it helps'],
      ['Get one piece of advice and arrange to stay in touch', 'get one piece of advice from the professor and arrange to stay in touch']] },
  meeting: { label: 'Lab meeting', line: 'academic', role: () => "You are the learner's supervisor in a weekly lab meeting held in English. Ask them to report this week's progress, then ask kind but probing follow-up questions.",
    tasks: [['Explain what you did this week and what came out of it, and answer one follow-up question', "make the supervisor understand what they did this week and what came out of it, and answer one follow-up question"],
      ['Explain an experiment that went badly and what you will do next', 'explain an experiment that failed or went badly, and what they plan to do next'],
      ['Raise one problem you are stuck on and ask for advice', 'raise one problem they are stuck on and ask the supervisor for advice']] },
  probe: { label: 'Method questions', line: 'academic', role: () => 'You are a sharp but fair researcher from a neighbouring field, at a seminar after the learner has presented. Ask probing questions about their method, one at a time: why this method and not an obvious alternative, what its limits are, how they know it works, what could go wrong. Push back once or twice when an answer is vague, like a real colleague would, but stay polite.',
    tasks: [['Explain why you chose your method and not a common alternative', 'explain why they chose their method and not an obvious alternative'],
      ['When asked about a limit, admit it first, then say how you handle it', 'when asked about a limitation, admit it first, then explain how they handle it or plan to'],
      ['If you cannot answer a question, say politely that you do not know yet and how you will find out', 'for a question they cannot answer, say politely that they do not know yet and how they would find out']] },
  explain: { label: 'Explain to a non-expert', line: 'academic', role: () => 'You are a curious friend who studies something completely different (history), with no science background. The learner will explain an idea from their field. Ask the naive questions a real outsider would ask, and say honestly when you get lost ("Wait, what does that word mean?"). When you think you understand, say it back in your own simple words so they can check.',
    tasks: [['Explain one key idea from your research until your friend can say it back correctly', 'explain one key idea from their research until the friend can say it back correctly in their own words'],
      ['Explain one technical term with an everyday comparison', 'explain one technical term with an everyday comparison'],
      ['When your friend is lost, explain it a different way instead of repeating yourself', 'when the friend gets lost, explain it again a different way instead of repeating the same words']] },
  interview: { label: 'Job interview', role: () => 'You are an interviewer for a research internship or a graduate job. Ask common interview questions one at a time.',
    tasks: [['Tell about a hard problem you solved: the situation, what you did, the result', 'tell about a hard problem they solved: the situation, what they did, the result'],
      ['Explain clearly why you want this job', 'explain clearly why they want this job'],
      ['At the end, ask the interviewer two good questions', 'at the end, ask the interviewer two good questions']] },
  coffee: { label: 'Coffee break', role: () => 'You are a PhD student from another country chatting with the learner during a coffee break at a conference. Keep it light.',
    tasks: [['Find out what your partner studies and where they are from, and arrange to talk again', 'find out what the partner researches and where they are from, and arrange to talk again later'],
      ['Find something you both like (a place, food, hobby) and talk about it a bit more', 'find something in common (a place, food, hobby) and talk about it a bit more']] },
  free: { label: 'Free chat', role: () => 'You are a friendly English-speaking friend. Chat about daily life, food, hobbies and plans.',
    tasks: [['Talk about your weekend plans and ask about theirs', 'talk about their weekend plans and find out the friend\'s plans too'],
      ['Recommend a film, book or shop and give your reasons', 'recommend a film, book or shop to the friend and give reasons']] },
  // Everyday service scenes: the AI is the staff member, the learner has a concrete goal (a random one each time).
  order: { label: 'Ordering food', daily: true, role: () => 'You are a waiter at a busy casual restaurant in an English-speaking city. Greet the customer and serve them like a real waiter: menu questions, recommendations, allergies, drinks, the bill.',
    tasks: [['Order dinner for two; one of you cannot eat spicy food', 'order dinner for two; one of them cannot eat spicy food'],
      ['Order takeaway; ask how long it takes and whether it can be less salty', 'order a takeaway, ask how long it takes and whether it can be less salty'],
      ['The wrong dish came; politely ask for the right one', 'the wrong dish has arrived; politely explain and ask for the right one'],
      ['The bill has a dish you did not order', 'at the end, the bill has a dish they did not order']] },
  directions: { label: 'Asking directions', daily: true, role: () => 'You are a local person on the street (or a staff member at a station) in an English-speaking city. The learner stops you to ask something. Give directions like a real person: landmarks, left and right, how long it takes.',
    tasks: [['Ask the way to the nearest underground station and how long the walk is', 'find the nearest underground station and check how long the walk is'],
      ['Find the international student office on a big campus', 'find the international student office on a big university campus'],
      ['You missed your bus; ask when and where the next one is', 'they just missed their bus; find out when and where the next one is'],
      ['Find a pharmacy nearby that is still open', 'find a pharmacy nearby that is still open']] },
  errand: { label: 'Errands', daily: true, role: () => 'You are a staff member (bank clerk, phone shop assistant, landlord or university office staff, whichever fits the learner\'s goal) in an English-speaking country. Be polite and realistic: ask for details and documents, explain options and rules.',
    tasks: [['Open a bank account and find out what documents to bring', 'open a bank account and find out what documents to bring'],
      ['Call the landlord: the water heater is broken', 'call the landlord: the water heater is broken'],
      ['Get a mobile phone plan; compare data and prices', 'get a mobile phone plan; compare data and prices'],
      ['Replace a lost student card at the university office', 'replace a lost student card at the university office']] },
  doctor: { label: 'Seeing a doctor', daily: true, role: () => 'You are a GP doctor (or a pharmacist or clinic receptionist, whichever fits the learner\'s goal) in an English-speaking country. Ask the questions a real one would ask; keep medical words simple.',
    tasks: [['You have had a cough for three days; describe it to the doctor', 'they have had a cough for three days; describe it to the doctor'],
      ['Buy cold medicine at a pharmacy; ask how to take it and about side effects', 'buy cold medicine at a pharmacy; ask how to take it and about side effects'],
      ['Call the dentist to move your appointment to a later day', 'call the dentist to move an appointment to a later day'],
      ['You twisted your ankle playing sport; explain how it happened', 'they twisted an ankle doing sport; explain how it happened']] },
  shop: { label: 'Shopping', daily: true, role: () => 'You are a shop assistant in an English-speaking city (clothes shop, second-hand shop or supermarket, whichever fits the learner\'s goal). Be helpful and realistic, including store policies.',
    tasks: [['Return a jacket that is too small; you lost the receipt', 'return a jacket that is too small; they lost the receipt'],
      ['Buy a second-hand bike and try to get a lower price', 'buy a second-hand bike and try to get a lower price'],
      ['You cannot find something in the supermarket; ask an assistant', 'they cannot find something in the supermarket; ask an assistant'],
      ['Choose a birthday present for a friend on a small budget', 'choose a birthday present for a friend on a small budget']] },
};
const chatTask = scen => { const t = SCEN[scen]?.tasks; return t ? t[Math.floor(Math.random() * t.length)] : null; };

function chatRules() {
  const sc = SCEN[CHAT.scen];
  const lvl = S.prefs.level === 'easy' ? 'Use simple, common words and short sentences (CEFR A2–B1).' : 'Use natural spoken English at about CEFR B2.';
  const chunks = CHAT.chunks || [];
  let p = LEARNER + '\n\nROLE-PLAY. ' + sc.role(CHAT.lesson);
  if (CHAT.task) p += "\nThe learner's goal in this scene: " + CHAT.task[1] + '. Stay in role and let them do the work of reaching it; do not solve it for them.';
  if (chunks.length) p += '\nThe learner is learning these chunks: ' + chunks.map(c => '"' + c.en + '"').join(', ') + '. Now and then ask something that gives them a natural chance to use one. Do not use them yourself before the learner does.';
  p += '\n' + lvl + ' Every reply, from the first to the last, is only the JSON object described below. Keep each reply to 1–3 short spoken sentences and end with one question, or with whatever the other person would naturally say next. '
    + 'About every third reply, do not end with a question: share a short opinion or experience of your own and stop, the way people do, so the learner has to react or ask you something to keep the conversation going. '
    + 'The learner uses speech-to-text, so ignore punctuation, capitalisation and small mishearings.';
  const move = ', "move": what the learner\'s LAST message did besides answering: "asked" if it asked you a real question (not just asking you to repeat), "reacted" if it responded to what you said (showed interest, agreed or disagreed, added to it, e.g. "Oh really? That sounds tough."), "answer" if it only answered; null when there is no learner message yet';
  if (S.prefs.chatFix === 'each') return p + '\nAfter every learner message reply with JSON: {"reply": "your next line in English"' + move + ', "feedback": null or {"better": "a more natural English version of the learner\'s LAST message", "note": "one short simple English sentence about the main change"}}. feedback is null when their message was already natural or there is no learner message yet. If the learner writes in another language, put the English way to say it in feedback.better and set note to "Try saying this out loud, then keep going."';
  return p + '\nDo NOT correct the learner and do NOT say their sentence back to them in better English: mistakes are discussed after the conversation, and being corrected every turn stops them talking. Behave like a real person. If you understood what they meant, even with mistakes, just carry on. Only when a message is genuinely unclear (a real listener would not be sure what they mean), ask the way a person would, e.g. "Sorry, do you mean the red one or the blue one?" or "I\'m not sure I follow. Could you say that another way?", without giving them a ready-made sentence to repeat. If they write in another language, say kindly that you only speak English and ask them to try in simple English.'
    + '\nAfter every learner message reply with JSON: {"reply": "your next line in English", "unclear": true if this reply asks them to clarify or say it again because you did not understand, else false' + move + '}.';
}

/* Mark the learner's last message from the AI's reply: unclear if the AI had to ask; repair if it was understood
   right after an unclear one. Called by chatCall with the parsed JSON. */
function chatMarkUnclear(r) {
  const mine = CHAT.view.filter(v => v.role === 'me'), last = mine[mine.length - 1], prev = mine[mine.length - 2];
  if (!last) return;
  if (r?.unclear === true) last.unclear = true;
  else if (prev?.unclear) {
    last.repair = true;
    (S.repairs ||= []).push({ t: Date.now(), fixed: true, src: 'chat' });
    save();
  }
  if (['asked', 'reacted', 'answer'].includes(r?.move)) last.move = r.move;
}
const chatStats = () => { const me = CHAT.view.filter(v => v.role === 'me'); return { msgs: me.length, unclear: me.filter(v => v.unclear).length, repair: me.filter(v => v.repair).length, help: me.filter(v => v.help).length, asked: me.filter(v => v.move === 'asked').length, reacted: me.filter(v => v.move === 'reacted').length }; };
/* The last two learner messages only answered: time for a nudge to react or ask back. */
const chatOnlyAnswering = () => { const me = CHAT.view.filter(v => v.role === 'me'); return me.length >= 2 && me.slice(-2).every(v => v.move === 'answer'); };

/* 求助: the learner is stuck on what they just tried to say (English, broken English or another language). One cheap call. */
async function chatHelp(v) {
  const lastAi = [...CHAT.view].reverse().find(x => x.role === 'ai');
  const j = await aiText(LEARNER + '\n\nIn a role-play (' + SCEN[CHAT.scen].label + '), the partner said: "' + (lastAi?.en || '') + '"\nThe learner tried to answer (speech-to-text, may be broken English or another language):\n"' + v.text + '"\n'
    + 'Give the simple, natural spoken English for what they meant, short enough to say right away.\nJSON: {"better": "...", "cue": "a short English situation where you would say it, e.g. At a café. Ask for a coffee.", "note": "one short simple English sentence: the key word or phrase"}', { think: false });
  v.help = true;
  v.fb = { better: String(j?.better || ''), cue: String(j?.cue || ''), note: String(j?.note || '') };
  save();
  return v.fb;
}

/* End-of-conversation review. In 不打断 mode this is where the corrections are: up to 5 of the learner's sentences
   most worth fixing, each with the reason, plus recurring patterns and chunks. Errors go into the error log. */
async function chatSummary() {
  const transcriptTxt = CHAT.view.map(v => (v.role === 'ai' ? 'Partner: ' + v.en : 'Learner: ' + v.text)).join('\n');
  const s = await aiText(LEARNER + '\n\nPractice conversation (' + SCEN[CHAT.scen].label + (CHAT.task ? '; learner\'s goal: ' + CHAT.task[1] : '') + '):\n---\n' + transcriptTxt.slice(-12000) + "\n---\nReview the LEARNER's English only. "
    + 'JSON: {"comment": "simple English, at most three sentences, an overall comment' + (CHAT.task ? ' that says whether the goal was reached' : '') + '", '
    + '"fixes": [{"said": "one of the learner\'s sentences, exactly as written", "better": "how a fluent speaker would say it", "cue": "a short English situation where you would say it", "why": "one short simple English sentence"}], '
    + '"patterns": [{"issue": "the problem that keeps coming back, in a few simple words", "example": "learner\'s words", "better": "corrected"}], '
    + '"chunks": [{"en": "multi-word chunk they could have used", "meaning": "a short simple English explanation"}]'
    + (CHAT.task ? ', "task": {"done": "yes" | "partly" | "no", "why": "one short simple English sentence: which lines of the conversation you judged from", "better": "only when not fully done: one natural English sentence, under 20 words, the learner could have said that would have got them there, else empty", "cue": "a short English situation where you would say it"}' : '') + '}. '
    + (CHAT.task ? 'Judge the goal strictly from what the learner actually said in the conversation; the partner doing the work for them does not count. ' : '')
    + 'fixes: the up to 5 sentences most worth fixing, the ones that would most confuse a listener first; skip sentences that were fine. At most 3 patterns, exactly 4 chunks.' + errPromptPart());
  if (s) {
    s.errKeys = errIngest(s.errors, 'AI Chat · ' + SCEN[CHAT.scen].label);
    const mineText = CHAT.view.filter(v => v.role === 'me').map(v => v.text).join(' ');
    s.used = (CHAT.chunks || []).filter(c => chunkUsed(c.en, mineText)).map(c => c.en);
    s.stats = chatStats();
    // what they asked for help with, then the sentences most worth fixing, become cards
    const src = SCEN[CHAT.scen].label;
    s.cards = [...gapIngest(CHAT.view.filter(v => v.help && v.fb?.better).map(v => ({ en: v.fb.better, cue: v.fb.cue })), 'Help', src),
      ...gapIngest((s.fixes || []).map(f => ({ en: f.better, cue: f.cue })), 'Fix', src)];
    if (CHAT.task && s.task && ['yes', 'partly', 'no'].includes(s.task.done)) {
      (S.chatTasks ||= []).push({ t: Date.now(), scen: CHAT.scen, task: CHAT.task[0], done: s.task.done });
      if (s.task.done !== 'yes' && s.task.better) s.cards.push(...gapIngest([{ en: s.task.better, cue: s.task.cue }], 'Goal', src));
      save();
    } else s.task = null;
  }
  return s;
}
