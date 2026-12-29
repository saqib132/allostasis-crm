// Calendar: every Calendly meeting on a month, week or list view, so you can see when the calendar is booked.
// Times show in Justin's time (Central) by default, with a switch to the viewer's own time zone.
import { fetchMeetings } from '../api.js';
import { esc, toast, emptyState, displayName, rescheduledTag, icons } from '../ui.js';
import { openDrawer } from '../drawer.js';

const JUSTIN_TZ = 'America/Chicago';
const MY_TZ = Intl.DateTimeFormat().resolvedOptions().timeZone || JUSTIN_TZ;
const VIEWS = { month: 'Month', week: 'Week', list: 'Upcoming' };
const HOUR_PX = 44;
const DAY_MS = 86400000;

const saved = k => { try { return localStorage.getItem(k); } catch { return null; } };
const save = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };

const st = {
  view: VIEWS[saved('crm.cal.view')] ? saved('crm.cal.view') : (window.innerWidth < 760 ? 'list' : 'month'),
  tz: saved('crm.cal.tz') === 'mine' ? MY_TZ : JUSTIN_TZ,
  showCanceled: saved('crm.cal.canceled') === '1',
  anchor: null // the day the view is built around, as a UTC-midnight Date standing for a calendar day
};
let root = null;
let token = 0;
let byUri = new Map();
const $ = sel => root.querySelector(sel);

// ---------- dates in a chosen time zone ----------
// A "day" here is a plain calendar date held as UTC midnight, so adding days never trips over daylight saving.

const fmtCache = new Map();
function fmt(opts) {
  const key = JSON.stringify(opts);
  if (!fmtCache.has(key)) fmtCache.set(key, new Intl.DateTimeFormat('en-US', opts));
  return fmtCache.get(key);
}
function partsIn(ts, tz = st.tz) {
  const o = {};
  for (const p of fmt({ timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ts))) o[p.type] = p.value;
  return { key: `${o.year}-${o.month}-${o.day}`, h: +o.hour, min: +o.minute };
}
const dayOf = key => new Date(key + 'T00:00:00Z');
const keyOf = day => day.toISOString().slice(0, 10);
const addDays = (day, n) => new Date(day.getTime() + n * DAY_MS);
const todayKey = () => partsIn(Date.now()).key;
const dayLabel = (day, opts) => fmt({ timeZone: 'UTC', ...opts }).format(day);
const timeText = ts => fmt({ timeZone: st.tz, hour: 'numeric', minute: '2-digit' }).format(new Date(ts));
const shortTime = ts => timeText(ts).replace(':00', '').replace(' AM', 'a').replace(' PM', 'p');
const tzName = (tz = st.tz) => (fmt({ timeZone: tz, timeZoneName: 'short' }).formatToParts(new Date()).find(p => p.type === 'timeZoneName') || {}).value || tz;

// ---------- what each meeting is ----------

// upcoming, showed, noshow, past (no answer yet), canceled, moved (rescheduled away from this time)
function kindOf(m) {
  if (m.invitee_status === 'canceled') return m.rescheduled ? 'moved' : 'canceled';
  if (m.moved_by_hand_at) return 'moved'; // still active in Calendly, but the call was moved by hand in the CRM
  const start = new Date(m.start_time).getTime();
  if (new Date(m.end_time || m.start_time).getTime() > Date.now()) return 'upcoming'; // includes a call happening right now
  const l = m.lead;
  if (m.no_show) return 'noshow';
  if (!l) return 'past';
  const t = ts => (ts ? new Date(ts).getTime() : 0);
  // The lead's latest call: their stage and showed / no-show marks decide it, however long after the call they were set.
  if (l.meeting_start_time && t(l.meeting_start_time) === start) {
    const showed = t(l.showed_at) >= start - 3600000 ? t(l.showed_at) : 0;
    const missed = t(l.no_show_at) >= start - 3600000 ? t(l.no_show_at) : 0;
    if (showed || missed) return showed >= missed ? 'showed' : 'noshow';
    if (['attended', 'client'].includes(l.status)) return 'showed';
    if (l.status === 'no_show') return 'noshow';
    return 'past';
  }
  // An older call (they have booked again since): only marks set within a week of it count.
  const within = ts => t(ts) >= start - 3600000 && t(ts) <= start + 7 * DAY_MS;
  if (within(l.no_show_at)) return 'noshow';
  if (within(l.showed_at)) return 'showed';
  return 'past';
}
const KIND_LABEL = { upcoming: 'Upcoming', showed: 'Showed up', noshow: 'No-show', past: 'Waiting on showed-up answer', canceled: 'Canceled', moved: 'Moved to a new time' };

const who = m => (m.lead ? displayName(m.lead) : (m.name || m.email || 'Unknown'));
const minutes = m => Math.max(5, Math.round((new Date(m.end_time || m.start_time) - new Date(m.start_time)) / 60000) || 15);
const safeUrl = u => (/^https:\/\/[^\s"'<>]+$/i.test(u || '') ? u : '');

function tip(m) {
  const lines = [`${who(m)}`, `${timeText(m.start_time)} ${tzName()} (${minutes(m)} min)`, m.event_type_name || '', KIND_LABEL[kindOf(m)]];
  if (m.lead?.reschedule_count) lines.push(`Rescheduled ${m.lead.reschedule_count === 1 ? 'once' : m.lead.reschedule_count + ' times'}`);
  if (m.cancel_reason) lines.push(`Reason: ${m.cancel_reason}`);
  if (m.by_hand) lines.push('Set by hand in the CRM (not in Calendly)');
  if (m.moved_by_hand_at && m.moved_to) lines.push(`Moved by hand to ${fmt({ timeZone: st.tz, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(m.moved_to))}`);
  return lines.filter(Boolean).join('\n');
}

// ---------- mount ----------

export function mount(el) {
  root = el;
  st.anchor = dayOf(todayKey());
  el.innerHTML = `
    <div class="toolbar cal-toolbar">
      <div class="cal-nav">
        <button class="btn btn-secondary btn-sm" data-go="today">Today</button>
        <button class="icon-btn" data-go="-1" aria-label="Previous"><span class="flip">${icons.chevron}</span></button>
        <button class="icon-btn" data-go="1" aria-label="Next">${icons.chevron}</button>
        <h2 class="cal-title" id="cal-title"></h2>
      </div>
      <div class="cal-controls">
        <div class="chips cal-views" role="tablist">${Object.entries(VIEWS).map(([k, t]) => `<button class="chip" role="tab" data-view="${k}">${t}</button>`).join('')}</div>
        ${MY_TZ !== JUSTIN_TZ ? `
        <label class="cal-tz"><span class="dim small">Times in</span>
          <select id="cal-tz">
            <option value="justin">Justin's time (${esc(tzName(JUSTIN_TZ))})</option>
            <option value="mine">My time (${esc(tzName(MY_TZ))})</option>
          </select></label>` : ''}
        <label class="cal-check"><input type="checkbox" id="cal-canceled"> <span class="small">Show canceled</span></label>
      </div>
    </div>
    <div class="cal-summary" id="cal-summary"></div>
    <div id="cal-body"><div class="cal-loading"><span class="spinner"></span></div></div>
    <div class="cal-legend">
      <span><i class="ev-swatch ev-upcoming"></i>Upcoming</span>
      <span><i class="ev-swatch ev-showed"></i>Showed up</span>
      <span><i class="ev-swatch ev-noshow"></i>No-show</span>
      <span><i class="ev-swatch ev-past"></i>Past, no answer yet</span>
      <span><i class="ev-swatch ev-canceled"></i>Canceled or moved</span>
    </div>`;

  if ($('#cal-tz')) {
    $('#cal-tz').value = st.tz === JUSTIN_TZ ? 'justin' : 'mine';
    $('#cal-tz').addEventListener('change', e => {
      st.tz = e.target.value === 'mine' ? MY_TZ : JUSTIN_TZ;
      save('crm.cal.tz', e.target.value);
      load();
    });
  }
  $('#cal-canceled').checked = st.showCanceled;
  $('#cal-canceled').addEventListener('change', e => { st.showCanceled = e.target.checked; save('crm.cal.canceled', st.showCanceled ? '1' : '0'); load(); });

  el.addEventListener('click', e => {
    const go = e.target.closest('[data-go]');
    if (go) { move(go.dataset.go); return; }
    const v = e.target.closest('[data-view]');
    if (v) { setView(v.dataset.view); return; }
    const day = e.target.closest('[data-day]');
    if (day) { st.anchor = dayOf(day.dataset.day); setView('week'); return; }
    const ev = e.target.closest('[data-meeting]');
    if (ev) {
      const m = byUri.get(ev.dataset.meeting);
      if (m?.lead?.id) openDrawer(m.lead.id);
      else toast('This meeting is not linked to a lead in the CRM.');
    }
  });
  load();
}

export function refresh() {
  if (root?.isConnected) load();
}

function setView(view) {
  st.view = view;
  save('crm.cal.view', view);
  load();
}

function move(dir) {
  if (dir === 'today') st.anchor = dayOf(todayKey());
  else if (st.view === 'month') {
    const a = st.anchor;
    st.anchor = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth() + Number(dir), 1));
  } else st.anchor = addDays(st.anchor, 7 * Number(dir));
  load();
}

// The days on screen for the current view.
function visibleDays() {
  const a = st.anchor;
  if (st.view === 'week') {
    const start = addDays(a, -a.getUTCDay());
    return Array.from({ length: 7 }, (_, i) => addDays(start, i));
  }
  const first = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth(), 1));
  const daysInMonth = new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth() + 1, 0)).getUTCDate();
  const weeks = Math.ceil((first.getUTCDay() + daysInMonth) / 7);
  const start = addDays(first, -first.getUTCDay());
  return Array.from({ length: weeks * 7 }, (_, i) => addDays(start, i));
}

async function load() {
  const mine = ++token;
  root.querySelectorAll('[data-view]').forEach(b => {
    b.classList.toggle('active', b.dataset.view === st.view);
    b.setAttribute('aria-selected', String(b.dataset.view === st.view));
  });
  root.querySelectorAll('[data-go]').forEach(b => { b.disabled = st.view === 'list'; });

  const days = st.view === 'list' ? [] : visibleDays();
  // Ask for a day either side, then sort into days by the chosen time zone.
  const range = days.length ? { from: addDays(days[0], -1).toISOString(), to: addDays(days[days.length - 1], 2).toISOString() } : null;
  const nowIso = new Date(Date.now() - 2 * 3600000).toISOString(); // a call that started under 2 hours ago still counts as "now"
  try {
    const [upcoming, inRange] = await Promise.all([
      fetchMeetings({ from: nowIso }),
      range ? fetchMeetings(range) : Promise.resolve(null)
    ]);
    if (mine !== token || !root?.isConnected) return;
    byUri = new Map([...upcoming, ...(inRange || [])].map(m => [m.invitee_uri, m]));
    const gone = m => m.invitee_status === 'canceled' || !!m.moved_by_hand_at;
    renderSummary(upcoming.filter(m => !gone(m)));
    const shown = list => list.filter(m => st.showCanceled || !gone(m));
    if (st.view === 'month') renderMonth(days, shown(inRange));
    else if (st.view === 'week') renderWeek(days, shown(inRange));
    else renderList(shown(upcoming).filter(m => new Date(m.end_time || m.start_time) > new Date()));
  } catch (e) {
    if (mine !== token) return;
    $('#cal-body').innerHTML = emptyState('Could not load the calendar', e.message);
  }
}

// ---------- summary ----------

function renderSummary(active) {
  const now = Date.now();
  const future = active.filter(m => new Date(m.start_time).getTime() > now);
  const next = future[0];
  const inDays = n => future.filter(m => new Date(m.start_time).getTime() < now + n * DAY_MS).length;
  const tile = (label, value, sub = '') => `<div class="stat"><div class="stat-label">${esc(label)}</div><div class="stat-value">${value}</div>${sub ? `<div class="stat-sub">${sub}</div>` : ''}</div>`;
  $('#cal-summary').innerHTML = `<div class="stats cal-stats">
    ${tile('Next call', next ? esc(`${dayLabel(dayOf(partsIn(next.start_time).key), { weekday: 'short', month: 'short', day: 'numeric' })}, ${timeText(next.start_time)}`) : 'None booked',
      next ? `<button class="link" data-meeting="${esc(next.invitee_uri)}">${esc(who(next))}</button> · ${esc(tzName())}` : '')}
    ${tile('Next 7 days', String(inDays(7)), inDays(7) === 1 ? 'call booked' : 'calls booked')}
    ${tile('Next 30 days', String(inDays(30)), inDays(30) === 1 ? 'call booked' : 'calls booked')}
    ${tile('All upcoming', String(future.length), future.length ? `last one ${esc(dayLabel(dayOf(partsIn(future[future.length - 1].start_time).key), { month: 'short', day: 'numeric' }))}` : '')}
  </div>`;
}

// ---------- month ----------

function byDay(list) {
  const map = new Map();
  for (const m of list) {
    const k = partsIn(m.start_time).key;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(m);
  }
  return map;
}

function renderMonth(days, list) {
  const a = st.anchor;
  $('#cal-title').textContent = dayLabel(a, { month: 'long', year: 'numeric' });
  const map = byDay(list);
  const today = todayKey();
  const month = a.getUTCMonth();
  const MAX = 3;
  const inMonth = list.filter(m => dayOf(partsIn(m.start_time).key).getUTCMonth() === month && m.invitee_status !== 'canceled').length;
  $('#cal-title').textContent += ` · ${inMonth} ${inMonth === 1 ? 'call' : 'calls'}`;

  $('#cal-body').innerHTML = `
    <div class="cal-month" role="grid">
      ${days.slice(0, 7).map(d => `<div class="cal-dow" role="columnheader">${dayLabel(d, { weekday: 'short' })}</div>`).join('')}
      ${days.map(d => {
        const k = keyOf(d);
        const evs = map.get(k) || [];
        const cls = ['cal-day', d.getUTCMonth() !== month ? 'out' : '', k === today ? 'today' : '', k < today ? 'before' : ''].filter(Boolean).join(' ');
        return `<div class="${cls}" role="gridcell">
          <button class="cal-date" data-day="${k}" title="Open this week">${d.getUTCDate()}</button>
          ${evs.length ? `<span class="cal-count" aria-hidden="true">${evs.length}</span>` : ''}
          <div class="cal-evs">
            ${evs.slice(0, MAX).map(m => `<button class="ev ev-${kindOf(m)}" data-meeting="${esc(m.invitee_uri)}" title="${esc(tip(m))}"><span class="ev-time">${esc(shortTime(m.start_time))}</span> <span class="ev-name">${esc(who(m))}</span></button>`).join('')}
            ${evs.length > MAX ? `<button class="ev-more" data-day="${k}">+${evs.length - MAX} more</button>` : ''}
          </div>
        </div>`;
      }).join('')}
    </div>`;
}

// ---------- week ----------

function renderWeek(days, list) {
  const first = days[0], last = days[6];
  const sameMonth = first.getUTCMonth() === last.getUTCMonth();
  $('#cal-title').textContent = `${dayLabel(first, { month: 'short', day: 'numeric' })} to ${dayLabel(last, sameMonth ? { day: 'numeric' } : { month: 'short', day: 'numeric' })}, ${dayLabel(last, { year: 'numeric' })}`;
  const map = byDay(list);
  const today = todayKey();

  // Show 8am to 8pm, stretched if a call falls outside that.
  let startH = 8, endH = 20;
  for (const m of list) {
    if (!days.some(d => keyOf(d) === partsIn(m.start_time).key)) continue;
    const s = partsIn(m.start_time);
    startH = Math.min(startH, s.h);
    endH = Math.max(endH, Math.min(24, s.h + Math.ceil((s.min + minutes(m)) / 60)));
  }
  const hours = Array.from({ length: endH - startH }, (_, i) => startH + i);
  const hourLabel = h => fmt({ timeZone: 'UTC', hour: 'numeric' }).format(new Date(Date.UTC(2000, 0, 1, h)));
  const now = partsIn(Date.now());

  const column = d => {
    const k = keyOf(d);
    const evs = (map.get(k) || []).slice().sort((x, y) => x.start_time.localeCompare(y.start_time));
    // Side by side when two calls overlap.
    const lanes = [];
    const placed = evs.map(m => {
      const s = partsIn(m.start_time);
      const top = (s.h + s.min / 60 - startH) * HOUR_PX;
      const end = top + (minutes(m) / 60) * HOUR_PX;
      let lane = lanes.findIndex(e => e <= top);
      if (lane === -1) { lane = lanes.length; lanes.push(end); } else lanes[lane] = end;
      return { m, top, height: Math.max(end - top, 24), lane };
    });
    const n = Math.max(1, lanes.length);
    const nowLine = k === now.key && now.h >= startH && now.h < endH
      ? `<div class="cal-now" style="top:${((now.h + now.min / 60 - startH) * HOUR_PX).toFixed(1)}px"></div>` : '';
    return `<div class="cal-wcol${k === today ? ' today' : ''}${k < today ? ' before' : ''}">
      ${hours.map(() => '<div class="cal-slot"></div>').join('')}
      ${nowLine}
      ${placed.map(p => `<button class="ev ev-block ev-${kindOf(p.m)}" data-meeting="${esc(p.m.invitee_uri)}" title="${esc(tip(p.m))}"
          style="top:${p.top.toFixed(1)}px;height:${p.height.toFixed(1)}px;left:calc(${(p.lane * 100 / n).toFixed(3)}% + 2px);width:calc(${(100 / n).toFixed(3)}% - 4px)">
          <span class="ev-time">${esc(shortTime(p.m.start_time))}</span> <span class="ev-name">${esc(who(p.m))}</span></button>`).join('')}
    </div>`;
  };

  $('#cal-body').innerHTML = `
    <div class="cal-week-wrap">
      <div class="cal-week">
        <div class="cal-whead cal-gutter"><span class="dim small">${esc(tzName())}</span></div>
        ${days.map(d => `<div class="cal-whead${keyOf(d) === today ? ' today' : ''}"><span class="dim small">${dayLabel(d, { weekday: 'short' })}</span><strong>${d.getUTCDate()}</strong></div>`).join('')}
        <div class="cal-gutter cal-hours">${hours.map(h => `<div class="cal-hour">${hourLabel(h)}</div>`).join('')}</div>
        ${days.map(column).join('')}
      </div>
    </div>`;
  if (!list.some(m => days.some(d => keyOf(d) === partsIn(m.start_time).key))) {
    $('#cal-body').insertAdjacentHTML('beforeend', '<p class="muted small cal-none">No calls booked this week.</p>');
  }
}

// ---------- upcoming list ----------

function renderList(list) {
  $('#cal-title').textContent = 'Upcoming calls';
  if (!list.length) {
    $('#cal-body').innerHTML = emptyState('No upcoming calls', 'New Calendly bookings show up here on their own.');
    return;
  }
  const map = byDay(list);
  const today = todayKey();
  const tomorrow = keyOf(addDays(dayOf(today), 1));
  $('#cal-body').innerHTML = `<div class="cal-list">${[...map.entries()].map(([k, evs]) => `
    <section class="cal-lday">
      <h3>${k === today ? 'Today · ' : k === tomorrow ? 'Tomorrow · ' : ''}${esc(dayLabel(dayOf(k), { weekday: 'long', month: 'short', day: 'numeric' }))}</h3>
      ${evs.map(m => {
        const kind = kindOf(m);
        const join = kind === 'upcoming' ? safeUrl(m.join_url) : '';
        return `<div class="cal-item ev-${kind}">
          <div class="cal-item-time"><strong>${esc(timeText(m.start_time))}</strong><span class="dim small">${minutes(m)} min · ${esc(tzName())}</span></div>
          <div class="cal-item-main">
            <button class="cal-item-name" data-meeting="${esc(m.invitee_uri)}">${esc(who(m))}</button>
            <div class="dim small">${esc(m.lead?.email || m.email || '')}${m.event_type_name ? ` · ${esc(m.event_type_name)}` : ''}</div>
            <div class="cal-item-tags">
              ${kind !== 'upcoming' ? `<span class="tag">${esc(KIND_LABEL[kind])}</span>` : ''}
              ${m.by_hand ? '<span class="tag" title="Call time set by hand in the CRM, not booked in Calendly">Set by hand</span>' : ''}
              ${m.lead ? rescheduledTag(m.lead) : ''}
              ${m.booked_at ? `<span class="dim small">Booked ${esc(dayLabel(dayOf(partsIn(m.booked_at).key), { month: 'short', day: 'numeric' }))}</span>` : ''}
            </div>
          </div>
          ${join ? `<a class="btn btn-secondary btn-sm" href="${esc(join)}" target="_blank" rel="noopener noreferrer">Join Zoom</a>` : ''}
        </div>`;
      }).join('')}
    </section>`).join('')}</div>`;
}
