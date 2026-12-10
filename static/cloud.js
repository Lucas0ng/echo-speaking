'use strict';
/* Echo Cloud: sign-in / registration / guest trial, account & quota display, and Alipay billing / voucher slot.
   Dormant in local desktop mode (when STATUS.cloud is falsy). */

const CLOUD = {
  user: null,
  quota: null,
  plans: null,
  orders: [],
  tab: 'signin',
  busy: false,
  err: '',
  msg: '',
  notice: '',
  modal: null,
  orderResult: null,
  redeemMsg: '',
  redeemErr: '',
  upgradeMsg: '',
  upgradeErr: '',
  byokMsg: {},
};

const BYOK_STORE_KEY = 'echo_byok_v1';
const OWNER_BUDGET_NOTE = "The daily allowance runs on the site owner's own API keys—and the site owner is pretty broke. Please bring your own DeepSeek / Bailian API key below if you use this site regularly (free on Echo, no daily limits).";

function byokLoad() {
  try {
    const raw = localStorage.getItem(BYOK_STORE_KEY);
    if (!raw) return { deepseek: '', bailian: '' };
    const j = JSON.parse(raw);
    return {
      deepseek: String(j?.deepseek || '').trim(),
      bailian: String(j?.bailian || '').trim(),
    };
  } catch {
    return { deepseek: '', bailian: '' };
  }
}

function byokSave(patch) {
  const cur = byokLoad();
  const next = {
    deepseek: 'deepseek' in patch ? String(patch.deepseek || '').trim() : cur.deepseek,
    bailian: 'bailian' in patch ? String(patch.bailian || '').trim() : cur.bailian,
  };
  try {
    if (!next.deepseek && !next.bailian) localStorage.removeItem(BYOK_STORE_KEY);
    else localStorage.setItem(BYOK_STORE_KEY, JSON.stringify(next));
  } catch {}
  renderAccountChip();
  return next;
}

function byokClear() {
  try { localStorage.removeItem(BYOK_STORE_KEY); } catch {}
  CLOUD.byokMsg = {};
  renderAccountChip();
}

function byokActive() {
  const k = byokLoad();
  return { deepseek: !!k.deepseek, bailian: !!k.bailian, any: !!(k.deepseek || k.bailian) };
}

function byokHeaders() {
  if (!STATUS?.cloud) return {};
  const k = byokLoad();
  const out = {};
  if (k.deepseek) out['X-User-DeepSeek-Key'] = k.deepseek;
  if (k.bailian) out['X-User-Bailian-Key'] = k.bailian;
  return out;
}

function byokMask(k) {
  k = String(k || '').trim();
  if (!k) return '';
  return k.length <= 6 ? '••••' : '••••' + k.slice(-4);
}

function cloudSyncFromStatus(st) {
  if (!st || !st.cloud) return;
  CLOUD.user = st.auth?.user || null;
  CLOUD.quota = st.auth?.quota || null;
  renderAccountChip();
}

async function cloudRefreshAuth() {
  if (!STATUS?.cloud) return null;
  try {
    const j = await api('/api/auth/me');
    CLOUD.user = j.user || null;
    CLOUD.quota = j.quota || null;
    if (STATUS.auth) { STATUS.auth.user = CLOUD.user; STATUS.auth.quota = CLOUD.quota; }
    renderAccountChip();
    return j;
  } catch { return null; }
}

async function cloudLoadBilling() {
  if (!STATUS?.cloud) return;
  const [pl, od] = await Promise.all([
    api('/api/billing/plans').catch(() => null),
    CLOUD.user ? api('/api/billing/orders').catch(() => ({ orders: [] })) : Promise.resolve({ orders: [] }),
  ]);
  if (pl) CLOUD.plans = pl;
  if (od && Array.isArray(od.orders)) CLOUD.orders = od.orders;
}

function cloudFmtDate(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  return ymd(d);
}

/* ================= Auth Gate ================= */
function showAuthGate(notice = '') {
  CLOUD.notice = notice || '';
  CLOUD.err = '';
  const appEl = $('.app');
  const gate = $('#authGate');
  if (appEl) appEl.hidden = true;
  if (!gate) return;
  gate.hidden = false;
  renderAuthGate();
}

function hideAuthGate() {
  const appEl = $('.app');
  const gate = $('#authGate');
  if (gate) { gate.hidden = true; gate.replaceChildren(); }
  if (appEl) appEl.hidden = false;
}

function renderAuthGate() {
  const gate = $('#authGate');
  if (!gate || gate.hidden) return;
  const isReg = CLOUD.tab === 'register';
  const emailIn = h('input', { class: 'text', type: 'email', placeholder: 'you@example.com', autocomplete: 'email', required: true });
  const passIn = h('input', { class: 'text', type: 'password', placeholder: isReg ? 'At least 8 characters' : 'Your password', autocomplete: isReg ? 'new-password' : 'current-password', required: true });
  const nameIn = isReg ? h('input', { class: 'text', type: 'text', placeholder: 'Name (optional)', autocomplete: 'name' }) : null;

  const submitForm = async e => {
    e.preventDefault();
    if (CLOUD.busy) return;
    CLOUD.busy = true; CLOUD.err = ''; renderAuthGate();
    try {
      const endpoint = isReg ? '/api/auth/register' : '/api/auth/login';
      const body = isReg
        ? { email: emailIn.value.trim(), password: passIn.value, display_name: nameIn.value.trim() }
        : { email: emailIn.value.trim(), password: passIn.value };
      const j = await post(endpoint, body);
      CLOUD.user = j.user; CLOUD.quota = j.quota; CLOUD.busy = false; CLOUD.err = '';
      await bootAfterAuth();
    } catch (err) {
      CLOUD.busy = false; CLOUD.err = err.message; renderAuthGate();
    }
  };

  const startGuest = async () => {
    if (CLOUD.busy) return;
    CLOUD.busy = true; CLOUD.err = ''; renderAuthGate();
    try {
      const j = await post('/api/auth/guest', {});
      CLOUD.user = j.user; CLOUD.quota = j.quota; CLOUD.busy = false; CLOUD.err = '';
      await bootAfterAuth();
    } catch (err) {
      CLOUD.busy = false; CLOUD.err = err.message; renderAuthGate();
    }
  };

  const form = h('form', { class: 'auth-form', onsubmit: submitForm },
    isReg ? h('label', {}, 'Name', nameIn) : null,
    h('label', {}, 'Email', emailIn),
    h('label', {}, 'Password', passIn),
    CLOUD.err ? h('p', { class: 'err', text: CLOUD.err }) : null,
    h('button', { class: 'btn primary auth-submit', type: 'submit', disabled: CLOUD.busy },
      CLOUD.busy ? 'Working…' : isReg ? 'Create free account' : 'Sign in'));

  const card = h('div', { class: 'auth-card' },
    h('div', { class: 'auth-brand' },
      h('h1', { text: 'Echo' }),
      h('p', { class: 'auth-lead', text: 'An English-only studio for speaking and listening.' }),
      h('p', { class: 'hint', text: 'Every step asks you to speak out loud. Every recording is saved, and progress is measured by real speed, fillers and recordings.' })),
    CLOUD.notice ? h('p', { class: 'notice', text: CLOUD.notice }) : null,
    h('div', { class: 'row' },
      seg(['signin', 'register'], CLOUD.tab, v => { CLOUD.tab = v; CLOUD.err = ''; renderAuthGate(); }, v => (v === 'signin' ? 'Sign in' : 'Create account'))),
    form,
    h('div', { class: 'auth-divider' }, h('span', { text: 'or' })),
    h('div', { class: 'auth-guest' },
      h('button', { class: 'btn auth-submit', type: 'button', disabled: CLOUD.busy, onclick: startGuest }, 'Try right away as Guest'),
      h('p', { class: 'hint', text: 'No email needed for your first try (4 AI replies & 4 speech checks today). Save an account anytime in Settings, or add your own API key for unlimited use.' })));

  gate.replaceChildren(card);
}

/* ================= Sidebar Account Pill ================= */
function renderAccountChip() {
  const bar = $('#acctBar');
  if (!bar) return;
  if (!STATUS?.cloud || !CLOUD.user) { bar.hidden = true; return; }
  bar.hidden = false;
  const u = CLOUD.user;
  const q = CLOUD.quota;
  const own = byokActive();
  const pillLabel = own.deepseek ? 'Own key' : u.plan === 'pro' ? 'Pro' : u.plan === 'credits' ? '¥' + u.credits_yuan.toFixed(2) : u.is_guest ? 'Guest' : 'Free';
  const pillClass = (own.deepseek || u.plan === 'pro') ? 'good' : u.is_guest ? 'lamp' : '';
  const leftAi = q ? Math.max(0, (q.limits.ai || 0) - (q.used.ai || 0)) : null;
  const leftStt = q ? Math.max(0, (q.limits.stt || 0) - (q.used.stt || 0)) : null;
  const metaText = own.deepseek ? 'Using your own DeepSeek key' : leftAi != null ? leftAi + ' AI · ' + leftStt + ' mic left today' : null;
  bar.replaceChildren(
    h('button', {
      class: 'acct-chip',
      type: 'button',
      onclick: () => setTab('settings'),
      title: 'Account, daily allowance and API keys',
    },
      h('span', { class: 'acct-name', text: u.display_name || u.email || 'Account' }),
      h('span', { class: 'tag ' + pillClass, text: pillLabel }),
      metaText ? h('span', { class: 'acct-meta mono', text: metaText }) : null));
}

/* ================= Quota & Plan Reusable Views ================= */
function quotaMetersView(quota) {
  if (!quota) return null;
  const rows = [
    ['AI replies', quota.used.ai, quota.limits.ai],
    ['Speech checks', quota.used.stt, quota.limits.stt],
    ['Voice generations', quota.used.tts, quota.limits.tts],
    ['AI pronunciation reviews', quota.used.audio_ai, quota.limits.audio_ai],
  ];
  return h('div', { class: 'quota-grid' }, rows.map(([label, used, lim]) => {
    const pct = lim ? Math.min(100, Math.round((used / lim) * 100)) : 0;
    const warn = lim && used >= lim;
    return h('div', { class: 'quota-item' },
      h('div', { class: 'row' },
        h('span', { class: 'grow small', text: label }),
        h('span', { class: 'mono small ' + (warn ? 'err' : 'muted'), text: used + ' / ' + lim })),
      h('div', { class: 'progress' }, h('i', { style: 'width:' + pct + '%' + (warn ? ';background:var(--accent)' : '') })));
  }));
}

function planCardsView(onAfterChange) {
  const plans = (CLOUD.plans?.plans || []).filter(p => p.id !== 'free');
  const gw = CLOUD.plans?.gateway || STATUS.billing || { provider: 'alipay', ready: false };
  const u = CLOUD.user;
  const box = h('div', { class: 'plan-grid' });

  for (const p of plans) {
    const active = (p.id === 'pro_monthly' && u?.plan === 'pro');
    const btn = h('button', {
      class: 'btn ' + (p.id === 'pro_monthly' ? 'primary' : ''),
      disabled: CLOUD.busy,
      onclick: async () => {
        if (u?.is_guest) {
          CLOUD.orderResult = { error: 'Save your guest account with an email first (in the Account box above), so your plan is tied to your account.' };
          onAfterChange();
          return;
        }
        CLOUD.busy = true; CLOUD.orderResult = null; onAfterChange();
        try {
          const res = await post('/api/billing/checkout', { sku: p.id });
          CLOUD.orderResult = res;
          await cloudLoadBilling();
          if (res.pay_url) window.open(res.pay_url, '_blank', 'noopener');
        } catch (e) {
          CLOUD.orderResult = { error: e.message };
        }
        CLOUD.busy = false; onAfterChange();
      },
    }, active ? 'Extend with Alipay' : gw.ready ? 'Pay with Alipay' : 'Reserve with Alipay');

    box.append(h('div', { class: 'plan-card' + (p.id === 'pro_monthly' ? ' featured' : '') },
      h('div', { class: 'row' },
        h('b', { class: 'grow', text: p.name }),
        active ? h('span', { class: 'tag good', text: 'Active' }) : null),
      h('div', { class: 'plan-price mono' }, '¥' + p.price_yuan.toFixed(p.price_yuan % 1 ? 1 : 0), h('small', { text: ' / ' + p.period })),
      h('p', { class: 'hint', text: p.summary }),
      h('ul', { class: 'plan-perks small muted' },
        h('li', { text: p.limits.ai + ' AI replies & ' + p.limits.stt + ' speech checks / day' }),
        h('li', { text: p.limits.audio_ai + ' AI pronunciation reviews / day' }),
        h('li', { text: 'Up to ' + Math.round(p.limits.max_clip_secs / 60) + ' min per recording' })),
      btn));
  }

  const wrap = h('div', { class: 'card' }, box);
  if (CLOUD.orderResult) {
    if (CLOUD.orderResult.error) wrap.append(h('p', { class: 'err', text: CLOUD.orderResult.error }));
    else {
      wrap.append(h('div', { class: 'notice' },
        h('b', { text: 'Order ' + CLOUD.orderResult.order_id + ' · ¥' + Number(CLOUD.orderResult.amount_yuan || 0).toFixed(2) }),
        h('p', { class: 'small muted', text: CLOUD.orderResult.message }),
        CLOUD.orderResult.pay_url ? h('p', {}, h('a', { href: CLOUD.orderResult.pay_url, target: '_blank', rel: 'noopener' }, 'Open Alipay checkout')) : null));
    }
  }

  // Redeem code slot (works immediately for judges, testers, and manual Alipay activation)
  const codeIn = h('input', { class: 'text', type: 'text', placeholder: 'Enter voucher or Pro code (e.g. ECHO-XXXX)', autocomplete: 'off' });
  const redeemForm = h('form', {
    class: 'row redeem-row',
    onsubmit: async e => {
      e.preventDefault();
      const c = codeIn.value.trim(); if (!c) return;
      CLOUD.redeemMsg = ''; CLOUD.redeemErr = ''; CLOUD.busy = true; onAfterChange();
      try {
        const res = await post('/api/billing/redeem', { code: c });
        CLOUD.user = res.user; CLOUD.quota = res.quota;
        if (STATUS.auth) { STATUS.auth.user = res.user; STATUS.auth.quota = res.quota; }
        CLOUD.redeemMsg = 'Activated ' + res.plan_name + '. Your new allowance is live now.';
        codeIn.value = '';
        await cloudLoadBilling();
        renderAccountChip();
      } catch (err) {
        CLOUD.redeemErr = err.message;
      }
      CLOUD.busy = false; onAfterChange();
    },
  },
    h('div', { class: 'grow' }, codeIn),
    h('button', { class: 'btn', type: 'submit', disabled: CLOUD.busy }, 'Redeem code'));

  wrap.append(
    h('div', { class: 'redeem-box' },
      h('h4', { class: 'sub-h', text: 'Have a voucher or trial code?' }),
      redeemForm,
      CLOUD.redeemMsg ? h('p', { class: 'small', style: 'color:var(--good)', text: CLOUD.redeemMsg }) : null,
      CLOUD.redeemErr ? h('p', { class: 'err', text: CLOUD.redeemErr }) : null));
  return wrap;
}

/* ================= Bring Your Own API Key (Browser-Only) ================= */
function byokCardView(onAfterChange, { compact = false } = {}) {
  const keys = byokLoad();
  const defs = [
    {
      id: 'deepseek',
      title: 'DeepSeek API key',
      hint: 'Covers AI replies, word cards, dictation, feedback and speech recognition (unlimited, bypasses daily allowance).',
      placeholder: keys.deepseek ? 'Saved in this browser (' + byokMask(keys.deepseek) + '). Paste a new key to replace.' : 'sk-… from platform.deepseek.com',
    },
    ...(compact ? [] : [{
      id: 'bailian',
      title: 'Alibaba Cloud Bailian API key (optional)',
      hint: 'Covers cloud reading voices and AI pronunciation reviews (Qwen-Omni).',
      placeholder: keys.bailian ? 'Saved in this browser (' + byokMask(keys.bailian) + '). Paste a new key to replace.' : 'sk-… from Alibaba Cloud Bailian',
    }]),
  ];

  const rows = defs.map(d => {
    const has = !!keys[d.id];
    const inp = h('input', { class: 'text', type: 'password', placeholder: d.placeholder, autocomplete: 'off', spellcheck: 'false' });
    const msg = CLOUD.byokMsg[d.id] || '';
    const isErr = msg.startsWith('Error: ');
    const saveKey = () => {
      const v = inp.value.trim();
      if (!v) return false;
      byokSave({ [d.id]: v });
      inp.value = '';
      return true;
    };
    return h('div', { class: 'byok-item' },
      h('div', { class: 'row' },
        h('span', { class: has ? 'ok-dot' : 'no-dot' }),
        h('b', { class: 'small grow', text: d.title }),
        has ? h('span', { class: 'tag good', text: 'Active · ' + byokMask(keys[d.id]) }) : null),
      h('p', { class: 'hint', text: d.hint }),
      inp,
      h('div', { class: 'row' },
        h('button', {
          class: 'btn primary',
          type: 'button',
          disabled: CLOUD.busy,
          onclick: () => {
            if (!saveKey()) { CLOUD.byokMsg[d.id] = 'Error: Paste an API key first.'; onAfterChange(); return; }
            CLOUD.byokMsg[d.id] = 'Saved in this browser. Your next requests will use your own key.';
            onAfterChange();
          },
        }, has ? 'Replace' : 'Save key'),
        h('button', {
          class: 'btn',
          type: 'button',
          disabled: CLOUD.busy,
          onclick: async () => {
            if (inp.value.trim()) saveKey();
            if (!byokLoad()[d.id]) { CLOUD.byokMsg[d.id] = 'Error: Paste an API key first.'; onAfterChange(); return; }
            CLOUD.busy = true; CLOUD.byokMsg[d.id] = 'Testing…'; onAfterChange();
            try {
              const r = await post('/api/byok/test', { provider: d.id });
              CLOUD.byokMsg[d.id] = 'Connected: ' + (r.reply || 'OK');
            } catch (err) {
              CLOUD.byokMsg[d.id] = 'Error: ' + err.message;
            }
            CLOUD.busy = false; onAfterChange();
          },
        }, 'Test'),
        has ? h('button', {
          class: 'btn ghost',
          type: 'button',
          disabled: CLOUD.busy,
          onclick: () => {
            byokSave({ [d.id]: '' });
            CLOUD.byokMsg[d.id] = 'Removed from this browser.';
            onAfterChange();
          },
        }, 'Clear') : null),
      msg ? h('p', { class: isErr ? 'err' : 'small', style: isErr ? '' : 'color:var(--good)', text: isErr ? msg.slice(7) : msg }) : null);
  });

  return h('div', { class: compact ? 'redeem-box' : 'prov' },
    h(compact ? 'h4' : 'h3', { class: compact ? 'sub-h' : '', text: compact ? 'Or keep practising free with your own DeepSeek API key' : 'Use your own API keys (free, no daily limits)' }),
    h('p', { class: 'hint', text: 'Keys stay only in this browser (cleared when you sign out) and are forwarded over HTTPS to the official DeepSeek / Bailian APIs. Echo never stores your keys on the server.' }),
    ...rows);
}

/* ================= Upgrade Modal (triggered on HTTP 402) ================= */
function closeUpgradeModal() {
  if (CLOUD.modal) { CLOUD.modal.remove(); CLOUD.modal = null; }
}

async function openUpgradeModal(reason = '') {
  if (!STATUS?.cloud) return;
  closeUpgradeModal();
  await Promise.all([cloudRefreshAuth(), cloudLoadBilling()]);
  const backdrop = h('div', {
    class: 'modal-backdrop',
    onclick: e => { if (e.target === backdrop) closeUpgradeModal(); },
  });
  const paint = () => {
    const card = h('div', { class: 'modal-card', role: 'dialog', 'aria-label': 'Plan and daily allowance' },
      h('div', { class: 'row' },
        h('h2', { class: 'grow', text: 'Daily allowance & plans' }),
        h('button', { class: 'btn ghost icon-btn', 'aria-label': 'Close', onclick: closeUpgradeModal }, ic('x'))),
      reason ? h('p', { class: 'notice', text: reason }) : null,
      quotaMetersView(CLOUD.quota),
      h('p', { class: 'notice', text: OWNER_BUDGET_NOTE }),
      planCardsView(paint),
      byokCardView(paint, { compact: true }),
      h('div', { class: 'row' },
        h('span', { class: 'grow hint', text: 'Daily limits reset at 00:00 Beijing time. Cached word cards and phrases do not use your allowance.' }),
        h('button', { class: 'btn ghost', onclick: () => { closeUpgradeModal(); setTab('settings'); } }, 'Open Settings')));
    backdrop.replaceChildren(card);
  };
  paint();
  document.body.append(backdrop);
  CLOUD.modal = backdrop;
}

/* ================= Cloud Settings Page ================= */
async function renderCloudSettings(root, status) {
  await Promise.all([cloudRefreshAuth(), cloudLoadBilling()]);
  const U = await api('/api/usage').catch(() => null);
  const u = CLOUD.user;
  const q = U?.quota || CLOUD.quota;
  const frag = [h('h2', { class: 'page-title', text: 'Settings' })];

  // 1. Account card
  if (u) {
    const acctKids = [
      h('div', { class: 'row' },
        h('h3', { class: 'grow', text: 'Account' }),
        h('span', { class: 'tag ' + (u.plan === 'pro' ? 'good' : u.is_guest ? 'lamp' : ''), text: u.plan_label })),
      h('p', {},
        h('b', { text: u.display_name }),
        u.email ? h('span', { class: 'muted', text: ' · ' + u.email }) : h('span', { class: 'muted', text: ' · Guest session (stored on this browser)' })),
      u.plan === 'pro' && u.plan_expires_at ? h('p', { class: 'hint', text: 'Echo Pro active until ' + cloudFmtDate(u.plan_expires_at) + '.' }) : null,
      u.credits_yuan > 0 ? h('p', { class: 'hint', text: 'Practice Credits balance: ¥' + u.credits_yuan.toFixed(2) + ' (never expires).' }) : null,
    ];

    if (u.is_guest) {
      const em = h('input', { class: 'text', type: 'email', placeholder: 'you@example.com', required: true });
      const pw = h('input', { class: 'text', type: 'password', placeholder: 'Password (8+ characters)', required: true });
      const nm = h('input', { class: 'text', type: 'text', placeholder: 'Name (optional)' });
      acctKids.push(
        h('form', {
          class: 'card save-guest-form',
          onsubmit: async e => {
            e.preventDefault();
            CLOUD.upgradeErr = ''; CLOUD.upgradeMsg = '';
            try {
              const res = await post('/api/auth/upgrade-guest', { email: em.value.trim(), password: pw.value, display_name: nm.value.trim() });
              CLOUD.user = res.user; CLOUD.quota = res.quota;
              if (STATUS.auth) { STATUS.auth.user = res.user; STATUS.auth.quota = res.quota; }
              CLOUD.upgradeMsg = 'Account saved. Your free daily allowance is now upgraded to 8 AI replies and 8 speech checks (or add your own API key below for unlimited use).';
              renderAccountChip(); renderSettings();
            } catch (err) {
              CLOUD.upgradeErr = err.message; renderSettings();
            }
          },
        },
          h('p', { class: 'small', text: 'Save your recordings and progress across devices with an email and password (also doubles your free daily allowance from 4 to 8).' }),
          h('div', { class: 'form-grid' }, em, pw, nm),
          h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'submit' }, 'Save account')),
          CLOUD.upgradeMsg ? h('p', { class: 'small', style: 'color:var(--good)', text: CLOUD.upgradeMsg }) : null,
          CLOUD.upgradeErr ? h('p', { class: 'err', text: CLOUD.upgradeErr }) : null));
    }

    acctKids.push(h('div', { class: 'row' },
      h('button', {
        class: 'btn ghost',
        onclick: async () => {
          flushSave();
          byokClear();
          try { await post('/api/auth/logout', {}); } catch {}
          CLOUD.user = null; CLOUD.quota = null;
          if (STATUS.auth) { STATUS.auth.user = null; STATUS.auth.quota = null; }
          stateLoaded = false;
          renderAccountChip();
          showAuthGate('You have signed out.');
        },
      }, 'Sign out')));
    frag.push(h('div', { class: 'prov' }, ...acctKids));
  }

  // 2. Plan & daily allowance
  frag.push(h('div', { class: 'prov' },
    h('h3', { text: 'Plan & daily allowance (' + (q?.day || today()) + ')' }),
    quotaMetersView(q),
    h('p', { class: 'notice', text: OWNER_BUDGET_NOTE }),
    h('p', { class: 'hint', text: 'Resets daily at 00:00 Beijing time. Cached word cards and TTS audio do not count against your allowance.' }),
    planCardsView(() => renderSettings())));

  // 2b. Bring Your Own API Key (free, browser-only)
  frag.push(byokCardView(() => renderSettings()));

  // 3. Recent orders
  if (CLOUD.orders.length) {
    frag.push(h('div', { class: 'prov' },
      h('h3', { text: 'Orders' }),
      CLOUD.orders.map(o => h('div', { class: 'usage-row' },
        h('span', { class: 'grow', text: o.plan_name + ' · ' + o.id }),
        h('span', { class: 'hint', text: cloudFmtDate(o.created_at) + ' · ' + o.provider }),
        h('span', { class: 'tag ' + (o.status === 'paid' ? 'good' : ''), text: o.status }),
        h('b', { class: 'mono', text: '¥' + Number(o.amount_yuan || 0).toFixed(2) })))));
  }

  // 4. Learning levels
  frag.push(settingsLearning(status));

  // 5. Voices (per-user preference in S.prefs, never mutating server config)
  const tv = await api('/api/tts/voices').catch(() => null);
  const ttsVoices = tv?.voices?.length ? tv.voices : [{ id: status.tts?.voice || 'Ava_v3.1', label: 'Ava · American, female' }];
  const serverTtsOn = !!status.tts?.on || byokActive().bailian;
  const userTtsOn = serverTtsOn && S.prefs.ttsOn !== false;
  const curVoice = S.prefs.ttsVoice || status.tts?.voice || 'Ava_v3.1';
  const ttsSwitch = seg(['system', 'bailian'], userTtsOn ? 'bailian' : 'system', v => {
    S.prefs.ttsOn = v === 'bailian';
    save();
    renderSettings();
  }, v => (v === 'system' ? 'Device voice' : 'Cloud voice'));
  if (!serverTtsOn) {
    const bBtn = $$('button', ttsSwitch)[1];
    if (bBtn) { bBtn.disabled = true; bBtn.style.opacity = '.45'; }
  }
  const ttsSel = h('select', {
    id: 'ttsVoice',
    disabled: !userTtsOn,
    onchange: e => { S.prefs.ttsVoice = e.target.value; save(); },
  }, ttsVoices.map(v => h('option', { value: v.id, selected: v.id === curVoice }, v.label)));
  const vsel = h('select', {
    id: 'voiceSel',
    onchange: e => { S.prefs.voice = e.target.value; save(); },
  }, h('option', { value: '' }, 'Choose automatically'), VOICES.map(v => h('option', { value: v.voiceURI, selected: v.voiceURI === S.prefs.voice }, voiceName(v) + ' (' + v.lang + ')')));
  const rv = h('span', { class: 'mono', text: (S.prefs.ttsRate || 0.95).toFixed(2) + '×' });

  frag.push(h('div', { class: 'prov' },
    h('h3', { text: 'Voices' }),
    h('label', { class: 'row' }, ttsSwitch),
    h('label', {}, 'Cloud voice', ttsSel),
    h('div', { class: 'row' }, h('button', { class: 'btn', onclick: e => say("I'd like a coffee, please. Is that for here or to go?", e.currentTarget) }, ic('speak'), 'Try it')),
    h('label', {}, 'Device voice (fallback)', vsel),
    h('label', {}, h('span', {}, 'Speaking speed ', rv),
      h('input', { type: 'range', min: 0.6, max: 1.2, step: 0.05, value: S.prefs.ttsRate || 0.95, oninput: e => { S.prefs.ttsRate = +e.target.value; rv.textContent = (+e.target.value).toFixed(2) + '×'; }, onchange: save }))));

  // 6. Monthly AI usage summary
  if (U && U.models.length) {
    const tok = n => n.toLocaleString('en-US');
    frag.push(h('div', { class: 'prov' },
      h('h3', { text: 'Your AI usage this month (' + U.month + ')' }),
      h('div', { class: 'usage-total' }, h('b', { text: U.models.reduce((a, m) => a + m.calls, 0) + ' calls' }), h('span', { class: 'hint', text: 'Estimated cost ¥' + U.total.toFixed(2) })),
      U.models.map(m => h('div', { class: 'usage-row' },
        h('span', { class: 'grow', text: m.provider + ' · ' + m.model }),
        h('span', { class: 'hint', text: m.calls + (m.calls === 1 ? ' call' : ' calls') + (m.in || m.out ? ' · ' + tok(m.in) + ' in / ' + tok(m.out) + ' out' : '') })))));
  }

  root.replaceChildren(...frag);
}
