// App shell: sign-in, navigation, dashboard numbers and live updates.
import { db, me, fetchStats, fetchSettings, setSendingPaused, loadSequences } from './api.js';
import { esc, toast, debounce, icons, confirmModal } from './ui.js';
import { loadStages } from './stages.js';
import { closeDrawer, refreshDrawer, isDrawerOpen, openDrawer } from './drawer.js';
import * as leadsView from './views/leads.js';
import * as pipelineView from './views/pipeline.js';
import * as activityView from './views/activity.js';
import * as emailsView from './views/emails.js';
import * as dashboardView from './views/dashboard.js';
import * as settingsView from './views/settings.js';
import * as calendarView from './views/calendar.js';
import * as campaignsView from './views/campaigns.js';

const VIEWS = {
  dashboard: { mod: dashboardView, icon: icons.chart, title: 'Dashboard', sub: 'How many leads, where they come from, where they are now, and how each Meta campaign, ad set and ad is doing.' },
  meta:     { mod: campaignsView, icon: icons.megaphone, title: 'Meta ads', sub: 'Every Meta campaign, ad set and ad: spend, clicks and results from Meta next to leads, clients and revenue from the CRM. Updated from Meta once a day.' },
  leads:    { mod: leadsView,    icon: icons.table,    title: 'Leads',    sub: 'Everyone who booked a call or filled in the coaching-call form, what stage they are in, and which emails they are getting.', stats: true },
  pipeline: { mod: pipelineView, icon: icons.board,    title: 'Pipeline', sub: 'The same leads, grouped by stage.', stats: true },
  calendar:  { mod: calendarView, icon: icons.calendar, title: 'Calendar',  sub: 'Every Calendly call on a calendar, so you can see which days and times are already booked.' },
  activity:  { mod: activityView, icon: icons.activity, title: 'Activity',  sub: 'Every email, reply, rebook and stage change, newest first.' },
  emails:    { mod: emailsView,   icon: icons.mail,     title: 'Sequences', sub: 'Follow-up emails sent from Outlook. Each stage can have as many sequences as you like.' },
  settings:  { mod: settingsView, icon: icons.gear,     title: 'Settings',  sub: 'Stages and other things that shape how the CRM works.' }
};

const app = document.getElementById('app');
const state = { session: null, view: null, stats: null, settings: null };

// ---------- sign in ----------

const LOGIN_MODES = {
  password: { intro: 'Sign in with your email and password.', button: 'Sign in' },
  link:     { intro: "We'll email you a one-time sign-in link. No password needed.", button: 'Email me a sign-in link' },
  forgot:   { intro: "Enter your email and we'll send you a link to choose a new password.", button: 'Send reset link' }
};

// Supabase's free email service only sends a few emails per hour, so passwords are the main way in.
const EMAIL_LIMIT = 'Email limit reached. The free email service only sends a few per hour. Sign in with your password, or try again later.';

function renderLogin(mode = 'password', message = '', email = '') {
  const m = LOGIN_MODES[mode];
  app.innerHTML = `
    <main class="auth">
      <div class="auth-card">
        <p class="eyebrow">True Self Health</p>
        <h1>Follow-up CRM</h1>
        <p class="muted">${esc(m.intro)}</p>
        <form id="login-form" class="form-stack" novalidate>
          <label class="field"><span>Email</span><input type="email" id="login-email" placeholder="you@example.com" required autocomplete="email" value="${esc(email)}"></label>
          ${mode === 'password' ? `
          <label class="field"><span class="field-label-row">Password <button type="button" class="link small" data-mode="forgot">Forgot password?</button></span>
            <input type="password" id="login-password" required autocomplete="current-password"></label>` : ''}
          <button class="btn btn-block" type="submit">${esc(m.button)}</button>
        </form>
        <p class="auth-notice" id="login-notice" role="status">${esc(message)}</p>
        <div class="auth-links">
          ${mode === 'password'
            ? '<button type="button" class="link" data-mode="link">Email me a sign-in link instead</button>'
            : '<button type="button" class="link" data-mode="password">Back to password sign in</button>'}
        </div>
      </div>
    </main>`;

  const emailInput = document.getElementById('login-email');
  (emailInput.value ? document.getElementById('login-password') || emailInput : emailInput).focus();
  app.querySelectorAll('[data-mode]').forEach(b =>
    b.addEventListener('click', () => renderLogin(b.dataset.mode, '', emailInput.value.trim())));

  document.getElementById('login-form').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = e.target.querySelector('button[type="submit"]');
    const notice = document.getElementById('login-notice');
    const addr = emailInput.value.trim();
    if (!/^\S+@\S+\.\S+$/.test(addr)) { notice.textContent = 'Enter a valid email.'; return; }
    btn.disabled = true;
    btn.textContent = mode === 'password' ? 'Signing in...' : 'Sending...';
    const back = window.location.origin + window.location.pathname;
    let error;
    if (mode === 'password') {
      const password = document.getElementById('login-password').value;
      if (!password) { notice.textContent = 'Enter your password.'; btn.disabled = false; btn.textContent = m.button; return; }
      ({ error } = await db.auth.signInWithPassword({ email: addr, password }));
    } else if (mode === 'link') {
      ({ error } = await db.auth.signInWithOtp({ email: addr, options: { shouldCreateUser: false, emailRedirectTo: back } }));
    } else {
      ({ error } = await db.auth.resetPasswordForEmail(addr, { redirectTo: back }));
    }
    if (!document.body.contains(btn)) return; // signed in, the app already replaced this screen
    btn.disabled = false;
    btn.textContent = m.button;
    if (mode === 'password') {
      notice.textContent = !error ? ''
        : error.status === 429 ? 'Too many tries. Wait a minute and try again.'
        : 'Wrong email or password. Never set one? Use "Email me a sign-in link instead", then "Set password" once you are in.';
    } else if (error) {
      notice.textContent = error.status === 429 ? EMAIL_LIMIT
        : mode === 'link' ? 'That email does not have access. Ask Saqib to add you.' : 'Could not send the reset link. Try again later.';
    } else {
      notice.textContent = mode === 'link' ? 'Check your inbox for the sign-in link.' : 'If that email has access, a reset link is on its way.';
    }
  });
}

// Lets a signed-in user choose (or change) their password. Also used after a "forgot password" link.
function openPasswordModal({ recovery = false } = {}) {
  document.getElementById('pw-overlay')?.remove();
  const el = document.createElement('div');
  el.className = 'modal-overlay open';
  el.id = 'pw-overlay';
  el.innerHTML = `
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="pw-title">
      <button class="modal-close" data-close aria-label="Close">&times;</button>
      <h2 id="pw-title">${recovery ? 'Choose a new password' : 'Set a password'}</h2>
      <p>At least 10 characters. After this you can sign in with your email and password, no email link needed.</p>
      <form id="pw-form" class="form-stack" novalidate>
        <label class="field"><span>New password</span><input type="password" id="pw-new" autocomplete="new-password" required></label>
        <label class="field"><span>Type it again</span><input type="password" id="pw-again" autocomplete="new-password" required></label>
        <p class="auth-notice" id="pw-notice" role="status"></p>
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" data-close>Cancel</button>
          <button type="submit" class="btn">Save password</button>
        </div>
      </form>
    </div>`;
  document.body.appendChild(el);
  const close = () => { el.remove(); document.removeEventListener('keydown', onKey, true); };
  const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  el.addEventListener('click', e => { if (e.target === el || e.target.closest('[data-close]')) close(); });
  el.querySelector('#pw-new').focus();

  el.querySelector('#pw-form').addEventListener('submit', async e => {
    e.preventDefault();
    const pw = el.querySelector('#pw-new').value;
    const again = el.querySelector('#pw-again').value;
    const notice = el.querySelector('#pw-notice');
    if (pw.length < 10) { notice.textContent = 'Use at least 10 characters.'; return; }
    if (pw !== again) { notice.textContent = "The two passwords don't match."; return; }
    const btn = e.target.querySelector('button[type="submit"]');
    btn.disabled = true;
    const { error } = await db.auth.updateUser({ password: pw });
    btn.disabled = false;
    if (error) {
      notice.textContent = /different from the old/i.test(error.message) ? 'That is already your password. Pick a new one.'
        : error.status === 429 ? 'Too many tries. Wait a minute and try again.' : 'Could not save: ' + error.message;
      return;
    }
    close();
    toast('Password saved. You can sign in with it from now on.');
  });
}

function renderNoAccess(email) {
  app.innerHTML = `
    <main class="auth">
      <div class="auth-card">
        <p class="eyebrow">True Self Health</p>
        <h1>No access yet</h1>
        <p class="muted">${esc(email)} is signed in but isn't on the access list. Ask Saqib to add you.</p>
        <button class="btn btn-secondary btn-block" id="signout">Sign out</button>
      </div>
    </main>`;
  document.getElementById('signout').addEventListener('click', () => db.auth.signOut());
}

// ---------- shell ----------

function renderShell() {
  app.innerHTML = `
    <div class="shell">
      <aside class="sidebar">
        <div class="brand">
          <span class="brand-mark" aria-hidden="true"></span>
          <span class="brand-text"><span class="eyebrow">True Self Health</span><span class="brand-name">Follow-up CRM</span></span>
        </div>
        <nav class="nav" aria-label="Main">
          ${Object.entries(VIEWS).map(([key, v]) => `<a href="#/${key}" data-nav="${key}">${v.icon}<span>${esc(v.title)}</span></a>`).join('')}
        </nav>
        <div class="side-foot">
          <button class="pause-toggle" id="pause-toggle" title="Stops every follow-up email at once. Nobody loses their place.">Pause all emails</button>
          <span class="live" id="live" title="Updates appear without refreshing"><span class="live-dot"></span><span id="live-text">Connecting</span></span>
          <span class="me" title="${esc(me.email)}">${esc(me.email)}</span>
          <span class="side-links"><button class="link" id="set-password">Set password</button><button class="link" id="signout">Sign out</button></span>
        </div>
      </aside>
      <main class="main">
        <div class="paused-banner" id="paused-banner" role="status" hidden>
          <span><strong>All follow-up emails are paused</strong><span data-who></span>. Nobody is being emailed. Replies, rebooks and new bookings are still tracked.</span>
          <button class="btn btn-sm" id="banner-resume">Resume emails</button>
        </div>
        <header class="page-head">
          <h1 id="page-title"></h1>
          <p id="page-sub" class="muted"></p>
        </header>
        <section class="stats stats-6" id="stats" hidden></section>
        <div id="view"></div>
      </main>
    </div>
    <div class="drawer-overlay" id="drawer-overlay"></div>
    <aside class="drawer" id="drawer" role="dialog" aria-modal="true" aria-label="Lead details"></aside>`;

  document.getElementById('signout').addEventListener('click', () => db.auth.signOut());
  document.getElementById('set-password').addEventListener('click', () => openPasswordModal());
  document.getElementById('pause-toggle').addEventListener('click', togglePause);
  document.getElementById('banner-resume').addEventListener('click', togglePause);
  document.getElementById('drawer-overlay').addEventListener('click', closeDrawer);
}

function currentKey() {
  const key = (location.hash.match(/^#\/(\w+)/) || [])[1];
  return VIEWS[key] ? key : 'leads';
}

async function route() {
  const key = currentKey();
  if (state.view === 'emails' && key !== 'emails' && emailsView.hasUnsaved() &&
      !window.confirm('You have unsaved sequence changes. Leave anyway?')) {
    history.replaceState(null, '', '#/emails');
    return;
  }
  state.view = key;
  const v = VIEWS[key];
  document.querySelectorAll('[data-nav]').forEach(a => a.classList.toggle('active', a.dataset.nav === key));
  document.querySelectorAll('[data-nav]').forEach(a => a.toggleAttribute('aria-current', a.dataset.nav === key));
  document.getElementById('page-title').textContent = v.title;
  document.getElementById('page-sub').textContent = v.sub;
  document.title = `${v.title} | Follow-up CRM`;
  document.getElementById('stats').hidden = !v.stats;
  const linkedLead = new URLSearchParams(location.hash.split('?')[1] || '').get('lead');
  closeDrawer();
  v.mod.mount(document.getElementById('view'), { stats: state.stats });
  // A shared link like #/leads?lead=<id> opens that lead.
  if (linkedLead && /^[0-9a-f-]{36}$/i.test(linkedLead)) openDrawer(linkedLead);
}

// ---------- dashboard numbers ----------

async function loadStats() {
  try {
    state.stats = await fetchStats();
  } catch (e) {
    toast('Could not load totals: ' + e.message);
    return;
  }
  renderStats();
  VIEWS[state.view]?.mod.onStats?.(state.stats);
}

function renderStats() {
  const s = state.stats;
  const el = document.getElementById('stats');
  if (!s || !el) return;
  const tile = (label, value, sub = '', accent = false) =>
    `<div class="stat"><div class="stat-label">${esc(label)}</div><div class="stat-value${accent ? ' accent' : ''}">${esc(value)}</div>${sub ? `<div class="stat-sub">${esc(sub)}</div>` : ''}</div>`;
  el.innerHTML =
    tile('Leads tracked', s.total.toLocaleString(), `${(s.applied || 0).toLocaleString()} from the coaching-call form`) +
    tile('Bookings', (s.bookings ?? s.total).toLocaleString(), 'Booked a call on Calendly') +
    tile('Upcoming calls', (s.by_status?.booked || 0).toLocaleString(), 'Booked, call not happened yet') +
    tile('No-shows', s.no_shows.toLocaleString(), s.bookings ? `${Math.round((s.no_shows / s.bookings) * 100)}% of bookings` : '') +
    tile('Getting emails now', (s.running || 0).toLocaleString(), s.paused ? `${s.paused} paused` : `${s.emails_sent_7d} sent in the last 7 days`) +
    tile('Needs your reply', (s.needs_reply || 0).toLocaleString(), s.needs_reply ? 'They emailed. Reply in Outlook.' : `${s.replies_7d} ${s.replies_7d === 1 ? 'reply' : 'replies'} in 7 days`, !!s.needs_reply);
}

// ---------- pause all emails ----------

async function loadSettings() {
  try {
    state.settings = await fetchSettings();
  } catch (e) {
    toast('Could not load settings: ' + e.message);
    return;
  }
  renderPause();
}

function renderPause() {
  const paused = !!state.settings?.sending_paused;
  const btn = document.getElementById('pause-toggle');
  const banner = document.getElementById('paused-banner');
  if (!btn || !banner) return;
  btn.textContent = paused ? 'Emails paused: resume' : 'Pause all emails';
  btn.classList.toggle('on', paused);
  btn.setAttribute('aria-pressed', String(paused));
  banner.hidden = !paused;
  banner.querySelector('[data-who]').textContent = paused && state.settings.paused_by ? ` by ${state.settings.paused_by}` : '';
}

async function togglePause() {
  const paused = !!state.settings?.sending_paused;
  const ok = await confirmModal(paused
    ? { title: 'Resume all emails?', text: 'Follow-up emails start going out again at the next check (every 5 minutes). Anyone whose email came due while paused gets it then, during their 8am to 8pm.', yes: 'Resume emails' }
    : { title: 'Pause all emails?', text: 'No follow-up email goes out to anyone until you resume. Nobody loses their place. Replies, rebooks and new bookings are still tracked.', yes: 'Pause all emails' });
  if (!ok) return;
  try {
    await setSendingPaused(!paused);
    await loadSettings();
    toast(paused ? 'Emails resumed' : 'All emails paused');
  } catch (e) {
    toast('Could not change it: ' + e.message);
  }
}

// ---------- live updates ----------

const refreshAll = debounce(() => {
  loadStats();
  VIEWS[state.view]?.mod.refresh?.();
  if (isDrawerOpen()) refreshDrawer();
}, 500);

// Sequence names and totals show up on every page, so reload them when one changes.
const refreshSequences = debounce(async () => {
  try { await loadSequences(); } catch { return; }
  refreshAll();
}, 300);

// A stage was added or renamed in the database: reload the list and redraw the page (filters and columns change).
const refreshStages = debounce(async () => {
  try { await loadStages(); } catch { return; }
  if (state.view === 'emails' && emailsView.hasUnsaved()) return; // don't wipe half-written emails; the list updates on the next visit
  route();
  if (isDrawerOpen()) refreshDrawer();
}, 300);

let channel;
function subscribeLive() {
  if (channel) return;
  channel = db.channel('crm-live')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'leads' }, refreshAll)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'activities' }, refreshAll)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'calendly_bookings' }, refreshAll)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'outbox' }, () => { if (isDrawerOpen()) refreshDrawer(); })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'crm_settings' }, () => { loadSettings(); if (isDrawerOpen()) refreshDrawer(); })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'sequences' }, refreshSequences)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'stages' }, refreshStages)
    .subscribe(status => {
      const live = document.getElementById('live');
      const text = document.getElementById('live-text');
      if (!live) return;
      const on = status === 'SUBSCRIBED';
      live.classList.toggle('on', on);
      text.textContent = on ? 'Live' : 'Reconnecting';
    });
}

window.addEventListener('crm:changed', refreshAll);
window.addEventListener('hashchange', route);
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && isDrawerOpen() && !document.getElementById('confirm-overlay').classList.contains('open')) closeDrawer();
});
window.addEventListener('beforeunload', e => {
  if (state.view === 'emails' && emailsView.hasUnsaved()) { e.preventDefault(); e.returnValue = ''; }
});

// ---------- boot ----------

async function showApp(session) {
  state.session = session;
  me.email = session.user.email;
  app.innerHTML = '<div class="boot"><span class="spinner"></span></div>';
  const { data: allowed, error } = await db.rpc('crm_access_check');
  if (error || allowed !== true) { renderNoAccess(session.user.email); return; }
  renderShell();
  await Promise.all([loadStats(), loadSettings(), loadStages().catch(e => toast('Could not load stages: ' + e.message)), loadSequences().catch(e => toast('Could not load sequences: ' + e.message))]);
  route();
  subscribeLive();
}

db.auth.onAuthStateChange((event, session) => {
  if (event === 'PASSWORD_RECOVERY') setTimeout(() => openPasswordModal({ recovery: true }), 0);
  if (event === 'SIGNED_OUT') {
    state.session = null;
    if (channel) { db.removeChannel(channel); channel = null; }
    renderLogin();
    return;
  }
  if (session && !state.session) showApp(session);
});

const { data: { session } } = await db.auth.getSession();
if (session && !state.session) showApp(session);
else if (!session) renderLogin();
