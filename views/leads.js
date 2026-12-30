// Leads: the CRM table. Search, filter, sort and paging all happen in the database.
import { fetchLeads, fetchAllLeads, fetchFilterOptions } from '../api.js';
import { NONE, blankFilter, isEmpty, fromQuery, describe, without } from '../filters.js';
import {
  esc, pill, fmtDate, fmtLong, rel, displayName, avatar, nextEmail, dash,
  emptyState, toast, debounce, icons, money, STATUS, seqCell, seqOf, seqSent, needsReplyTag, rescheduledTag, stageLabel
} from '../ui.js';
import { openDrawer } from '../drawer.js';
import { downloadCsv } from '../csv.js';
import { changeStage, LEAD_STAGES, SEQ_ACTIONS, runSeqAction, deleteLeads } from '../actions.js';

const COLS = [
  { key: 'lead', label: 'Lead', sort: 'name' },
  { key: 'status', label: 'Stage', sort: 'status' },
  { key: 'progress', label: 'Sequence', sort: 'seq_state' },
  { key: 'next', label: 'Next email', sort: 'next_send_at' },
  { key: 'booked', label: 'Booked on', sort: 'booked_at' },
  { key: 'meeting', label: 'Call time', sort: 'meeting_start_time' },
  { key: 'campaign', label: 'Source', sort: 'source', cls: 'hide-sm' },
  { key: 'paid', label: 'Paid', sort: 'paid_cents', cls: 'hide-sm num' },
  { key: 'updated', label: 'Last change', sort: 'updated_at', cls: 'hide-sm' }
];

// Kept between visits to this tab so filters don't reset when you switch views.
// f = the active filter (shape in filters.js). Kept between visits, replaced when a link (e.g. from the Dashboard) brings one.
const st = { search: '', f: blankFilter(), sort: 'updated_at', dir: 'desc', page: 0, pageSize: 25, rows: [], total: 0, selected: new Set(), loading: false, panelOpen: false };
let options = null; // sources and campaign > ad set > ad choices for the panel
let root = null;
let stats = null;
let token = 0;

const $ = sel => root.querySelector(sel);

export function mount(el, ctx) {
  root = el;
  stats = ctx.stats;
  // Links like #/leads?stage=no_show&campaign=... (from the Dashboard) open with exactly that filter on.
  const qp = new URLSearchParams(location.hash.split('?')[1] || '');
  qp.delete('lead'); // #/leads?lead=<id> opens one lead, it is not a filter
  const query = qp.toString();
  if (query) {
    st.f = fromQuery(query);
    st.search = '';
    st.page = 0;
    history.replaceState(null, '', '#/leads');
  }
  st.panelOpen = false;
  el.innerHTML = `
    <div class="toolbar">
      <label class="search">${icons.search}<input type="search" id="q" placeholder="Search by name or email" value="${esc(st.search)}" autocomplete="off"></label>
      <div class="toolbar-right">
        <button class="btn btn-secondary btn-sm" id="open-filters" aria-haspopup="dialog" aria-controls="filter-panel">${icons.filter}<span>Filters</span><span class="filter-count" id="filter-count" hidden></span></button>
        <button class="btn btn-secondary btn-sm" id="export">${icons.download}<span>Export CSV</span></button>
      </div>
    </div>
    <div class="active-filters" id="active-filters" hidden></div>
    <div class="fp-overlay" id="fp-overlay" hidden></div>
    <aside class="filter-panel" id="filter-panel" role="dialog" aria-modal="true" aria-label="Filter leads" hidden></aside>
    <div class="bulkbar" id="bulk" hidden></div>
    <div class="table-wrap">
      <table class="grid">
        <thead><tr id="thead"></tr></thead>
        <tbody id="tbody"></tbody>
      </table>
    </div>
    <div class="pager" id="pager"></div>`;

  const onSearch = debounce(() => { st.page = 0; load(); }, 300);
  $('#q').addEventListener('input', e => { st.search = e.target.value; onSearch(); });
  $('#export').addEventListener('click', exportCsv);

  $('#open-filters').addEventListener('click', openPanel);
  $('#fp-overlay').addEventListener('click', closePanel);
  $('#active-filters').addEventListener('click', e => {
    const x = e.target.closest('[data-remove]');
    if (x) setFilter(without(st.f, x.dataset.remove));
    if (e.target.closest('[data-clear-filters]')) setFilter(blankFilter());
  });
  $('#filter-panel').addEventListener('change', onPanelChange);
  $('#filter-panel').addEventListener('click', e => {
    if (e.target.closest('[data-close-panel]')) closePanel();
    if (e.target.closest('[data-clear-filters]')) setFilter(blankFilter());
  });
  $('#filter-panel').addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); closePanel(); } });

  $('#thead').addEventListener('click', e => {
    const b = e.target.closest('[data-sort]');
    if (b) {
      const key = b.dataset.sort;
      st.dir = st.sort === key && st.dir === 'desc' ? 'asc' : (st.sort === key ? 'desc' : (key === 'name' || key === 'status' ? 'asc' : 'desc'));
      st.sort = key;
      st.page = 0;
      renderHead();
      load();
    }
  });
  $('#thead').addEventListener('change', e => {
    if (e.target.id !== 'check-all') return;
    st.rows.forEach(r => e.target.checked ? st.selected.add(r.id) : st.selected.delete(r.id));
    renderRows();
  });

  $('#tbody').addEventListener('click', e => {
    if (e.target.closest('.c-check')) return;
    const tr = e.target.closest('tr[data-id]');
    if (tr) openDrawer(tr.dataset.id);
  });
  $('#tbody').addEventListener('keydown', e => {
    const tr = e.target.closest('tr[data-id]');
    if (tr && e.key === 'Enter' && e.target === tr) openDrawer(tr.dataset.id);
  });
  $('#tbody').addEventListener('change', e => {
    const box = e.target.closest('[data-check]');
    if (!box) return;
    box.checked ? st.selected.add(box.dataset.check) : st.selected.delete(box.dataset.check);
    renderRows();
  });

  $('#pager').addEventListener('click', e => {
    const b = e.target.closest('[data-page]');
    if (!b || b.disabled) return;
    st.page += Number(b.dataset.page);
    load();
  });
  $('#pager').addEventListener('change', e => {
    if (e.target.id !== 'page-size') return;
    st.pageSize = Number(e.target.value);
    st.page = 0;
    load();
  });

  $('#bulk').addEventListener('change', async e => {
    const sel = e.target.closest('[data-bulk-stage]');
    if (!sel || !sel.value) return;
    const chosen = st.rows.filter(r => st.selected.has(r.id));
    const moved = await changeStage(sel.value, chosen);
    if (moved) st.selected.clear(); else sel.value = '';
  });
  $('#bulk').addEventListener('click', async e => {
    if (e.target.closest('[data-clear]')) { st.selected.clear(); renderRows(); return; }
    if (e.target.closest('[data-bulk-delete]')) {
      const doomed = st.rows.filter(r => st.selected.has(r.id));
      if (await deleteLeads(doomed)) st.selected.clear();
      return;
    }
    const b = e.target.closest('[data-bulk]');
    if (!b) return;
    const chosen = st.rows.filter(r => st.selected.has(r.id));
    const changed = await runSeqAction(b.dataset.bulk, chosen);
    if (changed) st.selected.clear();
  });

  renderActive();
  renderHead();
  load();
}

export function onStats(next) {
  stats = next;
  if (!root) return;
  if (st.panelOpen) renderPanel();
  if (!st.search.trim() && isEmpty(st.f)) { st.total = stats?.total ?? st.total; renderPager(); }
}

// ---------- filters ----------

function setFilter(f) {
  st.f = f;
  st.page = 0;
  renderActive();
  if (st.panelOpen) renderPanel();
  load();
}

// The active filters as small tags under the search box, each with an x. Nothing shows when no filter is on.
function renderActive() {
  const tags = describe(st.f);
  const bar = $('#active-filters');
  const n = $('#filter-count');
  n.hidden = !tags.length;
  n.textContent = tags.length;
  $('#open-filters').classList.toggle('on', tags.length > 0);
  bar.hidden = !tags.length;
  bar.innerHTML = tags.map(t => `<span class="filter-tag">${esc(t.label)}<button data-remove="${t.key}" aria-label="Remove filter: ${esc(t.label)}">×</button></span>`).join('') +
    (tags.length > 1 ? '<button class="link small" data-clear-filters>Clear all</button>' : '');
}

async function openPanel() {
  st.panelOpen = true;
  $('#fp-overlay').hidden = false;
  $('#filter-panel').hidden = false;
  requestAnimationFrame(() => $('#filter-panel')?.classList.add('open'));
  renderPanel();
  $('#filter-panel').querySelector('input, select, button')?.focus();
  try {
    options = await fetchFilterOptions();
    if (st.panelOpen && root?.isConnected) renderPanel();
  } catch (e) {
    toast('Could not load filter choices: ' + e.message);
  }
}

function closePanel() {
  st.panelOpen = false;
  const panel = $('#filter-panel');
  if (!panel) return;
  panel.classList.remove('open');
  $('#fp-overlay').hidden = true;
  setTimeout(() => { if (!st.panelOpen && panel.isConnected) panel.hidden = true; }, 180);
  $('#open-filters')?.focus();
}

// Local calendar day <-> the timestamps stored in the filter.
const toDay = iso => {
  if (!iso) return '';
  const d = new Date(iso);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const fromDay = (v, end) => {
  if (!v) return null;
  const [y, m, d] = v.split('-').map(Number);
  return (end ? new Date(y, m - 1, d, 23, 59, 59, 999) : new Date(y, m - 1, d)).toISOString();
};

function renderPanel() {
  const f = st.f;
  const by = stats?.by_status || {};
  const ads = options?.ads || [];
  const group = (rows, key) => {
    const m = new Map();
    for (const r of rows) m.set(r[key] ?? NONE, (m.get(r[key] ?? NONE) || 0) + r.n);
    return [...m.entries()].sort((a, b) => (a[0] === NONE) - (b[0] === NONE) || b[1] - a[1]);
  };
  const inCamp = f.campaign ? ads.filter(r => (r.campaign ?? NONE) === f.campaign) : [];
  const inSet = f.adset ? inCamp.filter(r => (r.adset ?? NONE) === f.adset) : [];
  const box = (name, value, label, checked, n) => `
    <label class="fp-check"><input type="checkbox" data-f="${name}" value="${esc(value)}" ${checked ? 'checked' : ''}>
      <span>${esc(label)}</span>${n != null ? `<span class="fp-n">${Number(n).toLocaleString()}</span>` : ''}</label>`;
  const select = (name, value, groups, anyLabel, noneLabel, disabled = false) => `
    <select data-f="${name}" ${disabled ? 'disabled' : ''}>
      <option value="">${esc(anyLabel)}</option>
      ${groups.map(([v, n]) => `<option value="${esc(v)}" ${v === value ? 'selected' : ''}>${esc(v === NONE ? noneLabel : v)} (${n})</option>`).join('')}
    </select>`;

  $('#filter-panel').innerHTML = `
    <header class="fp-head">
      <h2>Filters</h2>
      <button class="icon-btn" data-close-panel aria-label="Close filters">${icons.close}</button>
    </header>
    <div class="fp-body">
      <section class="fp-sec"><h3>Show only</h3>
        ${box('needsReply', '1', 'Needs your reply', f.needsReply, stats?.needs_reply)}
        ${box('running', '1', 'Emails running', f.seqStates.includes('running'), stats?.running)}
      </section>
      <section class="fp-sec"><h3>Stage</h3>
        ${LEAD_STAGES.map(k => box('statuses', k, stageLabel(k), f.statuses.includes(k), by[k] || 0)).join('')}
      </section>
      <section class="fp-sec"><h3>Source</h3>
        ${options ? (options.sources || []).map(o => box('sources', o.v, o.v, f.sources.includes(o.v), o.n)).join('') : '<span class="sk sk-line"></span>'}
      </section>
      <section class="fp-sec"><h3>Ads</h3>
        <label class="field"><span>Campaign</span>${select('campaign', f.campaign, group(ads, 'campaign'), 'Any campaign', 'No campaign (organic or untagged)', !options)}</label>
        <label class="field"><span>Ad set</span>${select('adset', f.adset, group(inCamp, 'adset'), f.campaign ? 'Any ad set' : 'Pick a campaign first', 'No ad set', !f.campaign || f.campaign === NONE)}</label>
        <label class="field"><span>Ad</span>${select('ad', f.ad, group(inSet, 'ad'), f.adset ? 'Any ad' : 'Pick an ad set first', 'No ad name', !f.adset)}</label>
        ${options && !ads.length ? '<p class="muted small">No ad tags on any lead yet.</p>' : ''}
      </section>
      <section class="fp-sec"><h3>Came in between</h3>
        <div class="fp-dates">
          <input type="date" data-f="bookedFrom" value="${toDay(f.bookedFrom)}" aria-label="Booked or filled in the form on or after">
          <span class="muted">and</span>
          <input type="date" data-f="bookedTo" value="${toDay(f.bookedTo)}" aria-label="Booked or filled in the form on or before">
        </div>
      </section>
      <section class="fp-sec"><h3>What happened</h3>
        ${box('hasBooking', '1', 'Booked a call', f.hasBooking)}
        ${box('applied', '1', 'Filled in the coaching-call form', f.applied)}
        ${box('showed', '1', 'Showed up to a call', f.showed)}
        ${box('missed', '1', 'Missed a call (no-show)', f.missed)}
        ${box('wonBack', '1', 'Won back after a no-show', f.wonBack)}
        ${box('rescheduled', '1', 'Rescheduled their call', f.rescheduled)}
      </section>
    </div>
    <footer class="fp-foot">
      <button class="btn btn-secondary btn-sm" data-clear-filters ${isEmpty(f) ? 'disabled' : ''}>Clear all</button>
      <button class="btn btn-sm" data-close-panel>Show ${st.loading ? '…' : st.total.toLocaleString()} lead${st.total === 1 ? '' : 's'}</button>
    </footer>`;
}

// Every change applies straight away; the list and count update behind the panel.
function onPanelChange(e) {
  const el = e.target.closest('[data-f]');
  if (!el) return;
  const k = el.dataset.f;
  const f = { ...st.f, statuses: [...st.f.statuses], sources: [...st.f.sources], seqStates: [...st.f.seqStates] };
  const toggle = (arr, v, on) => (on ? [...new Set([...arr, v])] : arr.filter(x => x !== v));
  if (k === 'statuses' || k === 'sources') f[k] = toggle(f[k], el.value, el.checked);
  else if (k === 'running') f.seqStates = el.checked ? ['running'] : [];
  else if (['needsReply', 'showed', 'missed', 'wonBack', 'rescheduled', 'applied', 'hasBooking'].includes(k)) f[k] = el.checked;
  else if (k === 'campaign') { f.campaign = el.value || null; f.adset = null; f.ad = null; }
  else if (k === 'adset') { f.adset = el.value || null; f.ad = null; }
  else if (k === 'ad') f.ad = el.value || null;
  else if (k === 'bookedFrom') f.bookedFrom = fromDay(el.value, false);
  else if (k === 'bookedTo') f.bookedTo = fromDay(el.value, true);
  setFilter(f);
}

export function refresh() {
  if (root) load({ quiet: true });
}

function renderHead() {
  $('#thead').innerHTML = `<th class="c-check"><input type="checkbox" id="check-all" aria-label="Select all on this page"></th>` +
    COLS.map(c => {
      const active = st.sort === c.sort;
      const aria = active ? (st.dir === 'asc' ? 'ascending' : 'descending') : 'none';
      return `<th class="${c.cls || ''}" aria-sort="${aria}"><button class="th-sort${active ? ' active' : ''}" data-sort="${c.sort}">${esc(c.label)}<span class="arrow">${active ? (st.dir === 'asc' ? '↑' : '↓') : '↕'}</span></button></th>`;
    }).join('');
}

async function load({ quiet = false } = {}) {
  const mine = ++token;
  if (!quiet) {
    st.loading = true;
    $('#tbody').innerHTML = skeletonRows();
  }
  try {
    // With no search or filter, the stats bar already knows the total, so skip counting again.
    const known = !st.search.trim() && isEmpty(st.f) && stats ? stats.total : null;
    const res = await fetchLeads({ search: st.search, filter: st.f, sort: st.sort, dir: st.dir, page: st.page, pageSize: st.pageSize, withCount: known == null });
    const rows = res.rows;
    const total = known ?? res.total ?? 0;
    if (mine !== token || !root?.isConnected) return;
    // If the current page is now past the end (e.g. after filtering), step back.
    if (!rows.length && st.page > 0 && total > 0) { st.page = Math.max(0, Math.ceil(total / st.pageSize) - 1); return load({ quiet }); }
    st.rows = rows;
    st.total = total;
    const visible = new Set(rows.map(r => r.id));
    [...st.selected].forEach(id => { if (!visible.has(id)) st.selected.delete(id); });
  } catch (e) {
    if (mine !== token) return;
    toast('Could not load leads: ' + e.message);
    st.rows = [];
    st.total = 0;
  }
  st.loading = false;
  renderRows();
  renderPager();
  if (st.panelOpen) { const b = $('#filter-panel .fp-foot .btn:not(.btn-secondary)'); if (b) b.textContent = `Show ${st.total.toLocaleString()} lead${st.total === 1 ? '' : 's'}`; }
}

function skeletonRows() {
  return Array.from({ length: 6 }, () =>
    `<tr class="skeleton-row"><td class="c-check"></td>${COLS.map(c => `<td class="${c.cls || ''}"><span class="sk"></span></td>`).join('')}</tr>`).join('');
}

function cell(c, r) {
  switch (c.key) {
    case 'lead':
      return `<div class="lead-cell">${avatar(r)}<div class="lead-text"><div class="lead-name">${esc(displayName(r))}</div>${r.name ? `<div class="lead-email">${esc(r.email)}</div>` : ''}</div></div>`;
    case 'status': return `<div class="stage-cell">${pill(r.status)}${r.needs_reply ? needsReplyTag() : ''}${rescheduledTag(r)}</div>`;
    case 'progress': return seqCell(r);
    case 'next': {
      const n = nextEmail(r);
      if (!n) return r.seq_state === 'paused' ? '<span class="muted">Paused</span>' : dash();
      return `<div title="${esc(fmtLong(n.at))}"><div class="${n.due ? 'accent' : ''}">${esc(n.text)}</div><div class="muted small">Email ${n.step}</div></div>`;
    }
    case 'booked':
      if (!r.booked_at) return dash();
      return `<div title="When they first booked: ${esc(fmtLong(r.booked_at))}${r.reschedule_count ? `. Moved the call ${r.reschedule_count === 1 ? 'once' : `${r.reschedule_count} times`} since` : ''}"><div>${esc(fmtDate(r.booked_at, { tz: false }))}</div><div class="muted small">${esc(rel(r.booked_at))}</div></div>`;
    case 'meeting': {
      if (!r.meeting_start_time) return dash();
      const needsResult = r.status === 'booked' && new Date(r.meeting_start_time) < new Date();
      return `<div title="${esc(fmtLong(r.meeting_start_time))}"><div>${esc(fmtDate(r.meeting_start_time, { tz: false }))}</div>${needsResult ? `<div class="accent small">${r.attendance_asked_at ? 'Answer in Slack' : 'Did they show?'}</div>` : `<div class="muted small">${esc(rel(r.meeting_start_time))}</div>`}</div>`;
    }
    case 'campaign': return `<div><span class="tag">${esc(r.source || 'Organic')}</span>${r.utm_campaign ? `<div class="muted small" title="${esc([r.utm_campaign, r.utm_term, r.utm_content].filter(Boolean).join(' / '))}">${esc(r.utm_campaign)}</div>` : ''}</div>`;
    case 'paid': return r.paid_cents ? `<span class="strong">${esc(money(r.paid_cents, 'usd', { whole: true }))}</span>` : '<span class="dim">-</span>';
    case 'updated': return `<span class="muted" title="${esc(fmtLong(r.updated_at))}">${esc(rel(r.updated_at))}</span>`;
    default: return '';
  }
}

function renderRows() {
  const body = $('#tbody');
  if (!st.rows.length) {
    const filtered = st.search || !isEmpty(st.f);
    body.innerHTML = `<tr><td colspan="${COLS.length + 1}">${filtered
      ? emptyState('No leads match', 'Try a different search or filter.')
      : emptyState('No leads yet', 'New consultation bookings from Calendly show up here automatically.')}</td></tr>`;
  } else {
    body.innerHTML = st.rows.map(r => `
      <tr data-id="${esc(r.id)}" tabindex="0" class="${st.selected.has(r.id) ? 'selected' : ''}">
        <td class="c-check"><input type="checkbox" data-check="${esc(r.id)}" ${st.selected.has(r.id) ? 'checked' : ''} aria-label="Select ${esc(displayName(r))}"></td>
        ${COLS.map(c => `<td class="${c.cls || ''}">${cell(c, r)}</td>`).join('')}
      </tr>`).join('');
  }
  const all = $('#check-all');
  if (all) {
    const onPage = st.rows.filter(r => st.selected.has(r.id)).length;
    all.checked = st.rows.length > 0 && onPage === st.rows.length;
    all.indeterminate = onPage > 0 && onPage < st.rows.length;
  }
  renderBulk();
}

function renderBulk() {
  const bar = $('#bulk');
  const chosen = st.rows.filter(r => st.selected.has(r.id));
  if (!chosen.length) { bar.hidden = true; return; }
  const possible = Object.entries(SEQ_ACTIONS).filter(([, a]) => chosen.some(r => a.when(r)));
  bar.hidden = false;
  bar.innerHTML = `
    <span class="bulk-count">${chosen.length} selected</span>
    <div class="bulk-actions">${possible.length
      ? possible.map(([k, a]) => `<button class="btn btn-sm ${a.primary ? '' : 'btn-secondary'}" data-bulk="${k}">${esc(a.label)}</button>`).join('')
      : ''}
      <select class="bulk-stage" data-bulk-stage aria-label="Move selected leads to a stage">
        <option value="">Move to stage...</option>
        ${LEAD_STAGES.map(s => `<option value="${s}">${esc(stageLabel(s))}</option>`).join('')}
      </select>
      <button class="btn btn-sm btn-danger-outline" data-bulk-delete>Delete</button></div>
    <button class="link" data-clear>Clear</button>`;
}

function renderPager() {
  const { page, pageSize, total } = st;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total ? page * pageSize + 1 : 0;
  const to = Math.min(total, (page + 1) * pageSize);
  $('#pager').innerHTML = `
    <span class="muted">${total ? `${from}-${to} of ${total.toLocaleString()}` : '0 leads'}</span>
    <div class="pager-right">
      <label class="muted small">Rows
        <select id="page-size">${[25, 50, 100].map(n => `<option value="${n}" ${n === pageSize ? 'selected' : ''}>${n}</option>`).join('')}</select>
      </label>
      <span class="muted small">Page ${page + 1} of ${pages}</span>
      <button class="icon-btn" data-page="-1" ${page === 0 ? 'disabled' : ''} aria-label="Previous page">‹</button>
      <button class="icon-btn" data-page="1" ${page + 1 >= pages ? 'disabled' : ''} aria-label="Next page">›</button>
    </div>`;
}

// CSV export of everything matching the current search and filter (not just this page).
// To add a column to the export, add one line here.
const EXPORT_COLUMNS = [
  ['name', r => r.name], ['email', r => r.email], ['stage', r => stageLabel(r.status)],
  ['sequence', r => seqOf(r)?.name || ''], ['sequence_status', r => r.seq_state], ['emails_sent', r => seqSent(r)],
  ['needs_reply', r => (r.needs_reply ? 'yes' : '')], ['next_email_at', r => r.next_send_at], ['booked_on', r => r.booked_at],
  ['times_rescheduled', r => r.reschedule_count || ''], ['last_rescheduled_at', r => r.last_rescheduled_at],
  ['call_time', r => r.meeting_start_time], ['no_show_at', r => r.no_show_at], ['source', r => r.source],
  ['campaign', r => r.utm_campaign], ['ad_set', r => r.utm_term], ['ad', r => r.utm_content], ['utm_source', r => r.utm_source],
  ['paid_usd', r => (r.paid_cents ? (r.paid_cents / 100).toFixed(2) : '')], ['stop_reason', r => r.stop_reason], ['first_seen', r => r.created_at], ['last_change', r => r.updated_at]
];

async function exportCsv() {
  const btn = $('#export');
  btn.disabled = true;
  try {
    const rows = await fetchAllLeads({ search: st.search, filter: st.f, sort: st.sort, dir: st.dir });
    downloadCsv('leads', EXPORT_COLUMNS, rows);
    toast(`Exported ${rows.length} leads`);
  } catch (e) {
    toast('Export failed: ' + e.message);
  }
  btn.disabled = false;
}
