// "Connect Claude" page. Claude (or another AI app) sends the person here when they add the CRM's
// MCP connector. They sign in with their normal CRM login, see which app is asking, and click Allow.
// Supabase then hands that app a token that acts as THIS person, with the same access as the website.
//
// Safety:
// - Only people on the CRM access list can approve (checked before showing the Allow button).
// - The app's name is chosen by the app itself, so we also show where it will send you back to
//   (e.g. claude.ai). If that is not a site you recognise, click Deny.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

const db = createClient(SUPABASE_URL, SUPABASE_KEY);
const card = document.getElementById('card');
const authId = new URLSearchParams(location.search).get('authorization_id');

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function show(title, html) {
  card.innerHTML = `<p class="eyebrow">True Self Health</p><h1>${esc(title)}</h1>${html}`;
}

function message(title, text, { signOut = false } = {}) {
  show(title, `<p class="muted">${esc(text)}</p>${signOut ? '<button class="btn btn-secondary btn-block" id="signout">Sign in as someone else</button>' : ''}`);
  document.getElementById('signout')?.addEventListener('click', async () => { await db.auth.signOut(); start(); });
}

function renderLogin(notice = '') {
  show('Connect Claude', `
    <p class="muted">Sign in with your CRM email and password to connect.</p>
    <form id="login-form" class="form-stack" novalidate>
      <label class="field"><span>Email</span><input type="email" id="login-email" required autocomplete="email" placeholder="you@example.com"></label>
      <label class="field"><span>Password</span><input type="password" id="login-password" required autocomplete="current-password"></label>
      <button class="btn btn-block" type="submit">Sign in</button>
    </form>
    <p class="auth-notice" id="login-notice" role="status">${esc(notice)}</p>
    <p class="muted small">Never set a password? Open the CRM, sign in with an email link, then choose "Set password". Then come back and connect again.</p>`);
  document.getElementById('login-email').focus();
  document.getElementById('login-form').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = e.target.querySelector('button');
    const email = document.getElementById('login-email').value.trim();
    const password = document.getElementById('login-password').value;
    const notice = document.getElementById('login-notice');
    if (!email || !password) { notice.textContent = 'Enter your email and password.'; return; }
    btn.disabled = true; btn.textContent = 'Signing in...';
    const { error } = await db.auth.signInWithPassword({ email, password });
    if (error) {
      btn.disabled = false; btn.textContent = 'Sign in';
      notice.textContent = error.status === 429 ? 'Too many tries. Wait a minute and try again.' : 'Wrong email or password.';
      return;
    }
    start();
  });
}

async function start() {
  if (!authId) {
    message('Nothing to connect', 'This page opens by itself when you add the CRM connector in Claude. Start from Claude: Settings, Connectors, Add custom connector.');
    return;
  }
  const { data: { session } } = await db.auth.getSession();
  if (!session) { renderLogin(); return; }

  const { data: allowed } = await db.rpc('crm_access_check');
  if (allowed !== true) {
    message('No access', `${session.user.email} is not on the CRM access list. Ask Saqib to add you.`, { signOut: true });
    return;
  }

  const { data, error } = await db.auth.oauth.getAuthorizationDetails(authId);
  if (error || !data) {
    message('This link has expired', 'Go back to Claude and click Connect again.', { signOut: false });
    return;
  }
  // Already approved before: go straight back to the app.
  if (data.redirect_url && !data.authorization_id) { location.assign(data.redirect_url); return; }

  const appName = data.client?.name || data.client?.client_name || 'An app';
  let backTo = '';
  try { backTo = new URL(data.redirect_uri || data.client?.redirect_uris?.[0] || '').host; } catch { /* unknown */ }

  show('Connect Claude', `
    <p><strong>${esc(appName)}</strong> wants to use the Follow-up CRM as <strong>${esc(session.user.email)}</strong>.</p>
    <p class="muted">It will be able to do what you can do in the CRM:</p>
    <ul class="muted">
      <li>Look up any lead, their timeline and Calendly calls</li>
      <li>Log meeting notes, calls, messages and notes</li>
      <li>Change stages and start or stop follow-up emails</li>
      <li>Edit the follow-up email sequences</li>
      <li>Send emails from Justin's Outlook, after you approve each one in Claude</li>
    </ul>
    ${backTo ? `<p class="muted small">After you choose, you go back to <strong>${esc(backTo)}</strong>. If you don't recognise that site, click Deny.</p>` : ''}
    <div class="modal-actions">
      <button class="btn btn-secondary" id="deny">Deny</button>
      <button class="btn" id="allow">Allow</button>
    </div>
    <p class="auth-notice" id="consent-notice" role="status"></p>
    <p class="muted small">Not you? <button class="link small" id="signout">Sign in as someone else</button></p>`);

  const decide = async approve => {
    const notice = document.getElementById('consent-notice');
    card.querySelectorAll('button').forEach(b => { b.disabled = true; });
    const res = approve
      ? await db.auth.oauth.approveAuthorization(authId)
      : await db.auth.oauth.denyAuthorization(authId);
    if (res.error || !res.data?.redirect_url) {
      card.querySelectorAll('button').forEach(b => { b.disabled = false; });
      notice.textContent = 'That did not work. Go back to Claude and click Connect again.';
      return;
    }
    location.assign(res.data.redirect_url);
  };
  document.getElementById('allow').addEventListener('click', () => decide(true));
  document.getElementById('deny').addEventListener('click', () => decide(false));
  document.getElementById('signout').addEventListener('click', async () => { await db.auth.signOut(); start(); });
}

start().catch(() => message('Something went wrong', 'Refresh this page, or go back to Claude and click Connect again.'));
