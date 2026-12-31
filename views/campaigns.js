// Meta ads page: every Meta campaign, ad set and ad with Meta's numbers (spend, clicks, results) next to what
// the CRM knows (leads, show-ups, clients, revenue). Click an ad to see everything about it: the picture,
// text, button, landing page, what Meta optimizes for, the audience, daily spend, placements, age and gender.
//
// Meta numbers come from the meta_* tables, filled once a day by n8n (CRM 9). Leads are matched to an ad by
// the tags on the ad's link (utm_campaign = campaign name, utm_term = ad set name, utm_content = ad name).
//
// Note: this file is not called ads.js, and no class name starts with "ad-", because ad blockers hide or
// block those. Classes on this page start with "mx-".
import { fetchMetaAds, fetchMetaBreakdowns, fetchDashboard } from '../api.js';
import { esc, toast, icons, emptyState, rel, fmtLong } from '../ui.js';
import { downloadCsv } from '../csv.js';
import { leadsLink, blankFilter } from '../filters.js';

const RANGES = [
  { key: '7d', label: 'Last 7 days', days: 7 },
  { key: '30d', label: 'Last 30 days', days: 30 },
  { key: '90d', label: 'Last 90 days', days: 90 },
  { key: 'month', label: 'This month' },
  { key: 'all', label: 'All time' }
];
const STORE_KEY = 'crm.ads.range';
const ACCOUNT_TZ = 'America/Chicago';

const st = { range: localStorage.getItem(STORE_KEY) || '30d', only: 'all', meta: null, crm: null, open: new Set(), touched: false, sheetAd: null, chartPoints: [] };
let root = null;
let token = 0;
const $ = sel => root.querySelector(sel);

// ---------- formatting ----------

const num = n => (Number(n) || 0).toLocaleString();
const usd = (v, digits = 2) => (v == null || !isFinite(v) ? '–' : `$${Number(v).toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })}`);
const usd0 = v => usd(v, 0);
const pct = (part, whole, digits = 1) => (whole > 0 ? `${((part / whole) * 100).toFixed(digits)}%` : '–');
const per = (spend, n) => (n > 0 ? usd(spend / n) : '–');
const dash = '<span class="dim">–</span>';
const words = s => {
  const t = String(s || '').toLowerCase().replace(/[._]/g, ' ').replace(/\s+/g, ' ').trim();
  return t ? t[0].toUpperCase() + t.slice(1) : '';
};

const ymdIn = (d, tz = ACCOUNT_TZ) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const dayLabel = (ymd, long = false) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(long ? { weekday: 'short', year: 'numeric' } : {}) });
};

// First day of the range in the ad account's time zone (Meta's days are US Central days).
function metaFrom(key) {
  const r = RANGES.find(x => x.key === key) || RANGES[1];
  const now = new Date();
  if (r.days) return ymdIn(new Date(now.getTime() - (r.days - 1) * 86400000));
  if (r.key === 'month') return ymdIn(now).slice(0, 8) + '01';
  return null;
}
// Same range for the CRM side (leads by when they came in), as the Dashboard does it.
function crmFrom(key) {
  const r = RANGES.find(x => x.key === key) || RANGES[1];
  if (r.days) return new Date(Date.now() - r.days * 86400000).toISOString();
  if (r.key === 'month') { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1).toISOString(); }
  return null;
}

const STATUS = {
  ACTIVE: ['Active', 'soft'], PAUSED: ['Paused', 'muted'], ADSET_PAUSED: ['Ad set paused', 'muted'],
  CAMPAIGN_PAUSED: ['Campaign paused', 'muted'], ARCHIVED: ['Archived', 'muted'], DELETED: ['Deleted', 'muted'],
  NOT_LISTED: ['Deleted or archived', 'muted'], DISAPPROVED: ['Rejected by Meta', 'white'], WITH_ISSUES: ['Has issues', 'white'],
  IN_PROCESS: ['Processing', 'muted'], PENDING_REVIEW: ['In review', 'muted'], PENDING_BILLING_INFO: ['Billing problem', 'white']
};
const statusPill = s => { const [label, tone] = STATUS[s] || [words(s) || 'Unknown', 'muted']; return `<span class="pill tone-${tone}">${esc(label)}</span>`; };

const OBJECTIVES = { OUTCOME_LEADS: 'Leads', OUTCOME_SALES: 'Sales', OUTCOME_TRAFFIC: 'Traffic', OUTCOME_ENGAGEMENT: 'Engagement', OUTCOME_AWARENESS: 'Awareness', OUTCOME_APP_PROMOTION: 'App promotion' };
const GOALS = {
  OFFSITE_CONVERSIONS: 'Conversions on the website', LINK_CLICKS: 'Link clicks', LANDING_PAGE_VIEWS: 'Landing page views',
  LEAD_GENERATION: 'Leads on an instant form', QUALITY_LEAD: 'Quality leads', IMPRESSIONS: 'Impressions', REACH: 'Reach',
  THRUPLAY: 'ThruPlays (video watched 15s or to the end)', VALUE: 'Conversion value', POST_ENGAGEMENT: 'Post engagement',
  CONVERSATIONS: 'Conversations', PROFILE_VISIT: 'Profile visits'
};
const BIDS = {
  LOWEST_COST_WITHOUT_CAP: 'Highest volume (no cost limit)', COST_CAP: 'Cost per result goal',
  LOWEST_COST_WITH_BID_CAP: 'Bid cap', LOWEST_COST_WITH_MIN_ROAS: 'Return on ad spend goal'
};
const CTAS = { BOOK_TRAVEL: 'Book now', APPLY_NOW: 'Apply now', LEARN_MORE: 'Learn more', SIGN_UP: 'Sign up', ORDER_NOW: 'Order now', SHOP_NOW: 'Shop now', SEE_DETAILS: 'See details', GET_OFFER: 'Get offer', CONTACT_US: 'Contact us', DOWNLOAD: 'Download', SUBSCRIBE: 'Subscribe' };
const PLACES = {
  facebook: 'Facebook', instagram: 'Instagram', messenger: 'Messenger', audience_network: 'Audience Network', threads: 'Threads',
  feed: 'Feed', facebook_reels: 'Reels', facebook_reels_overlay: 'Reels overlay', instagram_reels: 'Reels', story: 'Stories',
  facebook_stories: 'Stories', instagram_stories: 'Stories', video_feeds: 'Video feeds', instream_video: 'In-stream video',
  marketplace: 'Marketplace', search: 'Search results', right_hand_column: 'Right column', instagram_explore: 'Explore',
  instagram_explore_grid_home: 'Explore home', instagram_profile_feed: 'Profile feed', profile_feed: 'Profile feed',
  an_classic: 'Apps and sites', rewarded_video: 'Rewarded video', notification: 'Notifications', biz_disco_feed: 'Business discovery'
};
const place = k => PLACES[k] || words(k);

const ACTION_LABELS = {
  link_click: 'Link clicks', landing_page_view: 'Landing page views', video_view: '3-second video plays',
  post_engagement: 'Post engagement', page_engagement: 'Page engagement', post_reaction: 'Reactions', comment: 'Comments',
  post: 'Shares', like: 'Page likes', 'onsite_conversion.post_save': 'Saves', lead: 'Leads', 'offsite_conversion.fb_pixel_lead': 'Leads (website)',
  schedule_total: 'Schedule (all sources)', schedule_website: 'Schedule (website)', 'offsite_conversion.fb_pixel_custom': 'Custom website events',
  'onsite_conversion.messaging_conversation_started_7d': 'Message conversations started', 'onsite_conversion.total_messaging_connection': 'Messaging connections',
  'onsite_conversion.messaging_conversation_replied_7d': 'Message replies', purchase: 'Purchases', 'offsite_conversion.fb_pixel_purchase': 'Purchases (website)'
};
// Meta repeats the same thing under several names; these add nothing to the list.
const NOISE = /^(omni_|post_interaction_|onsite_conversion\.post_net_|onsite_conversion\.messaging_user_depth|onsite_web_|web_app_in_store)/;

function conversionName(id) {
  const c = (st.meta?.conversions || []).find(x => x.id === id);
  return c ? c.name : `Custom conversion ${id}`;
}
function actionLabel(key) {
  if (ACTION_LABELS[key]) return ACTION_LABELS[key];
  const m = String(key).match(/offsite_conversion\.custom\.(\d+)/);
  if (m) return conversionName(m[1]);
  return words(String(key).replace(/^offsite_conversion\.fb_pixel_/, 'website ').replace(/^onsite_conversion\./, ''));
}
// 'conversions:schedule_website' -> 'Schedule (website)', 'actions:offsite_conversion.custom.123' -> the custom conversion name
function resultLabel(type) {
  if (!type) return 'Results';
  return actionLabel(type.includes(':') ? type.split(':').slice(1).join(':') : type);
}

// A custom conversion rule in words: {"and":[{"event":{"eq":"Schedule"}},{"or":[{"utm_content":{"i_contains":"x"}}]}]}
function ruleText(rule) {
  let r;
  try { r = typeof rule === 'string' ? JSON.parse(rule) : rule; } catch { return String(rule || ''); }
  const OPS = { eq: 'is', neq: 'is not', i_contains: 'contains', contains: 'contains', i_not_contains: 'does not contain', i_starts_with: 'starts with', i_ends_with: 'ends with', gt: 'is more than', lt: 'is less than' };
  const walk = n => {
    if (!n || typeof n !== 'object') return '';
    if (Array.isArray(n.and)) return n.and.map(walk).filter(Boolean).join(' and ');
    if (Array.isArray(n.or)) { const p = n.or.map(walk).filter(Boolean); return p.length > 1 ? `(${p.join(' or ')})` : p[0] || ''; }
    const field = Object.keys(n)[0];
    const cond = n[field] || {};
    const op = Object.keys(cond)[0];
    const label = field === 'event' ? 'the event' : field === 'url' ? 'the page address' : field;
    return `${label} ${OPS[op] || op} "${cond[op]}"`;
  };
  return walk(r);
}

function attributionText(spec) {
  const names = { CLICK_THROUGH: 'click', VIEW_THROUGH: 'view', ENGAGED_VIDEO_VIEW: 'engaged view' };
  return (spec || []).map(s => `${s.window_days}-day ${names[s.event_type] || words(s.event_type)}`).join(', ') || 'Account default';
}

const budgetText = (o) => {
  if (!o) return '';
  if (Number(o.daily_budget_cents) > 0) return `${usd(o.daily_budget_cents / 100)} a day`;
  if (Number(o.lifetime_budget_cents) > 0) return `${usd(o.lifetime_budget_cents / 100)} in total`;
  return '';
};

// ---------- adding up ----------

function blank() {
  return { spend: 0, impressions: 0, clicks: 0, link_clicks: 0, outbound_clicks: 0, landing_page_views: 0, results: 0, resultTypes: {}, days: 0 };
}
function addDay(t, d) {
  t.spend += Number(d.spend) || 0;
  t.impressions += d.impressions || 0;
  t.clicks += d.clicks || 0;
  t.link_clicks += d.link_clicks || 0;
  t.outbound_clicks += d.outbound_clicks || 0;
  t.landing_page_views += d.landing_page_views || 0;
  if (d.results != null) t.results += Number(d.results) || 0;
  if (d.result_type) t.resultTypes[d.result_type] = (t.resultTypes[d.result_type] || 0) + (Number(d.results) || 0);
  if (Number(d.spend) > 0 || d.impressions) t.days += 1;
  return t;
}
function addTotals(into, t) {
  for (const k of ['spend', 'impressions', 'clicks', 'link_clicks', 'outbound_clicks', 'landing_page_views', 'results', 'days']) into[k] += t[k];
  for (const [k, v] of Object.entries(t.resultTypes)) into.resultTypes[k] = (into.resultTypes[k] || 0) + v;
  return into;
}
const mainResultType = t => Object.keys(t.resultTypes).sort((a, b) => t.resultTypes[b] - t.resultTypes[a])[0] || null;

const crmBlank = () => ({ n: 0, applied: 0, showed: 0, no_shows: 0, clients: 0, revenue: 0 });
function crmAdd(into, r) {
  if (!r) return into;
  for (const k of Object.keys(into)) into[k] += Number(r[k]) || 0;
  return into;
}
const KEY = (...parts) => parts.map(p => String(p ?? '')).join('\u0001');

// Builds campaign > ad set > ad with Meta totals and CRM numbers for the chosen range.
function buildTree() {
  const m = st.meta;
  const crmRows = st.crm?.campaigns || [];
  const crmAd = new Map(), crmSet = new Map(), crmCamp = new Map();
  for (const r of crmRows) {
    if (r.ad != null) crmAd.set(KEY(r.campaign, r.adset, r.ad), r);
    else if (r.adset != null) crmSet.set(KEY(r.campaign, r.adset), r);
    else crmCamp.set(KEY(r.campaign), r);
  }
  const byAd = new Map();
  for (const d of m.daily) addDay(byAd.get(d.ad_id) || byAd.set(d.ad_id, blank()).get(d.ad_id), d);

  const camps = new Map(m.campaigns.map(c => [c.id, { ...c, kind: 'campaign', t: blank(), children: [] }]));
  const sets = new Map(m.adsets.map(s => [s.id, { ...s, kind: 'adset', t: blank(), children: [] }]));
  for (const s of sets.values()) camps.get(s.campaign_id)?.children.push(s);
  for (const a of m.ads) {
    const node = { ...a, kind: 'ad', t: byAd.get(a.id) || blank() };
    const set = sets.get(a.adset_id);
    const camp = camps.get(a.campaign_id);
    node.adset = set || null;
    node.campaign = camp || null;
    node.crm = crmAdd(crmBlank(), crmAd.get(KEY(camp?.name, set?.name, a.name)));
    node.matched = crmAd.has(KEY(camp?.name, set?.name, a.name));
    if (set) set.children.push(node);
  }
  for (const s of sets.values()) {
    s.children.forEach(a => addTotals(s.t, a.t));
    const camp = camps.get(s.campaign_id);
    s.campaign = camp || null;
    s.crm = crmAdd(crmBlank(), crmSet.get(KEY(camp?.name, s.name)));
  }
  for (const c of camps.values()) {
    c.children.forEach(s => addTotals(c.t, s.t));
    c.crm = crmAdd(crmBlank(), crmCamp.get(KEY(c.name)));
  }

  const isActive = n => n.effective_status === 'ACTIVE';
  const keep = n => st.only === 'all' || (n.kind === 'ad' ? isActive(n) : n.children.some(keep));
  const order = (a, b) => (isActive(b) - isActive(a)) || (b.t.spend - a.t.spend) || String(a.name).localeCompare(String(b.name));
  const tree = [...camps.values()].filter(keep).sort(order);
  for (const c of tree) {
    c.children = c.children.filter(keep).sort(order);
    for (const s of c.children) s.children = s.children.filter(keep).sort(order);
  }
  return tree;
}

// ---------- mount / load ----------

// The ad panel belongs to this page: close it when going to another page.
window.addEventListener('hashchange', () => { if (st.sheetAd) closeSheet(); });

export function mount(el) {
  root = el;
  st.sheetAd = null;
  el.innerHTML = `
    <div class="toolbar">
      <div class="chips" id="mx-ranges" role="tablist" aria-label="Date range">
        ${RANGES.map(r => `<button class="chip${r.key === st.range ? ' active' : ''}" role="tab" aria-selected="${r.key === st.range}" data-range="${r.key}">${esc(r.label)}</button>`).join('')}
      </div>
      <div class="toolbar-right">
        <div class="chips mx-only" role="group" aria-label="Which ads">
          <button class="chip chip-sm${st.only === 'all' ? ' active' : ''}" data-only="all" aria-pressed="${st.only === 'all'}">All</button>
          <button class="chip chip-sm${st.only === 'active' ? ' active' : ''}" data-only="active" aria-pressed="${st.only === 'active'}">Running now</button>
        </div>
        <button class="btn btn-secondary btn-sm" id="mx-export">${icons.download}<span>Export</span></button>
      </div>
    </div>
    <div id="mx-page"><div class="stats stats-8">${'<div class="stat"><span class="sk sk-line"></span><span class="sk sk-big"></span></div>'.repeat(8)}</div></div>`;

  $('#mx-ranges').addEventListener('click', e => {
    const b = e.target.closest('[data-range]');
    if (!b || b.dataset.range === st.range) return;
    st.range = b.dataset.range;
    localStorage.setItem(STORE_KEY, st.range);
    root.querySelectorAll('[data-range]').forEach(x => { x.classList.toggle('active', x === b); x.setAttribute('aria-selected', String(x === b)); });
    load();
  });
  root.querySelector('.mx-only').addEventListener('click', e => {
    const b = e.target.closest('[data-only]');
    if (!b || b.dataset.only === st.only) return;
    st.only = b.dataset.only;
    root.querySelectorAll('[data-only]').forEach(x => { x.classList.toggle('active', x === b); x.setAttribute('aria-pressed', String(x === b)); });
    render();
  });
  $('#mx-export').addEventListener('click', exportCsv);
  $('#mx-page').addEventListener('click', onClick);
  $('#mx-page').addEventListener('keydown', e => {
    const row = e.target.closest('[data-toggle],[data-ad]');
    if (row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); row.click(); }
  });
  load();
}

export function refresh() {
  if (root) load();
}

async function load() {
  const my = ++token;
  try {
    const [meta, crm] = await Promise.all([fetchMetaAds({ from: metaFrom(st.range) }), fetchDashboard({ from: crmFrom(st.range) })]);
    if (my !== token || !root?.isConnected) return;
    st.meta = meta;
    st.crm = crm;
    render();
    if (st.sheetAd) openSheet(st.sheetAd);
  } catch (e) {
    if (my === token) toast('Could not load the ads: ' + e.message);
  }
}

function onClick(e) {
  if (e.target.closest('a')) return;
  const adRow = e.target.closest('[data-ad]');
  if (adRow) { openSheet(adRow.dataset.ad); return; }
  const row = e.target.closest('[data-toggle]');
  if (row) {
    st.touched = true;
    const id = row.dataset.toggle;
    st.open.has(id) ? st.open.delete(id) : st.open.add(id);
    render();
  }
}

// ---------- page ----------

function render() {
  const m = st.meta;
  if (!m) return;
  const rangeLabel = (RANGES.find(r => r.key === st.range) || RANGES[1]).label;
  if (!m.ads.length) {
    $('#mx-page').innerHTML = `<div class="panel">${emptyState('No Meta ads yet', 'The daily Meta sync has not run yet. Ads show up here after it runs (about 6pm Pakistan time, 7am in Chicago).')}</div>`;
    return;
  }
  const tree = buildTree();
  const total = tree.reduce((t, c) => addTotals(t, c.t), blank());
  const crm = (st.crm?.campaigns || []).filter(r => r.adset == null).reduce((t, r) => crmAdd(t, r), crmBlank());
  const revenue = crm.revenue / 100;
  const run = m.lastRun;

  const tile = (label, value, sub, accent = false) => `
    <div class="stat"><div class="stat-label">${esc(label)}</div><div class="stat-value${accent ? ' accent' : ''}">${esc(value)}</div>${sub ? `<div class="stat-sub">${esc(sub)}</div>` : ''}</div>`;

  $('#mx-page').innerHTML = `
    <section class="stats stats-8" aria-label="Totals for ${esc(rangeLabel.toLowerCase())}">
      ${tile('Spend', usd(total.spend), `${num(total.impressions)} impressions · ${per(total.spend * 1000, total.impressions)} per 1,000`)}
      ${tile('Link clicks', num(total.link_clicks), `${pct(total.link_clicks, total.impressions, 2)} of impressions · ${per(total.spend, total.link_clicks)} each`)}
      ${tile('Landing page views', num(total.landing_page_views), `${per(total.spend, total.landing_page_views)} each`)}
      ${tile('Leads from ads', num(crm.n), `${per(total.spend, crm.n)} per lead`)}
      ${tile('Showed up', num(crm.showed), `${per(total.spend, crm.showed)} per call that happened`)}
      ${tile('Clients', num(crm.clients), `${per(total.spend, crm.clients)} per client`, true)}
      ${tile('Revenue', usd0(revenue), 'Paid on Stripe by leads from ads', true)}
      ${tile('Return on ad spend', total.spend > 0 ? `${(revenue / total.spend).toFixed(2)}x` : '–', total.spend > 0 ? `${usd0(revenue)} back for ${usd0(total.spend)} spent` : 'No spend in this range', true)}
    </section>

    <section class="dash-card">
      <header class="dash-head dash-head-row">
        <div>
          <h2>Campaigns, ad sets and ads</h2>
          <p class="muted small">Click a campaign or ad set to open it. Click an ad to see everything about it.</p>
        </div>
        <p class="muted small mx-synced" title="${run ? esc(fmtLong(run.at)) : ''}">${run ? `Updated from Meta ${esc(rel(run.at))}` : 'Not synced yet'}</p>
      </header>
      ${tree.length ? treeTable(tree) : emptyState('No ads running now', 'Switch to All to see paused ads.')}
      <p class="muted small dash-foot">Spend, clicks and results come from Meta, by the day the ad was shown (US Central time). Results are what Meta counts for the goal each ad set is set to. Leads, show-ups, clients and revenue come from the CRM, by the day the lead came in, and are matched to an ad by the tags on its link (campaign, ad set and ad name). If an ad is renamed in Meta, new leads from it get the new name, so its older leads stay under the old name on the Dashboard.</p>
    </section>`;
}

function treeTable(tree) {
  if (!st.touched) tree.forEach(c => st.open.add(c.id));
  const resultCell = n => {
    const type = mainResultType(n.t);
    if (!type && !n.t.results) return dash;
    return `<span title="${esc(resultLabel(type))}">${num(n.t.results)}</span>`;
  };
  const row = (n, level) => {
    const open = st.open.has(n.id);
    const kids = n.kind !== 'ad' && n.children.length > 0;
    const attrs = n.kind === 'ad'
      ? ` data-ad="${esc(n.id)}" tabindex="0" title="See everything about this ad"`
      : kids ? ` data-toggle="${esc(n.id)}" tabindex="0" aria-expanded="${open}"` : '';
    const thumb = n.kind === 'ad'
      ? (n.image_url ? `<img class="mx-thumb" src="${esc(n.image_url)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '<span class="mx-thumb mx-thumb-empty"></span>')
      : '';
    const t = n.t, c = n.crm;
    return `<tr class="lvl-${level}${kids || n.kind === 'ad' ? ' expandable' : ''}"${attrs}>
      <td class="camp-name"><span class="camp-indent">${kids ? `<span class="chev${open ? ' open' : ''}">${icons.chevron}</span>` : '<span class="chev-space"></span>'}${thumb}<span class="camp-label" title="${esc(n.name)}">${esc(n.name || '(no name)')}</span>${level === 0 ? '' : `<span class="camp-kind">${level === 1 ? 'ad set' : esc(shortFormat(n.format))}</span>`}</span></td>
      <td>${statusPill(n.effective_status || n.status)}</td>
      <td class="num strong">${t.spend ? usd(t.spend) : dash}</td>
      <td class="num">${t.impressions ? num(t.impressions) : dash}</td>
      <td class="num">${t.link_clicks ? num(t.link_clicks) : dash}</td>
      <td class="num">${t.impressions ? pct(t.link_clicks, t.impressions, 2) : dash}</td>
      <td class="num">${t.link_clicks ? per(t.spend, t.link_clicks) : dash}</td>
      <td class="num">${resultCell(n)}</td>
      <td class="num">${t.results ? per(t.spend, t.results) : dash}</td>
      <td class="num strong">${c.n ? num(c.n) : dash}</td>
      <td class="num">${c.showed ? num(c.showed) : dash}</td>
      <td class="num">${c.clients ? num(c.clients) : dash}</td>
      <td class="num strong">${c.revenue ? usd0(c.revenue / 100) : dash}</td>
      <td class="num">${c.n && t.spend ? per(t.spend, c.n) : dash}</td>
      <td class="num">${t.spend > 0 && c.revenue ? `${(c.revenue / 100 / t.spend).toFixed(2)}x` : dash}</td>
    </tr>`;
  };
  let body = '';
  for (const c of tree) {
    body += row(c, 0);
    if (!st.open.has(c.id)) continue;
    for (const s of c.children) {
      body += row(s, 1);
      if (!st.open.has(s.id)) continue;
      for (const a of s.children) body += row(a, 2);
    }
  }
  const th = (label, title = '', numCol = true) => `<th${numCol ? ' class="num"' : ''}><span class="th"${title ? ` title="${esc(title)}"` : ''}>${esc(label)}</span></th>`;
  return `
    <div class="table-wrap camp-wrap">
      <table class="grid camp-table mx-table">
        <thead><tr>
          ${th('Campaign / ad set / ad', '', false)}
          ${th('Status', '', false)}
          ${th('Spend')}
          ${th('Impr.', 'Impressions: times the ad was shown')}
          ${th('Link clicks', 'Clicks that went to the landing page')}
          ${th('CTR', 'Link clicks ÷ impressions')}
          ${th('CPC', 'Spend ÷ link clicks')}
          ${th('Results', 'What Meta counts for the goal the ad set is set to. Hover a number to see which event.')}
          ${th('Per result', 'Spend ÷ results')}
          ${th('Leads', 'Leads in the CRM from this ad (booked a call or filled in the form)')}
          ${th('Showed', 'Leads who made their call')}
          ${th('Clients')}
          ${th('Revenue', 'Paid on Stripe, minus refunds')}
          ${th('Per lead', 'Spend ÷ CRM leads')}
          ${th('ROAS', 'Revenue ÷ spend')}
        </tr></thead>
        <tbody>${body}</tbody>
      </table>
    </div>`;
}

const shortFormat = f => (f ? f.split(' ')[0] : 'ad');

// ---------- one ad: everything about it ----------

function findAd(id) {
  for (const c of buildTreeAll()) for (const s of c.children) for (const a of s.children) if (a.id === id) return a;
  return null;
}
// The tree without the "Running now" filter, so an ad can always be opened.
function buildTreeAll() {
  const keepOnly = st.only;
  st.only = 'all';
  try { return buildTree(); } finally { st.only = keepOnly; }
}

function closeSheet() {
  st.sheetAd = null;
  document.getElementById('mx-sheet')?.remove();
  document.getElementById('mx-overlay')?.remove();
  document.body.classList.remove('no-scroll');
  document.removeEventListener('keydown', onSheetKey, true);
}
function onSheetKey(e) {
  if (e.key === 'Escape') { e.stopPropagation(); closeSheet(); }
}

async function openSheet(adId) {
  const a = findAd(adId);
  if (!a) { closeSheet(); return; }
  const first = !document.getElementById('mx-sheet');
  st.sheetAd = adId;
  if (first) {
    const overlay = document.createElement('div');
    overlay.className = 'drawer-overlay open';
    overlay.id = 'mx-overlay';
    overlay.addEventListener('click', closeSheet);
    const sheet = document.createElement('aside');
    sheet.className = 'drawer open mx-sheet';
    sheet.id = 'mx-sheet';
    sheet.setAttribute('role', 'dialog');
    sheet.setAttribute('aria-modal', 'true');
    sheet.setAttribute('aria-labelledby', 'mx-title');
    document.body.append(overlay, sheet);
    document.body.classList.add('no-scroll');
    document.addEventListener('keydown', onSheetKey, true);
  }
  const sheet = document.getElementById('mx-sheet');
  sheet.innerHTML = sheetHtml(a);
  sheet.querySelector('[data-close]').addEventListener('click', closeSheet);
  if (first) sheet.querySelector('[data-close]').focus();
  wireChart(sheet);
  try {
    const rows = await fetchMetaBreakdowns(adId, metaFrom(st.range));
    if (st.sheetAd !== adId || !sheet.isConnected) return;
    sheet.querySelector('#mx-splits').innerHTML = splitsHtml(rows);
  } catch (e) {
    const box = sheet.querySelector('#mx-splits');
    if (box) box.innerHTML = `<p class="muted">Could not load placements and age split: ${esc(e.message)}</p>`;
  }
}

function sheetHtml(a) {
  const s = a.adset || {};
  const c = a.campaign || {};
  const days = st.meta.daily.filter(d => d.ad_id === a.id);
  const t = a.t;
  const crm = a.crm;
  const rangeLabel = (RANGES.find(r => r.key === st.range) || RANGES[1]).label.toLowerCase();
  const type = mainResultType(t);
  const cc = s.custom_conversion_id ? (st.meta.conversions || []).find(x => x.id === s.custom_conversion_id) : null;

  // video, rankings and other actions over the range
  const video = days.reduce((v, d) => {
    if (!d.video) return v;
    for (const k of ['plays', 'thruplays', 'p25', 'p50', 'p75', 'p95', 'p100']) v[k] += Number(d.video[k]) || 0;
    v.watch += (Number(d.video.avg_watch_seconds) || 0) * (Number(d.video.plays) || 0);
    return v;
  }, { plays: 0, thruplays: 0, p25: 0, p50: 0, p75: 0, p95: 0, p100: 0, watch: 0 });
  const lastRank = key => { for (let i = days.length - 1; i >= 0; i--) { const v = days[i][key]; if (v && v !== 'UNKNOWN') return v; } return null; };
  const actions = {};
  for (const d of days) for (const x of d.actions || []) if (!NOISE.test(x.action_type)) actions[x.action_type] = (actions[x.action_type] || 0) + (Number(x.value) || 0);
  const conversions = {};
  for (const d of days) for (const x of d.conversions || []) conversions[x.action_type] = (conversions[x.action_type] || 0) + (Number(x.value) || 0);

  const leadsHref = leadsLink({ ...blankFilter(), ...(st.crm?.from && st.range !== 'all' ? { bookedFrom: st.crm.from } : {}), campaign: c.name, adset: s.name, ad: a.name });
  const v = a.variants || {};
  const warning = optimizationWarning(a, s, cc);
  const kvRow = (k, val) => (val ? `<dt>${esc(k)}</dt><dd>${val}</dd>` : '');
  const ext = (href, label) => `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;
  const stat = (label, value, sub = '') => `<div class="mx-stat"><span class="mx-stat-label">${esc(label)}</span><span class="mx-stat-value">${esc(value)}</span>${sub ? `<span class="mx-stat-sub">${esc(sub)}</span>` : ''}</div>`;
  const options = (label, list) => (list && list.length > 1 ? `<div class="mx-options"><span class="mx-stat-label">${esc(label)} (Meta rotates these)</span><ol>${list.map(x => `<li>${esc(x)}</li>`).join('')}</ol></div>` : '');

  return `
    <header class="drawer-head">
      <div class="drawer-title">
        <h2 id="mx-title">${esc(a.name || 'Ad')}</h2>
        <p class="muted small mx-path">${esc(c.name || 'Campaign')} › ${esc(s.name || 'Ad set')}</p>
      </div>
      ${statusPill(a.effective_status || a.status)}
      <button class="icon-btn" data-close aria-label="Close">${icons.close}</button>
    </header>
    <div class="drawer-body">
      ${warning ? `<div class="mx-warning" role="note"><strong>Worth checking</strong><span>${esc(warning)}</span></div>` : ''}

      <section class="status-card">
        <h3 class="mx-h">The ad</h3>
        <div class="mx-creative">
          ${a.image_url ? `<a class="mx-picture" href="${esc(a.preview_url || a.image_url)}" target="_blank" rel="noopener noreferrer" title="See the full ad"><img src="${esc(a.image_url)}" alt="Picture used in the ad${a.format && a.format.startsWith('Video') ? ' (video cover)' : ''}" referrerpolicy="no-referrer"></a>` : '<div class="mx-picture mx-thumb-empty">No picture</div>'}
          <dl class="kv mx-kv">
            ${kvRow('Format', esc(a.format || 'Unknown'))}
            ${kvRow('Button', esc(CTAS[a.cta_type] || words(a.cta_type)))}
            ${kvRow('Landing page', a.landing_url ? ext(a.landing_url, a.landing_url.replace(/^https?:\/\//, '')) : '')}
            ${kvRow('Tags on the link', a.url_tags ? `<code class="mx-code">${esc(a.url_tags)}</code>` : '<span class="dim">None, so leads from this ad cannot be matched</span>')}
            ${kvRow('Started', a.created_time ? esc(fmtLong(a.created_time)) : '')}
            ${kvRow('Links', [a.preview_url ? ext(a.preview_url, 'See the full ad') : '', a.instagram_url ? ext(a.instagram_url, 'Instagram post') : ''].filter(Boolean).join(' · '))}
          </dl>
        </div>
        ${a.title ? `<div><span class="mx-stat-label">Headline</span><p class="mx-text strong">${esc(a.title)}</p></div>` : ''}
        ${a.body ? `<div><span class="mx-stat-label">Primary text</span><p class="mx-text">${esc(a.body)}</p></div>` : ''}
        ${a.description ? `<div><span class="mx-stat-label">Description</span><p class="mx-text">${esc(a.description)}</p></div>` : ''}
        ${options('Headlines', v.titles)}
        ${options('Primary texts', v.bodies)}
        ${options('Descriptions', v.descriptions)}
        ${v.cards ? `<div class="mx-options"><span class="mx-stat-label">Carousel cards</span><ol>${v.cards.map(k => `<li>${esc(k.name || '')}${k.link ? ` · ${ext(k.link, 'link')}` : ''}</li>`).join('')}</ol></div>` : ''}
      </section>

      <section class="status-card">
        <h3 class="mx-h">Meta numbers, ${esc(rangeLabel)}</h3>
        ${t.days ? `
        <div class="mx-stats">
          ${stat('Spend', usd(t.spend), `${t.days} day${t.days === 1 ? '' : 's'} running`)}
          ${stat('Impressions', num(t.impressions), `${per(t.spend * 1000, t.impressions)} per 1,000`)}
          ${stat('Link clicks', num(t.link_clicks), `${pct(t.link_clicks, t.impressions, 2)} CTR · ${per(t.spend, t.link_clicks)} each`)}
          ${stat('All clicks', num(t.clicks), 'Includes likes, comments, profile')}
          ${stat('Landing page views', num(t.landing_page_views), `${pct(t.landing_page_views, t.link_clicks, 0)} of link clicks loaded the page`)}
          ${stat(resultLabel(type), num(t.results), `Results · ${per(t.spend, t.results)} each`)}
        </div>
        ${video.plays ? `
        <div class="mx-stats mx-stats-video">
          ${stat('3-second plays', num(video.plays), pct(video.plays, t.impressions, 0) + ' of impressions')}
          ${stat('Watched 25%', num(video.p25), pct(video.p25, video.plays, 0) + ' of plays')}
          ${stat('Watched 50%', num(video.p50), pct(video.p50, video.plays, 0))}
          ${stat('Watched 75%', num(video.p75), pct(video.p75, video.plays, 0))}
          ${stat('Watched to the end', num(video.p100), pct(video.p100, video.plays, 0))}
          ${stat('ThruPlays', num(video.thruplays), video.plays ? `Average watch ${(video.watch / video.plays).toFixed(1)}s` : '')}
        </div>` : ''}
        <dl class="kv">
          ${kvRow('Quality ranking', esc(words(lastRank('quality_ranking')) || 'Not enough data yet'))}
          ${kvRow('Engagement ranking', esc(words(lastRank('engagement_rate_ranking')) || 'Not enough data yet'))}
          ${kvRow('Conversion ranking', esc(words(lastRank('conversion_rate_ranking')) || 'Not enough data yet'))}
        </dl>
        ${dayChart(days)}` : `<p class="muted">This ad did not run in this date range.</p>`}
      </section>

      <section class="status-card">
        <h3 class="mx-h">In the CRM, ${esc(rangeLabel)}</h3>
        ${a.matched ? `
        <div class="mx-stats">
          ${stat('Leads', num(crm.n), `${per(t.spend, crm.n)} per lead`)}
          ${stat('Filled in the form', num(crm.applied))}
          ${stat('Showed up', num(crm.showed), `${per(t.spend, crm.showed)} per call that happened`)}
          ${stat('No-shows', num(crm.no_shows))}
          ${stat('Clients', num(crm.clients), `${per(t.spend, crm.clients)} per client`)}
          ${stat('Revenue', usd0(crm.revenue / 100), t.spend > 0 ? `${(crm.revenue / 100 / t.spend).toFixed(2)}x return on spend` : '')}
        </div>
        <p><a href="${esc(leadsHref)}">Open these leads</a></p>` : `<p class="muted">No leads in the CRM carry this ad's tags in this date range.${a.url_tags ? '' : ' The ad has no tags on its link, so its leads cannot be matched.'}</p>`}
      </section>

      <section class="status-card">
        <h3 class="mx-h">What Meta is told to get</h3>
        <dl class="kv">
          ${kvRow('Campaign goal', esc(OBJECTIVES[c.objective] || words(c.objective)))}
          ${kvRow('Ad set optimizes for', esc(GOALS[s.optimization_goal] || words(s.optimization_goal)))}
          ${kvRow('Conversion event', s.conversion_event ? esc(words(s.conversion_event)) + (cc ? `, through the custom conversion <strong>${esc(cc.name)}</strong>` : '') : '')}
          ${kvRow('Counts only when', cc ? esc(ruleText(cc.rule)) : '')}
          ${kvRow('Credit window', esc(attributionText(s.attribution_spec)))}
          ${kvRow('Budget', esc(budgetText(s) || budgetText(c) || 'Not set'))}
          ${kvRow('Bidding', esc(BIDS[s.bid_strategy || c.bid_strategy] || words(s.bid_strategy || c.bid_strategy)))}
          ${kvRow('Pays per', esc(words(s.billing_event)))}
        </dl>
        ${Object.keys(conversions).length ? `<div><span class="mx-stat-label">Conversions Meta saw</span><ul class="mx-list">${Object.entries(conversions).sort((x, y) => y[1] - x[1]).map(([k, n]) => `<li><span>${esc(actionLabel(k))}</span><span class="num">${num(n)}</span></li>`).join('')}</ul></div>` : ''}
      </section>

      <section class="status-card">
        <h3 class="mx-h">Audience</h3>
        <p class="mx-text">${esc(s.audience_summary || 'Not known')}</p>
        ${s.targeting ? `<details class="mx-raw"><summary>Full targeting from Meta</summary><pre>${esc(JSON.stringify(s.targeting, null, 2))}</pre></details>` : ''}
      </section>

      <section class="status-card" id="mx-splits"><h3 class="mx-h">Placements, age and gender</h3><p class="muted">Loading…</p></section>

      ${Object.keys(actions).length ? `
      <section class="status-card">
        <h3 class="mx-h">Everything people did</h3>
        <ul class="mx-list">${Object.entries(actions).sort((x, y) => y[1] - x[1]).map(([k, n]) => `<li><span>${esc(actionLabel(k))}</span><span class="num">${num(n)}</span></li>`).join('')}</ul>
      </section>` : ''}

      <p class="muted small">Ad ${esc(a.id)} · ad set ${esc(s.id || '')} · campaign ${esc(c.id || '')}${a.synced_at ? ` · updated from Meta ${esc(rel(a.synced_at))}` : ''}</p>
    </div>`;
}

// Flags an ad set that optimizes on a custom conversion which, by its own rule, can't count this ad's leads.
function optimizationWarning(a, s, cc) {
  if (!cc || !cc.rule) return '';
  const want = String(cc.rule).match(/"utm_content"\s*:\s*\{\s*"i?_?contains"\s*:\s*"([^"]+)"/);
  if (!want) return '';
  // The landing page itself can carry the word (e.g. /executive-coaching), which some setups count.
  if (String(a.landing_url || '').toLowerCase().includes(want[1].toLowerCase())) return '';
  const tags = String(a.url_tags || '');
  const fixed = tags.match(/utm_content=([^&]+)/);
  const value = !fixed ? '' : fixed[1] === '{{ad.name}}' ? a.name : decodeURIComponent(fixed[1]);
  if (!value || value.toLowerCase().includes(want[1].toLowerCase())) return '';
  return `This ad set optimizes for "${cc.name}", which only counts a ${words(cc.custom_event_type || 'conversion').toLowerCase()} when utm_content contains "${want[1]}". This ad tags its link with utm_content "${value}", so Meta may never count a result for it and has nothing to learn from.`;
}

// Spend per day, one bar per day across the range. Hover or tap a bar for the numbers; a table sits underneath.
function dayChart(days) {
  if (!days.length) return '';
  const byDate = new Map(days.map(d => [d.date, d]));
  const startYmd = metaFrom(st.range) || days[0].date;
  const endYmd = ymdIn(new Date());
  const points = [];
  for (let d = new Date(startYmd + 'T12:00:00Z'); ymdIn(d, 'UTC') <= endYmd; d = new Date(d.getTime() + 86400000)) {
    const key = ymdIn(d, 'UTC');
    const row = byDate.get(key);
    points.push({ t: key, v: row ? Number(row.spend) || 0 : 0, row });
    if (points.length > 400) break;
  }
  const max = Math.max(...points.map(p => p.v), 0);
  const step = max <= 0 ? 1 : [1, 2, 5, 10, 20, 25, 50, 100, 200, 500].find(s => s * 4 >= max) || Math.ceil(max / 4);
  const top = Math.max(step, Math.ceil(max / step) * step);
  const ticks = [];
  for (let x = 0; x <= top + 1e-9; x += step) ticks.push(x);
  const every = Math.max(1, Math.ceil(points.length / 7));
  st.chartPoints = points.map(p => ({ t: p.t, v: p.v, i: p.row?.impressions || 0, c: p.row?.link_clicks || 0, r: p.row?.results ?? null }));
  return `
    <div class="mx-chart">
      <span class="mx-stat-label">Spend per day</span>
      <div class="trend">
        <div class="trend-y" aria-hidden="true">${ticks.slice().reverse().map(x => `<span>${usd0(x)}</span>`).join('')}</div>
        <div class="trend-plot">
          <div class="trend-grid" aria-hidden="true">${ticks.map(() => '<span></span>').join('')}</div>
          <div class="trend-bars" role="img" aria-label="Spend per day, highest ${usd(max)}">
            ${points.map((p, i) => `<div class="trend-col" data-i="${i}" tabindex="${p.v ? 0 : -1}"><span class="trend-bar${p.v ? '' : ' zero'}" style="height:${(p.v / top) * 100}%"></span></div>`).join('')}
          </div>
          <div class="trend-x" aria-hidden="true">${points.map((p, i) => `<span>${i % every === 0 ? esc(dayLabel(p.t)) : ''}</span>`).join('')}</div>
          <div class="trend-tip" hidden></div>
        </div>
      </div>
      <details class="dash-table-toggle">
        <summary>Show as a table</summary>
        <table class="mini-table"><thead><tr><th>Day</th><th class="num">Spend</th><th class="num">Impr.</th><th class="num">Link clicks</th><th class="num">Results</th></tr></thead>
          <tbody>${days.map(d => `<tr><td>${esc(dayLabel(d.date, true))}</td><td class="num">${usd(d.spend)}</td><td class="num">${num(d.impressions)}</td><td class="num">${num(d.link_clicks)}</td><td class="num">${d.results == null ? '–' : num(d.results)}</td></tr>`).join('')}</tbody>
        </table>
      </details>
    </div>`;
}

function wireChart(scope) {
  const bars = scope.querySelector('.mx-chart .trend-bars');
  const tip = scope.querySelector('.mx-chart .trend-tip');
  const points = st.chartPoints || [];
  if (!bars || !tip) return;
  const show = col => {
    const p = points[Number(col.dataset.i)];
    if (!p) return;
    bars.querySelectorAll('.trend-col.hover').forEach(x => x.classList.remove('hover'));
    col.classList.add('hover');
    tip.innerHTML = `<strong>${esc(usd(p.v))}</strong><span>${esc(dayLabel(p.t, true))}</span><span>${num(p.i)} impressions · ${num(p.c)} link clicks${p.r != null ? ` · ${num(p.r)} results` : ''}</span>`;
    tip.hidden = false;
    const plot = tip.parentElement.getBoundingClientRect();
    const r = col.getBoundingClientRect();
    tip.style.left = `${Math.min(Math.max(r.left - plot.left + r.width / 2, 90), plot.width - 90)}px`;
  };
  const hide = () => { tip.hidden = true; bars.querySelectorAll('.trend-col.hover').forEach(x => x.classList.remove('hover')); };
  bars.addEventListener('mouseover', e => { const col = e.target.closest('.trend-col'); if (col) show(col); });
  bars.addEventListener('focusin', e => { const col = e.target.closest('.trend-col'); if (col) show(col); });
  bars.addEventListener('mouseleave', hide);
  bars.addEventListener('focusout', hide);
}

// Placement and age/gender tables for the opened ad.
function splitsHtml(rows) {
  const head = '<h3 class="mx-h">Placements, age and gender</h3>';
  if (!rows.length) return `${head}<p class="muted">No split for this date range.</p>`;
  const group = (kind, keyOf) => {
    const map = new Map();
    for (const r of rows.filter(x => x.kind === kind)) {
      const k = keyOf(r);
      const g = map.get(k) || map.set(k, { k, spend: 0, impressions: 0, link_clicks: 0, lpv: 0 }).get(k);
      g.spend += Number(r.spend) || 0;
      g.impressions += r.impressions || 0;
      g.link_clicks += r.link_clicks || 0;
      g.lpv += (r.actions || []).filter(x => x.action_type === 'landing_page_view').reduce((s, x) => s + (Number(x.value) || 0), 0);
    }
    return [...map.values()].filter(g => g.spend > 0 || g.impressions > 0).sort((a, b) => b.spend - a.spend);
  };
  const table = (title, list) => {
    const total = list.reduce((s, g) => s + g.spend, 0);
    return `
      <div class="mx-split">
        <span class="mx-stat-label">${esc(title)}</span>
        <table class="mini-table mx-mini"><thead><tr><th></th><th class="num">Spend</th><th class="num">Share</th><th class="num">Impr.</th><th class="num">Link clicks</th><th class="num">CTR</th><th class="num">Page views</th></tr></thead>
          <tbody>${list.map(g => `<tr><td>${esc(g.k)}</td><td class="num">${usd(g.spend)}</td><td class="num">${pct(g.spend, total, 0)}</td><td class="num">${num(g.impressions)}</td><td class="num">${num(g.link_clicks)}</td><td class="num">${pct(g.link_clicks, g.impressions, 2)}</td><td class="num">${num(g.lpv)}</td></tr>`).join('')}</tbody>
        </table>
      </div>`;
  };
  const placements = group('placement', r => `${place(r.k1)} · ${place(r.k2)}`);
  const ages = group('age_gender', r => r.k1);
  const genders = group('age_gender', r => words(r.k2));
  return `${head}${table('Where it was shown', placements)}${table('Age', ages.sort((a, b) => String(a.k).localeCompare(String(b.k))))}${table('Gender', genders)}`;
}

// ---------- export ----------

function exportCsv() {
  if (!st.meta) return;
  const rows = [];
  for (const c of buildTree()) for (const s of c.children) for (const a of s.children) rows.push(a);
  if (!rows.length) { toast('No ads to export'); return; }
  const label = (RANGES.find(r => r.key === st.range) || RANGES[1]).label.toLowerCase().replace(/\s+/g, '-');
  const n2 = v => (v == null || !isFinite(v) ? '' : Number(v).toFixed(2));
  downloadCsv(`meta-ads-detail-${label}`, [
    ['Campaign', a => a.campaign?.name || ''], ['Ad set', a => a.adset?.name || ''], ['Ad', a => a.name], ['Ad ID', a => a.id],
    ['Status', a => (STATUS[a.effective_status] || [a.effective_status])[0]], ['Format', a => a.format || ''],
    ['Headline', a => a.title || ''], ['Button', a => CTAS[a.cta_type] || words(a.cta_type)], ['Landing page', a => a.landing_url || ''],
    ['Optimizes for', a => GOALS[a.adset?.optimization_goal] || words(a.adset?.optimization_goal)],
    ['Conversion event', a => [words(a.adset?.conversion_event), a.adset?.custom_conversion_id ? conversionName(a.adset.custom_conversion_id) : ''].filter(Boolean).join(' / ')],
    ['Audience', a => (a.adset?.audience_summary || '').replace(/\n/g, ' | ')],
    ['Spend (USD)', a => n2(a.t.spend)], ['Impressions', a => a.t.impressions], ['Link clicks', a => a.t.link_clicks],
    ['CTR %', a => (a.t.impressions ? n2((a.t.link_clicks / a.t.impressions) * 100) : '')], ['CPC (USD)', a => (a.t.link_clicks ? n2(a.t.spend / a.t.link_clicks) : '')],
    ['Landing page views', a => a.t.landing_page_views], ['Results', a => a.t.results], ['Result type', a => resultLabel(mainResultType(a.t))],
    ['Cost per result (USD)', a => (a.t.results ? n2(a.t.spend / a.t.results) : '')],
    ['CRM leads', a => a.crm.n], ['Showed up', a => a.crm.showed], ['Clients', a => a.crm.clients], ['Revenue (USD)', a => n2(a.crm.revenue / 100)],
    ['Cost per lead (USD)', a => (a.crm.n ? n2(a.t.spend / a.crm.n) : '')], ['ROAS', a => (a.t.spend > 0 ? n2(a.crm.revenue / 100 / a.t.spend) : '')]
  ], rows);
  toast(`Exported ${rows.length} ads`);
}
