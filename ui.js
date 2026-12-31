// Shared display helpers. Every piece of data shown on screen goes through esc() first,
// so a name like <script> in a booking can never run as code.
import { TOTAL_STEPS } from './config.js';
import { seqStore } from './api.js';
export { TOTAL_STEPS };

// Stage = where the lead is. The list lives in stages.js (loaded from the database).
import { STATUS, stageLabel } from './stages.js';
export { STATUS, stageLabel };

export const SEQ_STATE = {
  none:     { label: 'No emails',          tone: 'muted' },
  running:  { label: 'Emails running',     tone: 'accent' },
  paused:   { label: 'Paused',             tone: 'white' },
  replied:  { label: 'Replied, stopped',   tone: 'accent' },
  stopped:  { label: 'Stopped',            tone: 'muted' },
  finished: { label: 'Finished',           tone: 'muted' }
};

export function seqOf(lead) {
  return lead?.seq_id ? seqStore.byId.get(lead.seq_id) || null : null;
}

// Reminders skipped because their time had passed (lead.seq_skipped) don't count as sent or as part of the total.
export function seqTotal(lead) {
  const total = seqOf(lead)?.total || TOTAL_STEPS;
  return Math.max(total - (lead?.seq_skipped || 0), 0);
}

const ACTIVITY_LABEL = {
  applied: 'Filled in the coaching-call form',
  email_sent_crm: 'Emailed from the CRM',
  email_sent_outlook: 'Emailed from Outlook',
  booked: 'Booked a consultation',
  attended: 'Attended the call',
  canceled: 'Canceled the booking',
  note: 'Note',
  rebooked: 'Rebooked',
  rescheduled: 'Rescheduled the call',
  reply_received: 'Replied, emails stopped',
  email_received: 'Sent an email',
  auto_reply_ignored: 'Auto-reply received (ignored)',
  bounced: 'Email bounced',
  manual_start: 'Emails started by hand',
  manual_mark_no_show: 'Marked no-show by hand',
  manual_pause: 'Emails paused',
  manual_resume: 'Emails resumed',
  manual_stop: 'Emails stopped by hand',
  seq_paused: 'Emails paused',
  seq_resumed: 'Emails resumed',
  seq_stopped: 'Emails stopped for good',
  marked_handled: 'Marked as handled',
  payment_received: 'Paid',
  payment_refunded: 'Refunded'
};

// Timeline wording for things logged by hand.
const OUTCOME = {
  met: 'met', no_show: "they didn't show", rescheduled: 'rescheduled', canceled: 'canceled',
  talked: 'talked', no_answer: 'no answer', voicemail: 'left a voicemail', wrong_number: 'wrong number'
};

export function loggedText(a) {
  const m = a.meta || {};
  const out = OUTCOME[m.outcome] || m.outcome;
  let t = null;
  if (a.type === 'meeting_logged') t = `Meeting${m.channel ? ` (${m.channel})` : ''}${out ? `: ${out}` : ''}`;
  if (a.type === 'call_logged') t = `${m.direction === 'in' ? 'They called' : 'Called them'}${out ? `: ${out}` : ''}`;
  if (a.type === 'email_logged') t = m.direction === 'out' ? 'Emailed them' : 'They emailed';
  if (a.type === 'message_logged') {
    const ch = m.channel && m.channel !== 'Other' ? `${m.channel} message` : 'Message';
    t = m.direction === 'out' ? `${ch} sent to them` : `${ch} from them`;
  }
  if (!t) return null;
  if (m.stopped) t += `. Stopped "${m.stopped}"`;
  return t + ' (logged by hand)';
}

export const LOGGED_TYPES = ['meeting_logged', 'call_logged', 'email_logged', 'message_logged'];

const SOURCE_LABEL = { slack: 'in Slack', calendly: 'from Calendly', auto: 'automatically', stripe: 'after a Stripe payment' };

// Money from Stripe is stored in cents. $200.00, or $199.50; whole dollars drop the cents when asked.
export function money(cents, currency = 'usd', { whole = false } = {}) {
  const n = (Number(cents) || 0) / 100;
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: String(currency || 'usd').toUpperCase(),
      minimumFractionDigits: whole && Number.isInteger(n) ? 0 : 2, maximumFractionDigits: whole && Number.isInteger(n) ? 0 : 2 }).format(n);
  } catch {
    return `$${n.toFixed(2)}`;
  }
}

export function activityText(a) {
  const logged = loggedText(a);
  if (logged) return logged;
  if (a.type === 'email_sent') {
    const of = a.meta?.of || TOTAL_STEPS;
    return `Sent email ${a.meta?.step ?? ''} of ${of}${a.meta?.seq_name ? ` (${a.meta.seq_name})` : ''}`;
  }
  if (a.type === 'stage_changed') {
    const to = stageLabel(a.meta?.to) || '?';
    const from = stageLabel(a.meta?.from);
    let t = `Moved to ${to}${from ? ` from ${from}` : ''}${SOURCE_LABEL[a.meta?.source] ? ' ' + SOURCE_LABEL[a.meta.source] : ''}`;
    if (a.meta?.stopped) t += `. Stopped "${a.meta.stopped}"`;
    if (a.meta?.started) t += a.meta?.resumed_at ? `. Continued "${a.meta.started}" from email ${a.meta.resumed_at}` : `. Started "${a.meta.started}"`;
    if (a.meta?.held) t += `. "${a.meta.held}" not sent again`;
    if (a.meta?.cleared_call) t += '. Old call time cleared';
    return t;
  }
  if (a.type === 'seq_started') {
    const name = a.meta?.seq_name || 'sequence';
    const skip = a.meta?.skipped ? ` (${a.meta.skipped} skipped, their time had passed)` : '';
    return (a.meta?.restarted ? `Restarted "${name}" for the new call time` : `Started "${name}"`) + skip;
  }
  if (a.type === 'reply_received' && a.meta?.reminders_continue) return 'Replied (call reminders keep going)';
  if (a.type === 'seq_continued') return `Continued "${a.meta?.seq_name || 'sequence'}" from email ${a.meta?.next_step ?? ''}`;
  if (a.type === 'no_show') {
    if (a.meta?.repeat) return 'No-show again after rebooking (on hold)';
    return a.meta?.auto_enrolled ? 'Marked no-show in Calendly, emails started' : 'Marked no-show';
  }
  if (a.meta?.by_hand && ['rescheduled', 'rebooked', 'booked'].includes(a.type)) {
    const m = a.meta;
    // Who did it and the reason are shown by the timeline itself.
    const via = m.source === 'claude' ? ' (through Claude)' : '';
    let t = a.type === 'rescheduled' ? `Call moved by hand${via}` : a.type === 'rebooked' ? `Rebooked by hand${via}` : `Call set by hand${via}`;
    if (m.call_was && a.type === 'rescheduled') t += ` from ${fmtDate(m.call_was)}`;
    if (m.start_time) t += ` ${a.type === 'rescheduled' ? 'to' : 'for'} ${fmtDate(m.start_time)}`;
    if (m.old_booking_still_in_calendly) t += `. The old Calendly booking (${fmtDate(m.old_booking_still_in_calendly)}) is still in Calendly`;
    return t;
  }
  if (a.type === 'rescheduled') {
    const m = a.meta || {};
    let t = 'Rescheduled the call';
    if (m.call_was) t += ` from ${fmtDate(m.call_was)}`;
    if (m.start_time) t += ` to ${fmtDate(m.start_time)}`;
    const ahead = m.call_was && a.occurred_at ? new Date(m.call_was) - new Date(a.occurred_at) : 0;
    if (ahead > 0) t += ` (${span(ahead)} before the call)`;
    if (m.reason?.trim()) t += `. Reason: "${m.reason.trim()}"`;
    return t;
  }
  if (a.type === 'email_sent_crm') {
    const m = a.meta || {};
    let t = m.mode === 'reply' ? 'Replied from the CRM' : 'Emailed from the CRM';
    if (m.mode === 'reply' && m.to) t += ` to ${m.to}`;
    if (m.stopped) t += `. Stopped "${m.stopped}"`;
    return t;
  }
  if (a.type === 'email_sent_outlook') {
    const m = a.meta || {};
    let t = 'Emailed from Outlook';
    if (m.match === 'company' && m.to) t += ` to ${m.to}`;
    if (m.stopped) t += `. Stopped "${m.stopped}"`;
    return t;
  }
  if (a.type === 'payment_received') {
    const m = a.meta || {};
    let t = `Paid ${money(m.amount_cents, m.currency)}${m.product ? ` for ${m.product}` : ''} on Stripe`;
    if (m.linked_later) t += ' (before they were in the CRM)';
    if (m.refunded_cents) t += `. ${money(m.refunded_cents, m.currency)} of it refunded later`;
    return t;
  }
  if (a.type === 'payment_refunded') {
    const m = a.meta || {};
    return m.full ? `Refunded ${money(m.amount_cents, m.currency)} (full refund)` : `Refunded ${money(m.amount_cents, m.currency)} of a ${money(m.paid_cents, m.currency)} payment`;
  }
  if (a.type === 'applied') return a.meta?.was_already ? 'Filled in the coaching-call form again (stage not changed)' : 'Filled in the coaching-call form';
  if (a.type === 'booked' && a.meta?.start_time && !a.meta?.from) return `Booked a consultation for ${fmtDate(a.meta.start_time)}`;
  if (a.type === 'manual_stage') return `Stage changed: ${a.meta?.from || '?'} to ${a.meta?.to || '?'}`;
  if (a.type === 'canceled' && a.meta?.rescheduled) return 'Old call time freed up by the reschedule';
  if (a.type === 'canceled' && a.meta?.by_host) return "Call canceled from Justin's side. Still in Upcoming, no call booked";
  if (a.type === 'canceled' && a.meta?.before_call !== undefined) {
    return a.meta.before_call ? 'Canceled the booking before the call' : 'Canceled the booking';
  }
  const base = ACTIVITY_LABEL[a.type] || a.type.replace(/_/g, ' ');
  return a.meta?.from ? `${base} (from ${a.meta.from}, same company)` : base;
}

export function isKeyActivity(type) {
  return ['applied', 'payment_received', 'payment_refunded', 'email_sent_crm', 'email_sent_outlook', 'reply_received', 'email_received', 'rebooked', 'rescheduled', 'no_show', 'email_sent', 'note', 'stage_changed', ...LOGGED_TYPES].includes(type);
}

// Is email sending working? Supabase checks every 5 minutes (scheduler_last_run_at) and only wakes
// n8n "CRM 3" when an email is due, so CRM 3 itself can go days without running and that is normal.
// It counts as broken when the 5-minute check stops, when emails have been due for 20+ minutes without
// CRM 3 picking them up (sender_stuck), or when the n8n run safety cap is reached (wake_limit_hit).
export function senderIsRunning(settings) {
  const tick = settings?.scheduler_last_run_at;
  if (!tick || Date.now() - new Date(tick).getTime() > 15 * 60000) return false;
  return !settings.sender_stuck && !settings.wake_limit_hit;
}

export function senderOffText(settings) {
  const tick = settings?.scheduler_last_run_at;
  if (!tick) return 'The email scheduler has never run, so nothing below goes out yet.';
  if (Date.now() - new Date(tick).getTime() > 15 * 60000)
    return `The 5-minute email check in Supabase last ran ${rel(tick)}, so it looks stopped. Nothing below goes out until it runs again.`;
  if (settings.wake_limit_hit)
    return 'The n8n run safety limit was reached (60 a day or 700 in 30 days), so emails are on hold until the count drops. Check n8n for a workflow that keeps failing.';
  return `Emails are due but the email sender (n8n "CRM 3") has not picked them up for 20+ minutes${settings.sender_last_run_at ? ` (last ran ${rel(settings.sender_last_run_at)})` : ''}. Check that CRM 3 is published in n8n.`;
}

export function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function displayName(lead) {
  return lead?.name || lead?.email || 'Unknown';
}

export function initials(lead) {
  const src = (lead?.name || lead?.email || '?').trim();
  const parts = lead?.name ? src.split(/\s+/) : [src];
  return ((parts[0]?.[0] || '?') + (parts[1]?.[0] || '')).toUpperCase();
}

export function avatar(lead, size = '') {
  return `<span class="avatar ${size}" aria-hidden="true">${esc(initials(lead))}</span>`;
}

export function fmtDate(ts, { tz = true } = {}) {
  if (!ts) return '';
  return new Date(ts).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', ...(tz ? { timeZoneName: 'short' } : {})
  });
}

export function fmtLong(ts) {
  if (!ts) return '';
  return new Date(ts).toLocaleString(undefined, {
    weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short'
  });
}

export function rel(ts) {
  if (!ts) return '';
  const ms = new Date(ts) - Date.now();
  const mins = Math.round(Math.abs(ms) / 60000);
  if (mins < 1) return 'just now';
  const text = mins < 60 ? `${mins}m` : mins < 1440 ? `${Math.round(mins / 60)}h` : `${Math.round(mins / 1440)}d`;
  return ms >= 0 ? `in ${text}` : `${text} ago`;
}

// How many emails of the lead's sequence they've had. Counts by position, so a deleted
// or switched-off email in the middle doesn't throw the count off.
export function seqSent(lead) {
  const steps = seqOf(lead)?.sequence_steps;
  const at = lead.sequence_step || 0;
  const skipped = lead.seq_skipped || 0;
  if (!steps) return Math.max(at - skipped, 0);
  return Math.max(steps.filter(s => s.active && s.step <= at).length - skipped, 0);
}

// True if the sequence still has an email (turned on) after the last one they got.
export function seqHasMore(lead) {
  const steps = seqOf(lead)?.sequence_steps;
  const at = lead.sequence_step || 0;
  return !!steps?.some(s => s.active && s.step > at);
}


// ---------- sending window (same rule as the email sender: 8:00 to 19:59 in the lead's timezone) ----------
const DEFAULT_TZ = 'America/Chicago';
export function validTz(tz) {
  if (!tz) return DEFAULT_TZ;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return DEFAULT_TZ; }
}
function localTime(date, tz) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(date);
  const get = t => Number(parts.find(p => p.type === t)?.value || 0);
  return { h: get('hour') % 24, m: get('minute') };
}
// Moves a time into the sending window. Outside it, the email waits for 8am their time.
export function intoWindow(date, tz) {
  const { h, m } = localTime(date, tz);
  if (h >= 8 && h <= 19) return { at: date, moved: false };
  const hoursToEight = h < 8 ? 8 - h : 24 - h + 8;
  return { at: new Date(date.getTime() + hoursToEight * 3600000 - m * 60000), moved: true };
}

// When their next email actually goes out (needs the lead's timezone; list views without it assume Chicago).
export function nextEmail(lead) {
  if (lead.seq_state !== 'running' || !lead.next_send_at) return null;
  const now = new Date();
  const planned = new Date(lead.next_send_at);
  const win = intoWindow(planned <= now ? now : planned, validTz(lead.timezone));
  const due = !win.moved && planned <= now;
  return { due, at: win.at, text: due ? 'Due now' : rel(win.at), step: seqSent(lead) + 1 };
}

// "No-show rebook · Emails running" with progress dots. Empty when no sequence ever ran.
export function seqCell(lead, { compact = false } = {}) {
  if (!lead.seq_id || lead.seq_state === 'none') return compact ? '' : dash();
  const seq = seqOf(lead);
  const st = SEQ_STATE[lead.seq_state] || SEQ_STATE.none;
  const total = seqTotal(lead);
  return `<div class="seq-cell">
    <div class="seq-line"><span class="seq-dot tone-${st.tone}"></span><span class="${st.tone === 'accent' ? 'accent' : ''}">${esc(st.label)}</span></div>
    <div class="muted small">${esc(seq?.name || 'Deleted sequence')} · ${dots(seqSent(lead), total)} ${seqSent(lead)}/${total}</div>
  </div>`;
}

// "50 min", "3 hours", "2 days": how far ahead of the call something happened.
function span(ms) {
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `${Math.max(1, mins)} min`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.round(hours / 24);
  return `${days} days`;
}

// Shown next to the stage when their call was moved (Calendly reschedule link, or changed by hand in the CRM).
export function rescheduledTag(lead) {
  const n = lead?.reschedule_count || 0;
  if (!n) return '';
  const when = lead.last_rescheduled_at ? `, last on ${fmtDate(lead.last_rescheduled_at)}` : '';
  return `<span class="resched-tag" title="Call moved to a new time ${n === 1 ? 'once' : `${n} times`}${esc(when)} (Calendly reschedule link, or changed by hand). Booked on still shows when they first booked.">Rescheduled${n > 1 ? ` ${n}x` : ''}</span>`;
}

// ---------- typing a time in a chosen time zone ----------
// How far a time zone is ahead of UTC at a given moment, in ms.
function tzOffset(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
}
// "2026-12-29T10:00" read as a wall-clock time in tz -> Date. Null if the text is not a date and time.
export function zonedToDate(local, tz) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(local || '');
  if (!m) return null;
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  let ms = wall - tzOffset(wall, tz);
  ms = wall - tzOffset(ms, tz); // second pass gets the daylight-saving edge right
  return new Date(ms);
}
// A time as "yyyy-MM-ddTHH:mm" on the clock of tz, for <input type="datetime-local">.
export function dateToZoned(ts, tz) {
  if (!ts) return '';
  const ms = new Date(ts).getTime();
  return new Date(ms + tzOffset(ms, tz)).toISOString().slice(0, 16);
}
// The same moment, written out in another time zone.
export function fmtIn(ts, tz) {
  return new Date(ts).toLocaleString(undefined, { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
}

export function needsReplyTag() {
  return '<span class="needs-tag" title="They emailed. Reply in Outlook, then use the buttons to decide what happens next.">Needs your reply</span>';
}

export function pill(status) {
  const s = STATUS[status] || { label: status, tone: 'muted' };
  return `<span class="pill tone-${s.tone}">${esc(s.label)}</span>`;
}

export function dots(step, total = TOTAL_STEPS) {
  const t = Math.max(1, Math.min(total || TOTAL_STEPS, 12));
  const n = Math.max(0, Math.min(step || 0, t));
  return `<span class="dots" title="${n} of ${t} emails sent" aria-label="${n} of ${t} emails sent">${
    Array.from({ length: t }, (_, i) => `<span class="dot${i < n ? ' on' : ''}"></span>`).join('')
  }</span>`;
}

export function dash() {
  return '<span class="dim">-</span>';
}

export function emptyState(title, text = '') {
  return `<div class="empty"><div class="empty-title">${esc(title)}</div>${text ? `<div class="empty-text">${esc(text)}</div>` : ''}</div>`;
}

export function toast(message) {
  const host = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = message;
  host.appendChild(el);
  setTimeout(() => el.classList.add('out'), 2800);
  setTimeout(() => el.remove(), 3200);
}

export function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

export function confirmModal({ title, text, yes, danger = false }) {
  const overlay = document.getElementById('confirm-overlay');
  document.getElementById('confirm-title').textContent = title;
  document.getElementById('confirm-text').textContent = text;
  const yesBtn = document.getElementById('confirm-yes');
  yesBtn.textContent = yes;
  yesBtn.classList.toggle('btn-danger', danger);
  overlay.classList.add('open');
  yesBtn.focus();
  return new Promise(resolve => {
    const done = answer => {
      overlay.classList.remove('open');
      yesBtn.onclick = null;
      overlay.onclick = null;
      document.removeEventListener('keydown', onKey, true);
      resolve(answer);
    };
    const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); done(false); } };
    yesBtn.onclick = () => done(true);
    overlay.onclick = e => { if (e.target === overlay || e.target.closest('[data-close]')) done(false); };
    document.addEventListener('keydown', onKey, true);
  });
}

// A popup with a small form. read(root) returns the values, or { error } to keep it open.
export function formModal({ title, html, yes, read }) {
  let overlay = document.getElementById('form-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.id = 'form-overlay';
    document.body.appendChild(overlay);
  }
  overlay.innerHTML = `<form class="modal modal-form" role="dialog" aria-modal="true" aria-labelledby="form-title" novalidate>
    <button type="button" class="modal-close" data-close aria-label="Close">&times;</button>
    <h2 id="form-title">${esc(title)}</h2>
    <div class="form-fields">${html}</div>
    <p class="form-error" role="alert" hidden></p>
    <div class="modal-actions">
      <button type="button" class="btn btn-secondary" data-close>Cancel</button>
      <button type="submit" class="btn">${esc(yes)}</button>
    </div>
  </form>`;
  overlay.classList.add('open');
  const form = overlay.querySelector('form');
  form.querySelector('input, select, textarea')?.focus();
  return new Promise(resolve => {
    const done = value => {
      overlay.classList.remove('open');
      overlay.onclick = null;
      document.removeEventListener('keydown', onKey, true);
      resolve(value);
    };
    const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); done(null); } };
    overlay.onclick = e => { if (e.target === overlay || e.target.closest('[data-close]')) done(null); };
    form.onsubmit = e => {
      e.preventDefault();
      const v = read(form);
      const err = form.querySelector('.form-error');
      if (v?.error) { err.textContent = v.error; err.hidden = false; return; }
      done(v);
    };
    document.addEventListener('keydown', onKey, true);
  });
}

export const icons = {
  table: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 4.5h14M3 10h14M3 15.5h14" /></svg>',
  board: '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="3.5" width="4" height="13" rx="1"/><rect x="8.5" y="3.5" width="4" height="9" rx="1"/><rect x="14" y="3.5" width="3" height="6" rx="1"/></svg>',
  activity: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2.5 10h3.5l2-5 4 10 2-5h3.5"/></svg>',
  mail: '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="2.5" y="4.5" width="15" height="11" rx="1.5"/><path d="M3 5.5l7 5.5 7-5.5"/></svg>',
  search: '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="9" cy="9" r="5.5"/><path d="M13.2 13.2L17 17"/></svg>',
  link: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8.5 11.5a3 3 0 0 0 4.2 0l2.6-2.6a3 3 0 0 0-4.2-4.2l-1 1"/><path d="M11.5 8.5a3 3 0 0 0-4.2 0l-2.6 2.6a3 3 0 0 0 4.2 4.2l1-1"/></svg>',
  close: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15"/></svg>',
  copy: '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="7" y="7" width="9.5" height="9.5" rx="1.5"/><path d="M13 7V4.5A1.5 1.5 0 0 0 11.5 3h-7A1.5 1.5 0 0 0 3 4.5v7A1.5 1.5 0 0 0 4.5 13H7"/></svg>',
  filter: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h14M5.5 10h9M8 15h4"/></svg>',
  chart: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3.5 16.5h13M6 13.5v-4M10 13.5v-8M14 13.5v-6"/></svg>',
  gear: '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="2.5"/><path d="M10 2.5v2.2M10 15.3v2.2M2.5 10h2.2M15.3 10h2.2M4.7 4.7l1.6 1.6M13.7 13.7l1.6 1.6M4.7 15.3l1.6-1.6M13.7 6.3l1.6-1.6"/></svg>',
  up: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 15V5M5.5 9.5L10 5l4.5 4.5"/></svg>',
  down: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 5v10M5.5 10.5L10 15l4.5-4.5"/></svg>',
  chevron: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M7.5 5l5 5-5 5"/></svg>',
  calendar: '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="4.5" width="14" height="12.5" rx="1.5"/><path d="M3 8.5h14M7 2.5v4M13 2.5v4"/></svg>',
  megaphone: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M3.5 8v4h2.5l6 3.5v-11L6 8H3.5z"/><path d="M6 12l1 4h2l-1-3.6M15 7.5a3.5 3.5 0 0 1 0 5"/></svg>',
  download: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3v10M5.5 8.5L10 13l4.5-4.5M3.5 16.5h13"/></svg>'
};
