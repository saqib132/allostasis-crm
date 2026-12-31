// Dashboard: totals, where leads come from, where they are now, and Meta ads by campaign > ad set > ad.
// Every number is counted in the database (crm_dashboard), so this page stays fast with 100,000+ leads.
// Leads are dated by when they booked. Ad set and ad come from the UTM tags on the Meta ads:
// utm_campaign = campaign, utm_term = ad set, utm_content = ad, utm_source = placement (fb / ig).
import { fetchDashboard } from '../api.js';
import { esc, toast, icons, emptyState, money, STATUS, stageLabel } from '../ui.js';
import { LEAD_STAGES } from '../stages.js';
import { downloadCsv } from '../csv.js';
import { leadsLink, blankFilter, NONE } from '../filters.js';

const RANGES = [
  { key: '7d', label: 'Last 7 days', days: 7 },
  { key: '30d', label: 'Last 30 days', days: 30 },
  { key: '90d', label: 'Last 90 days', days: 90 },
  { key: 'month', label: 'This month' },
  { key: 'all', label: 'All time' }
];
const STORE_KEY = 'crm.dashboard.range';

const st = { range: localStorage.getItem(STORE_KEY) || '30d', data: null, open: new Set(), touched: false };
let root = null;
let token = 0;
const $ = sel => root.querySelector(sel);

// ---------- small helpers (only used on this page) ----------

const num = n => (Number(n) || 0).toLocaleString();
const pct = (part, whole) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : '–');
// Show rate = showed up ÷ calls with a known outcome (showed up, or missed and never showed up later).
const showRate = r => pct(r.showed, (r.showed || 0) + (r.no_shows_open || 0));

function rangeFrom(key) {
  const r = RANGES.find(x => x.key === key) || RANGES[1];
  if (r.days) return new Date(Date.now() - r.days * 86400000).toISOString();
  if (r.key === 'month') { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1).toISOString(); }
  return null;
}

function localDate(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function bucketLabel(ymd, bucket, long = false) {
  const d = localDate(ymd);
  if (bucket === 'month') return d.toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
  const s = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(long ? { year: 'numeric' } : {}) });
  return bucket === 'week' && long ? `Week of ${s}` : s;
}

// Round the top of the axis up to 1, 2 or 5 × 10ⁿ so the gridlines land on clean numbers.
function niceTicks(max) {
  if (max <= 0) return [0, 1];
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = Math.max(1, [1, 2, 5, 10].map(m => m * mag).find(s => s >= raw));
  const top = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = 0; v <= top; v += step) ticks.push(v);
  return ticks;
}

function delta(now, before) {
  if (before == null) return '';
  const diff = now - before;
  if (!before) return diff ? `+${num(diff)} vs previous period` : 'Same as previous period';
  const p = Math.round((diff / before) * 100);
  return `${diff >= 0 ? '+' : ''}${p}% vs previous period (${num(before)})`;
}

// ---------- links to the Leads page ----------
// Every number on this page opens the Leads page filtered to exactly those leads (same date range included).
function rangeFilter() {
  return st.range === 'all' || !st.data?.from ? {} : { bookedFrom: st.data.from };
}
function link(extra = {}) {
  return leadsLink({ ...blankFilter(), ...rangeFilter(), ...extra });
}
// A number that opens its leads; zero stays plain text.
function numLink(n, extra, title = '') {
  return Number(n) > 0 ? `<a class="num-link" href="${esc(link(extra))}"${title ? ` title="${esc(title)}"` : ''}>${num(n)}</a>` : num(n);
}
// The dashboard shows "(no ad set)" / "(no ad name)" for leads without that tag; the filter calls that NONE.
const tagValue = v => (v === '(no ad set)' || v === '(no ad name)' ? NONE : v);

// ---------- mount / load ----------

export function mount(el) {
  root = el;
  el.innerHTML = `
    <div class="toolbar">
      <div class="chips" id="ranges" role="tablist" aria-label="Date range">
        ${RANGES.map(r => `<button class="chip${r.key === st.range ? ' active' : ''}" role="tab" aria-selected="${r.key === st.range}" data-range="${r.key}">${esc(r.label)}</button>`).join('')}
      </div>
      <div class="toolbar-right">
        <button class="btn btn-secondary btn-sm" id="export">${icons.download}<span>Export ads table</span></button>
      </div>
    </div>
    <div id="dash"><div class="stats">${'<div class="stat"><span class="sk sk-line"></span><span class="sk sk-big"></span></div>'.repeat(5)}</div></div>`;

  $('#ranges').addEventListener('click', e => {
    const b = e.target.closest('[data-range]');
    if (!b || b.dataset.range === st.range) return;
    st.range = b.dataset.range;
    localStorage.setItem(STORE_KEY, st.range);
    root.querySelectorAll('[data-range]').forEach(x => {
      x.classList.toggle('active', x === b);
      x.setAttribute('aria-selected', String(x === b));
    });
    load();
  });
  $('#export').addEventListener('click', exportCsv);
  $('#dash').addEventListener('click', onClick);
  load();
}

export function refresh() {
  if (root) load();
}

async function load() {
  const my = ++token;
  try {
    const data = await fetchDashboard({ from: rangeFrom(st.range) });
    if (my !== token || !root?.isConnected) return;
    st.data = data;
    render();
  } catch (e) {
    if (my === token) toast('Could not load the dashboard: ' + e.message);
  }
}

function onClick(e) {
  if (e.target.closest('a')) return; // numbers are links to the Leads page
  const row = e.target.closest('[data-toggle]');
  if (row) {
    const id = row.dataset.toggle;
    st.touched = true;
    st.open.has(id) ? st.open.delete(id) : st.open.add(id);
    renderAds();
    return;
  }
}

// ---------- render ----------

// Stripe payments minus refunds, counted against the leads who came in during the range.
const usd = cents => money(cents || 0, 'usd', { whole: true });
function revenueNote(k, d) {
  const parts = [k.paying ? `${num(k.paying)} paying ${k.paying === 1 ? 'person' : 'people'}` : 'No payments yet'];
  if (d.unlinked_revenue) parts.push(`+ ${usd(d.unlinked_revenue)} from people not in the CRM`);
  return parts.join(' · ');
}

function render() {
  const d = st.data;
  const k = d.kpis || {};
  const prev = d.prev;
  const rangeLabel = (RANGES.find(r => r.key === st.range) || RANGES[1]).label.toLowerCase();
  if (!k.leads) {
    $('#dash').innerHTML = `<div class="panel">${emptyState(`No leads in the ${rangeLabel === 'all time' ? 'CRM yet' : rangeLabel}`, 'Pick a longer date range above.')}</div>`;
    return;
  }
  // Each tile is one big link to its leads; "won back" inside No-shows is its own link.
  const tile = (label, value, sub, filter, { accent = false, subLink = null } = {}) => `
    <div class="stat stat-link">
      <a class="stat-cover" href="${esc(link(filter))}" aria-label="${esc(`${label}: ${value}. Open these leads`)}"></a>
      <div class="stat-label">${esc(label)}</div>
      <div class="stat-value${accent ? ' accent' : ''}">${esc(value)}</div>
      ${sub ? `<div class="stat-sub">${subLink ? `<a class="stat-sub-link" href="${esc(link(subLink))}">${esc(sub)}</a>` : esc(sub)}</div>` : ''}
    </div>`;

  $('#dash').innerHTML = `
    <section class="stats stats-8" aria-label="Totals">
      ${tile('Leads', num(k.leads), prev ? delta(k.leads, prev.leads) : `${num(k.bookings)} booked a call · ${num(k.applied)} filled in the form`, {})}
      ${tile('Form submissions', num(k.applied), k.applied ? `${num(k.applied_booked)} booked a call · ${num(k.applied_waiting)} waiting for review` : 'Coaching-call form on trueself.health', { applied: true }, { subLink: k.applied_waiting ? { statuses: ['applied'] } : null })}
      ${tile('Bookings', num(k.bookings), 'Booked a call on Calendly', { hasBooking: true })}
      ${tile('Upcoming calls', num(k.upcoming), 'Booked, call not happened yet', { statuses: ['booked'] })}
      ${tile('Showed up', num(k.showed), `${showRate(k)} show rate`, { showed: true })}
      ${tile('No-shows', num(k.no_shows), k.no_shows ? `${num(k.recovered)} won back (rebooked or replied)` : 'Nobody missed a call', { missed: true }, { subLink: k.recovered ? { wonBack: true } : null })}
      ${tile('Clients', num(k.clients), k.showed ? `${pct(k.clients, k.showed)} of people who showed up` : 'Turned into a client', { statuses: ['client'] }, { accent: true })}
      ${tile('Revenue', usd(k.revenue), revenueNote(k, d), { statuses: ['client'] }, { accent: true })}
    </section>

    <section class="dash-card">
      <header class="dash-head">
        <h2>Leads per ${d.bucket === 'day' ? 'day' : d.bucket}</h2>
        <p class="muted small">By the date they booked, or filled in the form if they haven't booked. Click a bar to see those leads.</p>
      </header>
      ${trendChart(d.trend || [], d.bucket)}
    </section>

    <div class="dash-two">
      <section class="dash-card">
        <header class="dash-head">
          <h2>Where leads come from</h2>
          <p class="muted small">From the tracking tag on the booking link or form page. No tag counts as Organic. Click one to see those leads.</p>
        </header>
        ${meterList((d.sources || []).map(s => ({
          name: s.source, n: s.n, href: link({ sources: [s.source] }),
          note: `${s.applied ? `${num(s.applied)} form · ` : ''}${num(s.showed)} showed up · ${num(s.clients)} client${s.clients === 1 ? '' : 's'}${s.revenue ? ` · ${usd(s.revenue)}` : ''}`
        })), k.leads)}
      </section>
      <section class="dash-card">
        <header class="dash-head">
          <h2>Where leads are now</h2>
          <p class="muted small">Current stage of the leads in this date range. Click one to open it on the Leads page.</p>
        </header>
        ${meterList(LEAD_STAGES.filter(key => d.stages?.[key]).map(key => ({
          name: stageLabel(key), n: d.stages[key], href: link({ statuses: [key] }), note: STATUS[key]?.description || ''
        })), k.leads, { keepOrder: true })}
      </section>
    </div>

    <section class="dash-card">
      <header class="dash-head">
        <h2>Meta ads: campaign, ad set and ad</h2>
        <p class="muted small">Click a name to open its ad sets or ads. Click any number to see those leads. FB / IG is where the ad was shown (Facebook or Instagram).</p>
      </header>
      <div id="camp-tree"></div>
      <p class="muted small dash-foot">Names come from the tags on each Meta ad: utm_campaign, utm_term (ad set) and utm_content (ad). Revenue is what each lead has paid on Stripe (minus refunds), credited to the ad that brought them in. Spend, clicks, cost per lead and each ad's details are on the Meta ads page.</p>
    </section>`;
  renderAds();
  wireTrend();
}

// Column chart: one bar per day / week / month. Hover or tap a bar for its number; a table version sits underneath.
function trendChart(points, bucket) {
  if (!points.length) return emptyState('No data in this range');
  const max = Math.max(...points.map(p => p.n));
  const ticks = niceTicks(max);
  const top = ticks[ticks.length - 1] || 1;
  const every = Math.max(1, Math.ceil(points.length / 8));
  return `
    <div class="trend" style="--ticks:${ticks.length - 1}">
      <div class="trend-y" aria-hidden="true">${ticks.slice().reverse().map(t => `<span>${num(t)}</span>`).join('')}</div>
      <div class="trend-plot">
        <div class="trend-grid" aria-hidden="true">${ticks.map(() => '<span></span>').join('')}</div>
        <div class="trend-bars" role="img" aria-label="Leads per ${bucket}, highest ${num(max)}">
          ${points.map((p, i) => p.n ? `
            <a class="trend-col" data-i="${i}" href="${esc(bucketLink(p.t, bucket))}" aria-label="${esc(bucketLabel(p.t, bucket, true))}: ${num(p.n)} leads. Open them">
              <span class="trend-bar" style="height:${(p.n / top) * 100}%"></span>
            </a>` : `
            <div class="trend-col" data-i="${i}" aria-hidden="true"><span class="trend-bar zero"></span></div>`).join('')}
        </div>
        <div class="trend-x" aria-hidden="true">
          ${points.map((p, i) => `<span>${i % every === 0 ? esc(bucketLabel(p.t, bucket)) : ''}</span>`).join('')}
        </div>
        <div class="trend-tip" hidden></div>
      </div>
    </div>
    <details class="dash-table-toggle">
      <summary>Show as a table</summary>
      <table class="mini-table"><thead><tr><th>${bucket === 'day' ? 'Day' : bucket === 'week' ? 'Week of' : 'Month'}</th><th class="num">Leads</th></tr></thead>
        <tbody>${points.filter(p => p.n).map(p => `<tr><td>${esc(bucketLabel(p.t, bucket, true))}</td><td class="num">${num(p.n)}</td></tr>`).join('') || '<tr><td colspan="2" class="muted">None</td></tr>'}</tbody>
      </table>
    </details>`;
}

// The leads booked inside one bar: that day, week or month, in your time zone.
function bucketLink(ymd, bucket) {
  const start = localDate(ymd);
  const end = new Date(start);
  if (bucket === 'day') end.setDate(end.getDate() + 1);
  else if (bucket === 'week') end.setDate(end.getDate() + 7);
  else end.setMonth(end.getMonth() + 1);
  return leadsLink({ ...blankFilter(), bookedFrom: start.toISOString(), bookedTo: new Date(end.getTime() - 1).toISOString() });
}

function wireTrend() {
  const bars = $('.trend-bars');
  const tip = $('.trend-tip');
  if (!bars || !tip) return;
  const points = st.data.trend;
  const show = col => {
    const p = points[Number(col.dataset.i)];
    if (!p) return;
    bars.querySelectorAll('.trend-col.hover').forEach(c => c.classList.remove('hover'));
    col.classList.add('hover');
    tip.innerHTML = `<strong>${num(p.n)}</strong> lead${p.n === 1 ? '' : 's'}<span>${esc(bucketLabel(p.t, st.data.bucket, true))}</span>`;
    tip.hidden = false;
    const plot = tip.parentElement.getBoundingClientRect();
    const c = col.getBoundingClientRect();
    const x = Math.min(Math.max(c.left - plot.left + c.width / 2, 60), plot.width - 60);
    tip.style.left = `${x}px`;
  };
  const hide = () => { tip.hidden = true; bars.querySelectorAll('.trend-col.hover').forEach(c => c.classList.remove('hover')); };
  bars.addEventListener('mouseover', e => { const col = e.target.closest('.trend-col'); if (col) show(col); });
  bars.addEventListener('focusin', e => { const col = e.target.closest('.trend-col'); if (col) show(col); });
  bars.addEventListener('mouseleave', hide);
  bars.addEventListener('focusout', hide);
}

// Ranked bars, one colour: name, bar, count and share. keepOrder = stages keep their pipeline order.
function meterList(rows, total, { keepOrder = false } = {}) {
  if (!rows.length) return emptyState('Nothing here yet');
  const list = keepOrder ? rows : [...rows].sort((a, b) => b.n - a.n);
  const max = Math.max(...list.map(r => r.n));
  return `<ul class="meter-list">${list.map(r => `
    <li><a class="meter-link" href="${esc(r.href)}">
      <div class="meter-top"><span class="meter-name">${esc(r.name)}</span><span class="meter-n">${num(r.n)} <span class="muted">${pct(r.n, total)}</span></span></div>
      <div class="meter-track"><span style="width:${max ? (r.n / max) * 100 : 0}%"></span></div>
      ${r.note ? `<div class="meter-note">${esc(r.note)}</div>` : ''}
    </a></li>`).join('')}</ul>`;
}

// ---------- ads table: campaign > ad set > ad ----------

// A stable id per row, safe inside an HTML attribute (names can contain any character).
const rowId = (kind, ...parts) => `${kind}:${parts.map(encodeURIComponent).join('/')}`;

function adTree() {
  const rows = st.data?.campaigns || [];
  const byN = (a, b) => b.n - a.n || String(a.name).localeCompare(String(b.name));
  const camps = rows.filter(r => r.adset == null).map(r => ({ ...r, name: r.campaign, id: rowId('c', r.campaign) }));
  for (const c of camps) {
    c.children = rows.filter(r => r.campaign === c.campaign && r.adset != null && r.ad == null)
      .map(r => ({ ...r, name: r.adset, id: rowId('s', r.campaign, r.adset) }));
    for (const s of c.children) {
      s.children = rows.filter(r => r.campaign === c.campaign && r.adset === s.adset && r.ad != null)
        .map(r => ({ ...r, name: r.ad, id: rowId('a', r.campaign, r.adset, r.ad) })).sort(byN);
    }
    c.children.sort(byN);
  }
  return camps.sort(byN);
}

function renderAds() {
  const el = $('#camp-tree');
  if (!el) return;
  const tree = adTree();
  if (!tree.length) {
    el.innerHTML = emptyState('No ad leads in this range', 'Leads from Meta ads show up here once their booking link or form page carries a campaign tag.');
    return;
  }
  // First visit: open the campaigns so the ad sets are visible straight away.
  if (!st.touched) tree.forEach(c => st.open.add(c.id));

  const line = (r, level, hasKids) => {
    const open = st.open.has(r.id);
    const where = { campaign: r.campaign, ...(level >= 1 ? { adset: tagValue(r.adset) } : {}), ...(level >= 2 ? { ad: tagValue(r.ad) } : {}) };
    return `<tr class="lvl-${level}${hasKids ? ' expandable' : ''}"${hasKids ? ` data-toggle="${esc(r.id)}" tabindex="0" aria-expanded="${open}"` : ''}>
      <td class="camp-name"><span class="camp-indent">${hasKids ? `<span class="chev${open ? ' open' : ''}">${icons.chevron}</span>` : '<span class="chev-space"></span>'}<span class="camp-label" title="${esc(r.name)}">${esc(r.name)}</span>${level === 0 ? '' : `<span class="camp-kind">${level === 1 ? 'ad set' : 'ad'}</span>`}</span></td>
      <td class="num strong">${numLink(r.n, where)}</td>
      <td class="num">${numLink(r.applied, { ...where, applied: true })}</td>
      <td class="num">${numLink(r.upcoming, { ...where, statuses: ['booked'] })}</td>
      <td class="num">${numLink(r.showed, { ...where, showed: true })}</td>
      <td class="num">${numLink(r.no_shows, { ...where, missed: true })}</td>
      <td class="num">${numLink(r.clients, { ...where, statuses: ['client'] })}</td>
      <td class="num strong">${r.revenue ? esc(usd(r.revenue)) : '<span class="dim">-</span>'}</td>
      <td class="num">${showRate(r)}</td>
      <td class="num muted">${numLink(r.fb, { ...where, sources: ['Facebook'] }, 'Shown on Facebook')} / ${numLink(r.ig, { ...where, sources: ['Instagram'] }, 'Shown on Instagram')}</td>
    </tr>`;
  };
  let body = '';
  for (const c of tree) {
    body += line(c, 0, c.children.length > 0);
    if (!st.open.has(c.id)) continue;
    for (const s of c.children) {
      body += line(s, 1, s.children.length > 0);
      if (!st.open.has(s.id)) continue;
      for (const a of s.children) body += line(a, 2, false);
    }
  }
  const none = st.data.no_campaign || 0;
  el.innerHTML = `
    <div class="table-wrap camp-wrap">
      <table class="grid camp-table">
        <thead><tr>
          <th><span class="th">Campaign / ad set / ad</span></th>
          <th class="num"><span class="th" title="Booked a call or filled in the coaching-call form">Leads</span></th>
          <th class="num"><span class="th" title="Filled in the coaching-call form">Forms</span></th>
          <th class="num"><span class="th" title="Call booked, not happened yet">Upcoming</span></th>
          <th class="num"><span class="th" title="Made the call (now or before)">Showed up</span></th>
          <th class="num"><span class="th" title="Missed a call at least once">No-shows</span></th>
          <th class="num"><span class="th">Clients</span></th>
          <th class="num"><span class="th" title="Paid on Stripe, minus refunds">Revenue</span></th>
          <th class="num"><span class="th" title="Showed up ÷ calls with a known outcome">Show rate</span></th>
          <th class="num"><span class="th" title="Shown on Facebook / Instagram">FB / IG</span></th>
        </tr></thead>
        <tbody>${body}</tbody>
        ${none ? `<tfoot><tr><td class="muted">No campaign tag (organic, direct, or untagged links)</td><td class="num">${numLink(none, { campaign: NONE })}</td><td colspan="5"></td><td class="num strong">${st.data.no_campaign_revenue ? esc(usd(st.data.no_campaign_revenue)) : ''}</td><td colspan="2"></td></tr></tfoot>` : ''}
      </table>
    </div>`;
  el.querySelectorAll('[data-toggle]').forEach(r => r.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); r.click(); }
  }));
}

// ---------- export ----------

function exportCsv() {
  const tree = adTree();
  if (!tree.length) { toast('No ad data in this range to export'); return; }
  const rows = [];
  for (const c of tree) {
    rows.push({ level: 'Campaign', campaign: c.campaign, adset: '', ad: '', ...c });
    for (const s of c.children) {
      rows.push({ level: 'Ad set', campaign: c.campaign, adset: s.adset, ad: '', ...s });
      for (const a of s.children) rows.push({ level: 'Ad', campaign: c.campaign, adset: s.adset, ad: a.ad, ...a });
    }
  }
  const label = (RANGES.find(r => r.key === st.range) || RANGES[1]).label.toLowerCase().replace(/\s+/g, '-');
  downloadCsv(`meta-ads-${label}`, [
    ['Level', r => r.level], ['Campaign', r => r.campaign], ['Ad set', r => r.adset], ['Ad', r => r.ad],
    ['Leads', r => r.n], ['Form submissions', r => r.applied || 0], ['Upcoming', r => r.upcoming], ['Showed up', r => r.showed], ['No-shows', r => r.no_shows],
    ['Clients', r => r.clients], ['Revenue (USD)', r => ((r.revenue || 0) / 100).toFixed(2)], ['Show rate', r => showRate(r)], ['Facebook', r => r.fb], ['Instagram', r => r.ig]
  ], rows);
  toast(`Exported ${rows.length} rows`);
}
