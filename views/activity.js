// Activity: everything that happened across all leads, newest first, 40 at a time.
import { fetchFeed, fetchAllActivities } from '../api.js';
import { esc, fmtDate, fmtLong, rel, displayName, activityText, isKeyActivity, avatar, emptyState, toast, icons, formModal, LOGGED_TYPES } from '../ui.js';
import { downloadCsv } from '../csv.js';
import { openDrawer } from '../drawer.js';

const FILTERS = [
  { key: 'all', label: 'Everything' },
  { key: 'replies', label: 'Replies & emails', types: ['reply_received', 'email_received', 'email_logged', 'message_logged'] },
  { key: 'emails', label: 'Emails sent', types: ['email_sent', 'email_sent_crm', 'email_sent_outlook'] },
  { key: 'rebooks', label: 'Rebooks', types: ['rebooked'] },
  { key: 'noshows', label: 'No-shows', metaTo: 'no_show' },
  { key: 'bookings', label: 'Bookings', types: ['applied', 'booked', 'rescheduled', 'canceled', 'attended'] },
  { key: 'notes', label: 'Notes', types: ['note'] },
  { key: 'logged', label: 'Logged by hand', types: LOGGED_TYPES },
  { key: 'stages', label: 'Stage changes', types: ['stage_changed', 'rebooked'] },
  { key: 'sequences', label: 'Sequence changes', types: ['seq_started', 'seq_continued', 'seq_paused', 'seq_resumed', 'seq_stopped', 'marked_handled'] },
  { key: 'ignored', label: 'Auto-replies / bounces', types: ['auto_reply_ignored', 'bounced'] }
];

const st = { filter: 'all', items: [], done: false };
let root = null;
let token = 0;
const $ = sel => root.querySelector(sel);

export function mount(el) {
  root = el;
  el.innerHTML = `
    <div class="toolbar">
      <div class="toolbar-right">
        <button class="btn btn-secondary btn-sm" id="export" title="Download every activity that matches the filter below">${icons.download}<span>Export CSV</span></button>
      </div>
    </div>
    <div class="chips" id="chips"></div>
    <div class="feed panel" id="feed"></div>
    <div class="feed-more" id="more"></div>`;
  $('#chips').addEventListener('click', e => {
    const b = e.target.closest('[data-filter]');
    if (!b) return;
    st.filter = b.dataset.filter;
    renderChips();
    load(true);
  });
  $('#feed').addEventListener('click', e => {
    const row = e.target.closest('[data-lead]');
    if (row) openDrawer(row.dataset.lead);
  });
  $('#more').addEventListener('click', e => { if (e.target.closest('button')) load(false); });
  $('#export').addEventListener('click', exportCsv);
  renderChips();
  load(true);
}

export function refresh() {
  if (root) load(true, true);
}

function renderChips() {
  $('#chips').innerHTML = FILTERS.map(f =>
    `<button class="chip${st.filter === f.key ? ' active' : ''}" data-filter="${f.key}">${esc(f.label)}</button>`).join('');
}

async function load(reset, quiet = false) {
  const mine = ++token;
  const f = FILTERS.find(x => x.key === st.filter);
  if (reset && !quiet) $('#feed').innerHTML = '<div class="feed-loading"><span class="spinner"></span></div>';
  try {
    const before = reset ? null : st.items.at(-1)?.occurred_at;
    const limit = reset && quiet ? Math.max(40, st.items.length) : 40;
    const items = await fetchFeed({ types: f.types, metaTo: f.metaTo, before, limit });
    if (mine !== token || !root?.isConnected) return;
    st.items = reset ? items : st.items.concat(items);
    st.done = items.length < limit;
  } catch (e) {
    toast('Could not load activity: ' + e.message);
  }
  render();
}

function render() {
  if (!st.items.length) {
    $('#feed').innerHTML = emptyState('Nothing here yet', 'Emails, replies and changes show up here as they happen.');
    $('#more').innerHTML = '';
    return;
  }
  let lastDay = '';
  $('#feed').innerHTML = st.items.map(a => {
    const day = new Date(a.occurred_at).toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
    const header = day !== lastDay ? `<div class="feed-day">${esc(day)}</div>` : '';
    lastDay = day;
    const lead = a.leads || {};
    return `${header}
      <button class="feed-row${isKeyActivity(a.type) ? ' key' : ''}" data-lead="${esc(a.lead_id)}">
        ${avatar(lead, 'sm')}
        <span class="feed-text"><strong>${esc(displayName(lead))}</strong> <span class="muted">·</span> ${esc(activityText(a))}${a.meta?.by ? ` <span class="muted small">by ${esc(a.meta.by)}</span>` : ''}
          ${['reply_received', 'email_received'].includes(a.type) && a.subject ? `<span class="feed-sub">${esc(a.subject)}</span>` : ''}
          ${a.type === 'note' && a.body ? `<span class="feed-sub">${esc(a.body.length > 160 ? a.body.slice(0, 160) + '...' : a.body)}</span>` : ''}</span>
        <span class="feed-when" title="${esc(fmtLong(a.occurred_at))}">${esc(fmtDate(a.occurred_at, { tz: false }).split(', ').pop())}<span class="muted small">${esc(rel(a.occurred_at))}</span></span>
      </button>`;
  }).join('');
  $('#more').innerHTML = st.done ? '' : '<button class="btn btn-secondary btn-sm">Load older</button>';
}

// CSV of every activity matching the current filter (not just what is on screen).
// To add a column to the export, add one line here.
const EXPORT_COLUMNS = [
  ['when', a => a.occurred_at], ['name', a => a.leads?.name], ['email', a => a.leads?.email],
  ['what_happened', a => activityText(a)], ['type', a => a.type], ['by', a => a.meta?.by],
  ['subject', a => a.subject], ['body', a => a.body], ['details', a => (a.meta ? JSON.stringify(a.meta) : '')]
];
const RANGES = [['30', 'Last 30 days'], ['90', 'Last 90 days'], ['365', 'Last 12 months'], ['all', 'Everything']];

async function exportCsv() {
  const btn = $('#export');
  const f = FILTERS.find(x => x.key === st.filter);
  const pick = await formModal({
    title: `Export "${f.label}"`,
    html: `<label class="field"><span>Time range</span><select id="ex-range">${RANGES.map(([v, t]) => `<option value="${v}"${v === '90' ? ' selected' : ''}>${t}</option>`).join('')}</select></label>
      <p class="muted small">"Everything" can be a large file once there are years of history.</p>`,
    yes: 'Download CSV',
    read: form => ({ range: form.querySelector('#ex-range').value })
  });
  if (!pick) return;
  const since = pick.range === 'all' ? null : new Date(Date.now() - Number(pick.range) * 86400000).toISOString();
  btn.disabled = true;
  try {
    const rows = await fetchAllActivities({ types: f.types, metaTo: f.metaTo, since });
    downloadCsv(`activity-${f.key}`, EXPORT_COLUMNS, rows);
    toast(`Exported ${rows.length} activities`);
  } catch (e) {
    toast('Export failed: ' + e.message);
  }
  btn.disabled = false;
}
