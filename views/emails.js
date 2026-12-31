// Sequences: every stage can have as many email sequences as you like.
// Left: the list, grouped by stage. Right: the chosen sequence's settings and its emails.
import {
  seqStore, loadSequences, createSequence, updateSequence, deleteSequence, countOnSequence,
  fetchSteps, saveStep, addStep, deleteStep, fetchSequenceStats
} from '../api.js';
import { esc, toast, confirmModal, STATUS, stageLabel, pill } from '../ui.js';
import { openDrawer } from '../drawer.js';
import { STAGE_ORDER } from '../actions.js';
import { fillTemplate, startsThread, subjectFor, threadSubjectAfter, beforeText, REMINDER_SAMPLE, PLACEHOLDERS, REMINDER_PLACEHOLDERS } from '../templates.js';
import { DEFAULT_BOOKING_LINK } from '../config.js';

const MAX_STEPS = 30;
// "Before the call" reminders only exist for the Upcoming stage (database rule too).
const REMINDER_STAGE = 'booked';
const isReminders = s => s?.timing === 'before_call';
const REMINDER_BODY = 'Hi {{first_name}},\n\nJust a reminder that our call is on {{call_time}}.\n\nJoin here: {{join_link}}\n\nIf that time no longer works, you can pick a new one here: {{reschedule_link}}\n\nJustin';
const st = { seqId: null, steps: [], current: null, draft: null, settings: null, onIt: 0, view: 'emails', range: 'all', stats: null, showPeople: false };
let root = null;
const $ = sel => root.querySelector(sel);

export async function mount(el) {
  root = el;
  el.innerHTML = '<div class="feed-loading"><span class="spinner"></span></div>';
  try {
    if (!seqStore.loaded) await loadSequences();
  } catch (e) {
    el.innerHTML = '';
    toast('Could not load sequences: ' + e.message);
    return;
  }
  if (!root.isConnected) return;
  el.innerHTML = `
    <div class="seq-page">
      <nav class="seq-nav panel" id="seq-nav" aria-label="Sequences"></nav>
      <div class="seq-main" id="seq-main"></div>
    </div>`;
  $('#seq-nav').addEventListener('click', onNavClick);
  renderNav();
  const keep = seqStore.byId.has(st.seqId) ? st.seqId : seqStore.list[0]?.id;
  if (keep) await openSequence(keep, { keepStep: keep === st.seqId });
  else renderEmpty();
}

// Called when something changed elsewhere (another tab, n8n). Never wipes what you're typing.
export function refresh() {
  if (!root?.isConnected || !$('#seq-nav')) return;
  renderNav();
  if (st.view === 'analytics' && st.seqId) loadResults();
  if (st.seqId && !seqStore.byId.has(st.seqId)) {
    st.seqId = null;
    const first = seqStore.list[0]?.id;
    if (first) openSequence(first); else renderEmpty();
  }
}

export function hasUnsaved() {
  return isStepDirty() || isSettingsDirty();
}

// ---------- the list ----------

function renderNav() {
  const groups = STAGE_ORDER.map(stage => {
    const items = seqStore.list.filter(s => s.stage === stage);
    return `
      <div class="seq-group">
        <div class="seq-group-head">
          <span>${esc(stageLabel(stage))}</span>
          <span>
            ${stage === REMINDER_STAGE && !items.some(isReminders) ? `<button class="link small" data-new="${stage}" data-timing="before_call" title="Reminders that go out before the lead's call">+ Reminders</button>` : ''}
            <button class="link small" data-new="${stage}" title="New sequence for ${esc(stageLabel(stage))}">+ New</button>
          </span>
        </div>
        ${items.length ? items.map(s => `
          <button class="seq-item${s.id === st.seqId ? ' active' : ''}${s.active ? '' : ' off'}" data-seq="${esc(s.id)}">
            <span class="seq-item-name">${esc(s.name)}</span>
            <span class="seq-item-meta">
              ${s.auto_start ? '<span class="mini-tag accent">Auto</span>' : '<span class="mini-tag">Manual</span>'}
              ${isReminders(s) ? '<span class="mini-tag">Before call</span>' : ''}
              ${s.active ? '' : '<span class="mini-tag">Off</span>'}
              <span>${s.total} ${s.total === 1 ? 'email' : 'emails'}</span>
            </span>
          </button>`).join('') : '<p class="seq-none">None yet</p>'}
      </div>`;
  }).join('');
  $('#seq-nav').innerHTML = groups + `<p class="step-list-note"><strong>Auto</strong> starts by itself when a lead moves into that stage. Only one per stage can be Auto. <strong>Manual</strong> ones you start from a lead's panel. <strong>Before call</strong> ones are reminders timed from the lead's call.</p>`;
}

async function onNavClick(e) {
  const nb = e.target.closest('[data-new]');
  if (nb) { await newSequence(nb.dataset.new, nb.dataset.timing || 'after_stage'); return; }
  const b = e.target.closest('[data-seq]');
  if (!b || b.dataset.seq === st.seqId) return;
  if (hasUnsaved() && !(await confirmModal({ title: 'Discard changes?', text: 'You have changes on this sequence that are not saved.', yes: 'Discard' }))) return;
  await openSequence(b.dataset.seq);
}

function renderEmpty() {
  $('#seq-main').innerHTML = `<div class="panel empty-state"><h2>No sequences yet</h2><p class="muted">Click "+ New" next to a stage on the left to make one.</p></div>`;
}

async function newSequence(stage, timing = 'after_stage') {
  if (hasUnsaved() && !(await confirmModal({ title: 'Discard changes?', text: 'You have changes on this sequence that are not saved.', yes: 'Discard' }))) return;
  const label = stageLabel(stage);
  try {
    // Starts switched off, with one email that is also off, so nothing half-written can go out.
    const remind = timing === 'before_call';
    const { id } = await createSequence({ name: remind ? 'Call reminders' : `New ${label} sequence`, stage, timing, active: false, auto_start: false });
    await addStep(id, remind
      ? { step: 1, delay_days: 0, before_hours: 24, active: false, subject: 'Your call with Dr. Justin', body: REMINDER_BODY }
      : { step: 1, delay_days: 1, active: false, subject: 'Following up', body: 'Hi {{first_name}},\n\n\n\n{{booking_link}}\n\nJustin' });
    await loadSequences();
    renderNav();
    await openSequence(id);
    $('#s-name')?.select();
    toast(`New sequence added under ${label}. It stays off until you turn it on.`);
  } catch (e) {
    toast('Could not create it: ' + e.message);
  }
}

async function openSequence(id, { keepStep = false } = {}) {
  st.seqId = id;
  st.settings = null;
  st.draft = null;
  $('#seq-main').innerHTML = '<div class="feed-loading"><span class="spinner"></span></div>';
  renderNav();
  try {
    const [steps, onIt] = await Promise.all([fetchSteps(id), countOnSequence(id)]);
    if (st.seqId !== id || !root.isConnected) return;
    st.steps = steps;
    st.onIt = onIt;
  } catch (e) {
    toast('Could not load this sequence: ' + e.message);
    return;
  }
  if (!keepStep || !st.steps.some(s => s.step === st.current)) st.current = st.steps[0]?.step ?? null;
  renderMain();
}

// ---------- Analytics view of one sequence: who replied and who booked ----------

const RANGES = [['all', 'All time'], ['90', 'Last 90 days'], ['30', 'Last 30 days']];

function showView(view) {
  st.view = view;
  root.querySelectorAll('.seq-view-switch [data-view]').forEach(b => {
    const on = b.dataset.view === view;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on);
  });
  $('#emails-view').hidden = view !== 'emails';
  $('#analytics-view').hidden = view !== 'analytics';
  if (view === 'analytics') { renderResults(); loadResults(); }
}

function rangeFrom(r) {
  if (r === 'all') return null;
  return new Date(Date.now() - Number(r) * 864e5).toISOString();
}

async function loadResults() {
  const id = st.seqId, range = st.range;
  try {
    const rows = await fetchSequenceStats(id, rangeFrom(range));
    if (st.seqId !== id || st.range !== range || !root.isConnected) return;
    st.stats = rows[0] || { seq_id: id, added: 0 };
  } catch (e) {
    if (st.seqId !== id) return;
    st.stats = { error: e.message };
  }
  renderResults();
}

function pct(n, of) {
  return of ? Math.round((n / of) * 100) + '%' : '';
}

function tile(label, value, sub = '', accent = false) {
  return `<div class="stat"><div class="stat-label">${esc(label)}</div><div class="stat-value${accent ? ' accent' : ''}">${esc(String(value))}</div><div class="stat-sub">${sub}</div></div>`;
}

function afterEmail(n) {
  return n == null ? '' : n === 0 ? ' before email 1' : ` after email ${n}`;
}

function outcomeOf(p) {
  const rep = p.replied_at ? ` <span class="pill tone-white">Replied${afterEmail(p.replied_after)}</span>` : '';
  if (p.booked_at && p.showed) return `<span class="pill tone-green">Booked${afterEmail(p.booked_after)}, showed up</span>${rep}`;
  if (p.booked_at) return `<span class="pill tone-soft">Booked${afterEmail(p.booked_after)}</span>${rep}`;
  if (p.replied_at) return `<span class="pill tone-white">Replied${afterEmail(p.replied_after)}</span>`;
  if (!p.ended_at) return '<span class="pill tone-accent">Still getting emails</span>';
  return '<span class="pill tone-muted">No response</span>';
}

function shortDay(ts) {
  return ts ? new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
}

function renderResults() {
  const box = $('#analytics-view');
  if (!box || box.hidden) return;
  const r = st.stats;
  const chips = RANGES.map(([k, l]) => `<button class="chip chip-sm${st.range === k ? ' active' : ''}" data-range="${k}">${l}</button>`).join('');
  let body;
  if (!r) body = '<div class="feed-loading"><span class="spinner"></span></div>';
  else if (r.error) body = `<p class="muted">Could not load the numbers: ${esc(r.error)}</p>`;
  else body = detail(r);
  box.innerHTML = `<div class="section-head"><h3>Results</h3><div class="chips">${chips}</div></div>${body}`;
  box.onclick = e => {
    const c = e.target.closest('[data-range]');
    if (c && c.dataset.range !== st.range) { st.range = c.dataset.range; st.stats = null; renderResults(); loadResults(); return; }
    if (e.target.closest('#seq-people-toggle')) { st.showPeople = !st.showPeople; renderResults(); return; }
    const l = e.target.closest('[data-lead]');
    if (l) openDrawer(l.dataset.lead);
  };
}

function detail(r) {
  if (!r) return '';
  if (!r.added) {
    return `<p class="muted">Nobody has been on this sequence${st.range === 'all' ? ' yet' : ' in this time range'}.</p>`;
  }
  const a = r.added;
  const avg = r.avg_days_to_book != null ? `${pct(r.booked, a)} · about ${Number(r.avg_days_to_book).toFixed(1)} days after starting` : pct(r.booked, a);
  const tiles = [
    tile('People added', a, r.still_on ? `${r.still_on} still getting emails` : 'none on it right now'),
    tile('Replied', r.replied, pct(r.replied, a)),
    tile('Booked a call', r.booked, avg, true),
    tile('Showed up', r.showed, r.booked ? `${pct(r.showed, r.booked)} of those who booked` : ''),
    tile('Became client', r.clients, pct(r.clients, a)),
    tile('No response', r.no_response, 'finished or stopped without a reply or booking')
  ].join('');
  const got = new Map((r.by_email || []).map(e => [e.email, e]));
  const total = Math.max(seqStore.byId.get(r.seq_id)?.total || 0, ...[...got.keys()]);
  const rows = [got.get(0), ...Array.from({ length: total }, (_, i) => got.get(i + 1) || { email: i + 1, reached: 0, replied: 0, booked: 0 })]
    .filter(e => e && (e.email > 0 || e.replied || e.booked));
  const table = rows.length ? `
    <div class="seq-results-scroll"><table class="seq-results-table">
      <thead><tr><th>Email</th><th>Got it</th><th>Replied after it</th><th>Booked after it</th></tr></thead>
      <tbody>${rows.map(e => `<tr>
        <td>${e.email === 0 ? 'Before the first email' : 'Email ' + e.email}</td>
        <td>${e.email === 0 ? '' : e.reached}</td>
        <td>${e.replied || ''}</td>
        <td>${e.booked ? `<strong class="accent">${e.booked}</strong>` : ''}</td>
      </tr>`).join('')}</tbody>
    </table></div>` : '';
  const people = r.people || [];
  const list = people.length ? `
    <button class="link small" id="seq-people-toggle">${st.showPeople ? 'Hide' : 'Show'} the ${people.length} ${people.length === 1 ? 'person' : 'people'}</button>
    ${st.showPeople ? `<div class="seq-results-scroll"><table class="seq-results-table seq-people">
      <thead><tr><th>Name</th><th>Added</th><th>Emails got</th><th>Result</th><th>Stage now</th></tr></thead>
      <tbody>${people.map(p => `<tr>
        <td><button class="link" data-lead="${esc(p.lead_id)}">${esc(p.name || p.email || 'Unknown')}</button></td>
        <td>${shortDay(p.added_at)}</td>
        <td>${p.emails}</td>
        <td>${outcomeOf(p)}</td>
        <td>${pill(p.stage)}</td>
      </tr>`).join('')}</tbody>
    </table></div>` : ''}` : '';
  return `
      <div class="stats stats-6">${tiles}</div>
      ${table}
      ${list}
      <p class="hint">A reply or booking counts for this sequence if it came while the person was on it, or within 30 days after it ended. Deleted leads are not counted. Tracking started on Dec 29, 2026, so older runs may be missing.</p>`;
}

// ---------- one sequence ----------

function seq() {
  return seqStore.byId.get(st.seqId);
}

function settingsDraft() {
  const s = seq();
  return st.settings || (st.settings = { name: s.name, stage: s.stage, active: s.active, auto_start: s.auto_start, booking_url: s.booking_url || '' });
}

function isSettingsDirty() {
  const s = seq();
  const d = st.settings;
  return !!(s && d && (d.name !== s.name || d.stage !== s.stage || d.active !== s.active || d.auto_start !== s.auto_start || d.booking_url !== (s.booking_url || '')));
}

function renderMain() {
  const s = seq();
  if (!s) { renderEmpty(); return; }
  const old = $('#seq-main');
  const fresh = old.cloneNode(false);
  old.replaceWith(fresh);
  fresh.innerHTML = `
    <section class="panel seq-settings" id="seq-settings"></section>
    <div class="chips seq-view-switch" role="tablist" aria-label="Show">
      <button class="chip" role="tab" data-view="emails">Emails</button>
      <button class="chip" role="tab" data-view="analytics">Analytics</button>
    </div>
    <div class="emails-layout" id="emails-view">
      <nav class="step-list panel" id="step-list" aria-label="Emails in this sequence"></nav>
      <section class="editor panel" id="editor"></section>
    </div>
    <section class="panel seq-results" id="analytics-view"></section>`;
  renderSettings();
  renderSteps();
  st.stats = null;
  st.showPeople = false;
  showView(st.view);
  fresh.querySelector('.seq-view-switch').addEventListener('click', e => {
    const b = e.target.closest('[data-view]');
    if (b && b.dataset.view !== st.view) showView(b.dataset.view);
  });

  fresh.querySelector('#step-list').addEventListener('click', async e => {
    if (e.target.closest('#add-step')) { await newStep(); return; }
    const b = e.target.closest('[data-step]');
    if (!b) return;
    const step = Number(b.dataset.step);
    if (step === st.current) return;
    if (isStepDirty() && !(await confirmModal({ title: 'Discard changes?', text: 'Your edits to this email are not saved.', yes: 'Discard' }))) return;
    st.current = step;
    st.draft = null;
    renderSteps();
  });
}

function whoGetsIt(d) {
  const label = stageLabel(d.stage);
  if (!d.active) return 'Off. Nobody gets these emails until you turn it on.';
  if (isReminders(seq())) {
    if (d.auto_start) return 'Everyone with a call booked gets these before their call (new bookings, reschedules and calls you set by hand). Reminders whose time already passed are skipped.';
    return 'Nobody gets these automatically. Start them for a lead in Upcoming from their panel.';
  }
  if (d.auto_start) return `Every lead that moves to ${label} gets this automatically.`;
  return `Nobody gets this automatically. Start it for a lead from their panel (they must be in ${label}).`;
}

function renderSettings() {
  const s = seq();
  const d = settingsDraft();
  const box = $('#seq-settings');
  const fresh = box.cloneNode(false);
  box.replaceWith(fresh);
  fresh.innerHTML = `
    <div class="seq-settings-grid">
      <label class="field"><span>Sequence name</span><input type="text" id="s-name" maxlength="80" value="${esc(d.name)}"></label>
      <label class="field"><span>For leads in</span>
        <select id="s-stage" ${isReminders(s) ? 'disabled title="Reminders count back from the call, so they only work in Upcoming"' : ''}>${STAGE_ORDER.map(k => `<option value="${k}"${k === d.stage ? ' selected' : ''}>${esc(stageLabel(k))}</option>`).join('')}</select>
      </label>
      ${isReminders(s) ? `<p class="hint seq-link-field">Timing: <strong>before the call</strong>. Each email goes a set time before the lead's call.</p>` : `
      <label class="field seq-link-field"><span>Booking link (optional)</span>
        <input type="url" id="s-link" placeholder="Empty = the same Calendly they booked before" value="${esc(d.booking_url)}">
      </label>`}
    </div>
    <div class="seq-switches">
      <label class="switch"><input type="checkbox" id="s-active" ${d.active ? 'checked' : ''}><span class="switch-ui"></span><span>Turned on</span></label>
      <label class="switch"><input type="checkbox" id="s-auto" ${d.auto_start ? 'checked' : ''}><span class="switch-ui"></span><span>Start automatically</span></label>
    </div>
    <p class="hint" id="s-who"></p>
    <p class="warn small" id="s-warn"></p>
    <div class="editor-foot">
      <span class="muted small">${st.onIt ? `${st.onIt} ${st.onIt === 1 ? 'lead is' : 'leads are'} on this sequence now` : 'Nobody is on this sequence right now'}</span>
      <div class="editor-foot-actions">
        <button class="btn btn-secondary btn-sm" id="s-delete">Delete sequence</button>
        <button class="btn btn-secondary btn-sm" id="s-revert">Undo changes</button>
        <button class="btn btn-sm" id="s-save">Save settings</button>
      </div>
    </div>`;

  const sync = () => {
    d.name = $('#s-name').value;
    d.stage = $('#s-stage').value;
    d.booking_url = $('#s-link') ? $('#s-link').value.trim() : d.booking_url;
    d.active = $('#s-active').checked;
    d.auto_start = $('#s-auto').checked;
    const dirty = isSettingsDirty();
    $('#s-save').disabled = !dirty;
    $('#s-revert').disabled = !dirty;
    $('#s-who').textContent = whoGetsIt(d);
    const warns = [];
    const other = d.auto_start && seqStore.list.find(x => x.id !== s.id && x.stage === d.stage && x.auto_start);
    if (other) warns.push(`Saving makes this the automatic one for ${stageLabel(d.stage)} instead of "${other.name}".`);
    if (d.stage !== s.stage && st.onIt) warns.push(`Moving it to another stage does not stop the ${st.onIt} ${st.onIt === 1 ? 'lead' : 'leads'} already on it.`);
    if (d.active && !st.steps.some(x => x.active)) warns.push('No email in this sequence is turned on yet, so nothing would send.');
    if (d.booking_url && !/^https:\/\/calendly\.com\//.test(d.booking_url)) warns.push('The booking link has to start with https://calendly.com/');
    $('#s-warn').textContent = warns.join(' ');
  };
  fresh.addEventListener('input', sync);
  fresh.addEventListener('change', sync);
  $('#s-revert').addEventListener('click', () => { st.settings = null; renderSettings(); });
  $('#s-save').addEventListener('click', saveSettings);
  $('#s-delete').addEventListener('click', removeSequence);
  sync();
}

async function saveSettings() {
  const s = seq();
  const d = st.settings;
  const patch = { name: d.name.trim(), stage: d.stage, active: d.active, auto_start: d.auto_start, booking_url: d.booking_url || null };
  if (!patch.name) { toast('Give the sequence a name'); return; }
  if (patch.booking_url && !/^https:\/\/calendly\.com\//.test(patch.booking_url)) { toast('The booking link has to start with https://calendly.com/'); return; }
  if (patch.active && !s.active && !st.steps.some(x => x.active) && !(await confirmModal({
    title: 'No emails turned on', text: 'Every email in this sequence is off, so turning it on sends nothing yet. Save anyway?', yes: 'Save anyway'
  }))) return;
  $('#s-save').disabled = true;
  try {
    await updateSequence(s.id, patch);
    await loadSequences();
    st.settings = null;
    renderNav();
    renderSettings();
    toast('Sequence saved');
  } catch (e) {
    $('#s-save').disabled = false;
    toast('Could not save: ' + e.message);
  }
}

async function removeSequence() {
  const s = seq();
  const n = await countOnSequence(s.id).catch(() => st.onIt);
  const ok = await confirmModal({
    title: `Delete "${s.name}"?`,
    text: (n ? `${n} ${n === 1 ? 'lead is' : 'leads are'} getting these emails right now. Their emails stop. ` : '') +
      'The emails in this sequence are deleted too. Past emails stay on each lead\'s timeline. This cannot be undone.',
    yes: 'Delete sequence'
  });
  if (!ok) return;
  try {
    await deleteSequence(s.id);
    await loadSequences();
    st.seqId = null;
    st.settings = null;
    st.draft = null;
    renderNav();
    const first = seqStore.list[0]?.id;
    if (first) await openSequence(first); else renderEmpty();
    toast('Sequence deleted');
    window.dispatchEvent(new CustomEvent('crm:changed'));
  } catch (e) {
    toast('Could not delete: ' + e.message);
  }
}

// ---------- the emails in it ----------

function current() {
  return st.steps.find(s => s.step === st.current);
}

function position(step) {
  return st.steps.findIndex(s => s.step === step) + 1;
}

function isStepDirty() {
  const s = current();
  const d = st.draft;
  return !!(s && d && (d.subject !== s.subject || d.body !== s.body || Number(d.delay_days) !== Number(s.delay_days) || d.active !== s.active || !!d.new_thread !== !!s.new_thread
    || (isReminders(seq()) && beforeHours(d) !== Number(s.before_hours))));
}

// Reminder timing is typed as a number + days/hours; stored as hours.
function beforeHours(d) {
  return Number(d.before_value) * (d.before_unit === 'days' ? 24 : 1);
}
function splitHours(h) {
  const n = Number(h) || 24;
  return n >= 24 && n % 24 === 0 ? { before_value: n / 24, before_unit: 'days' } : { before_value: n, before_unit: 'hours' };
}

function dayOf(step) {
  return st.steps.filter(s => s.step <= step && s.active).reduce((n, s) => n + Number(s.delay_days || 0), 0);
}

function fmtDays(n) {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function renderSteps() {
  renderStepList();
  renderEditor();
}

function renderStepList() {
  const label = stageLabel(seq().stage);
  $('#step-list').innerHTML = `<div class="step-list-head">${isReminders(seq()) ? 'Reminders' : 'Emails'}</div>` + st.steps.map(s => `
    <button class="step-item${s.step === st.current ? ' active' : ''}${s.active ? '' : ' off'}" data-step="${s.step}">
      <span class="step-num">${position(s.step)}</span>
      <span class="step-info">
        <span class="step-day">${!s.active ? 'Off, skipped' : isReminders(seq()) ? `${esc(beforeText(s.before_hours))} the call` : `Day ${fmtDays(dayOf(s.step))}`}</span>
        <span class="step-subject">${s.active && startsThread(s, st.steps) ? '<span class="new-mail-tag">New email</span>' : ''}${esc(s.active ? subjectFor(s, st.steps) : s.subject)}</span>
      </span>
    </button>`).join('') +
    (st.steps.length < MAX_STEPS ? '<button class="btn btn-secondary btn-sm btn-block" id="add-step">+ Add email</button>' : '') +
    (isReminders(seq())
      ? `<p class="step-list-note">Each reminder goes a set time before the lead's call, between 8am and 8pm their time (a time outside that moves to 8am that morning or 7:30pm the evening before). Reminders whose time already passed when they booked are skipped. A reply does not stop them: it shows in Slack and the rest still go. They stop when the lead leaves Upcoming (showed up, no-show, canceled) and restart for the new time after a reschedule.</p>`
      : `<p class="step-list-note">Day 0 is when the sequence starts (for Auto ones, when the lead moves to ${esc(label)}). Emails only go out 8am to 8pm in the lead's timezone. A reply from the lead stops it and asks you in Slack.</p>`);
}

// Plain words under the follow-up delay box, e.g. "0 = as soon as they enter No-show".
function afterHint(days, first) {
  const n = Number(days) || 0;
  const label = stageLabel(seq().stage);
  if (first) return n === 0
    ? `Goes as soon as they enter ${label} (within a few minutes, between 8am and 8pm their time).`
    : `Goes ${fmtDays(n)} day${n === 1 ? '' : 's'} after they enter ${label}.`;
  return n === 0 ? 'Goes right after the email before it.' : `Goes ${fmtDays(n)} day${n === 1 ? '' : 's'} after the email before it (the one before that is turned on).`;
}

function renderEditor() {
  const s = current();
  const old = $('#editor');
  const fresh = old.cloneNode(false);
  old.replaceWith(fresh);
  if (!s) { fresh.innerHTML = '<p class="muted">No emails yet. Click "+ Add email".</p>'; return; }
  const remind = isReminders(seq());
  const d = st.draft || (st.draft = { subject: s.subject, body: s.body, delay_days: s.delay_days, active: s.active, new_thread: !!s.new_thread, ...splitHours(s.before_hours) });
  const pos = position(s.step);
  const firstActive = (st.steps.find(x => x.active) || st.steps[0])?.step === s.step;
  // Subject of the thread this email would reply in: the one open after the email before it.
  const prevStep = st.steps.filter(x => x.active && x.step < s.step).pop();
  const replySubject = `Re: ${(prevStep && threadSubjectAfter(prevStep.step, st.steps)) || 'Following up'}`;

  fresh.innerHTML = `
    <div class="editor-head">
      <div>
        <p class="eyebrow">Email ${pos} of ${st.steps.length}</p>
        <h2 id="f-mode-title"></h2>
      </div>
      <label class="switch"><input type="checkbox" id="f-active" ${d.active ? 'checked' : ''}><span class="switch-ui"></span><span id="f-active-label">${d.active ? 'On' : 'Off'}</span></label>
    </div>

    ${firstActive ? '' : `
    <div class="thread-choice" role="radiogroup" aria-label="How this email is sent">
      <label class="choice"><input type="radio" name="f-thread" value="reply" ${d.new_thread ? '' : 'checked'}>
        <span><strong>Reply in the same thread</strong><span class="muted">Goes into the thread of the email before it, with the same subject (${esc(replySubject)}).</span></span></label>
      <label class="choice"><input type="radio" name="f-thread" value="new" ${d.new_thread ? 'checked' : ''}>
        <span><strong>Send as a new email</strong><span class="muted">Its own subject, a fresh thread in their inbox. The emails after it reply in this new thread.</span></span></label>
    </div>`}
    <div class="field-row field-row-wide">
      <label class="field"><span>Subject</span><input type="text" id="f-subject" value="${esc(d.subject)}" maxlength="200"></label>
      ${remind ? `
      <label class="field field-sm"><span>Send before the call</span><span class="input-suffix"><input type="number" id="f-before" min="0.5" max="60" step="0.5" value="${esc(d.before_value)}">
        <select id="f-unit" aria-label="Days or hours"><option value="days"${d.before_unit === 'days' ? ' selected' : ''}>days</option><option value="hours"${d.before_unit === 'hours' ? ' selected' : ''}>hours</option></select></span></label>` : `
      <label class="field field-sm"><span>${firstActive ? `Days after entering ${esc(stageLabel(seq().stage))}` : 'Days after the email before'}</span><span class="input-suffix"><input type="number" id="f-delay" min="0" max="90" step="0.5" value="${esc(d.delay_days)}"><em>days</em></span></label>`}
    </div>
    <p class="hint" id="f-timing-hint">${remind ? `Goes ${esc(beforeText(beforeHours(d)))} the lead's call (counted back from the call time, not from the email before it). Each reminder has to be closer to the call than the one before it.` : afterHint(d.delay_days, firstActive)}</p>

    <label class="field"><span>Message</span><textarea id="f-body" rows="12">${esc(d.body)}</textarea></label>
    <div class="insert-row">
      <span class="muted small">Insert:</span>
      ${Object.entries(remind ? { first_name: PLACEHOLDERS.first_name, ...REMINDER_PLACEHOLDERS, booking_link: PLACEHOLDERS.booking_link } : PLACEHOLDERS)
        .map(([k, label]) => `<button class="chip chip-sm" data-insert="{{${k}}}" title="{{${k}}}">${esc(label)}</button>`).join('\n      ')}
      <span class="warn small" id="warn"></span>
    </div>

    <div class="preview">
      <div class="preview-head"><span class="eyebrow">Preview</span><span class="muted small">What Alex would see</span></div>
      <div class="preview-mail">
        <div class="preview-subject" id="p-subject"></div>
        <div class="preview-body" id="p-body"></div>
      </div>
    </div>

    <div class="editor-foot">
      <span class="muted small" id="saved-note"></span>
      <div class="editor-foot-actions">
        <button class="btn btn-secondary btn-sm" id="del-step" ${st.steps.length > 1 ? '' : 'disabled title="A sequence needs at least one email"'}>Delete email</button>
        <button class="btn btn-secondary btn-sm" id="revert">Undo changes</button>
        <button class="btn btn-sm" id="save">Save email ${pos}</button>
      </div>
    </div>`;

  const replyMode = () => !firstActive && !d.new_thread;
  let shownReply = null;
  const syncThread = () => {
    const picked = fresh.querySelector('input[name="f-thread"]:checked');
    if (picked) d.new_thread = picked.value === 'new';
    const subj = $('#f-subject');
    if (replyMode() !== shownReply) {
      shownReply = replyMode();
      // Replies can't have their own subject (Outlook keeps the thread's subject), so show it locked.
      subj.disabled = shownReply;
      subj.value = shownReply ? replySubject : (/^\s*re:/i.test(d.subject) ? d.subject.replace(/^\s*(re:\s*)+/i, '') : d.subject);
      if (!shownReply && picked) subj.focus();
    }
    $('#f-mode-title').textContent = firstActive ? 'Starts a new email thread' : (d.new_thread ? 'Sent as a new email' : 'Sent as a reply in the same thread');
  };
  const sync = () => {
    syncThread();
    if (!replyMode()) d.subject = $('#f-subject').value;
    d.body = $('#f-body').value;
    if ($('#f-delay')) d.delay_days = $('#f-delay').value;
    if ($('#f-delay')) $('#f-timing-hint').textContent = afterHint(d.delay_days, firstActive);
    if ($('#f-before')) { d.before_value = $('#f-before').value; d.before_unit = $('#f-unit').value; }
    if ($('#f-before') && beforeHours(d) > 0) $('#f-timing-hint').textContent = `Goes ${beforeText(beforeHours(d))} the lead's call (counted back from the call time, not from the email before it). Each reminder has to be closer to the call than the one before it.`;
    d.active = $('#f-active').checked;
    $('#f-active-label').textContent = d.active ? 'On' : 'Off';
    const dirty = isStepDirty();
    $('#save').disabled = !dirty;
    $('#revert').disabled = !dirty;
    $('#saved-note').textContent = dirty ? 'Unsaved changes' : 'All changes saved';
    $('#warn').textContent = /\u2014/.test(d.subject + d.body) ? 'Heads up: this has an em-dash' : '';
    preview(d);
  };
  fresh.addEventListener('input', sync);
  fresh.addEventListener('change', sync);

  fresh.querySelectorAll('[data-insert]').forEach(b => b.addEventListener('click', () => {
    const ta = $('#f-body');
    const { selectionStart: a, selectionEnd: z, value } = ta;
    ta.value = value.slice(0, a) + b.dataset.insert + value.slice(z);
    ta.focus();
    ta.selectionStart = ta.selectionEnd = a + b.dataset.insert.length;
    sync();
  }));

  $('#revert').addEventListener('click', () => { st.draft = null; renderEditor(); });
  $('#save').addEventListener('click', save);
  $('#del-step').addEventListener('click', removeStep);
  fresh.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); if (isStepDirty()) save(); }
  });

  sync();
}

function preview(d) {
  const link = (st.settings?.booking_url || seq()?.booking_url || DEFAULT_BOOKING_LINK).replace(/^https:\/\//, '');
  const subj = $('#f-subject')?.disabled ? $('#f-subject').value : d.subject;
  const sample = { first_name: 'Alex', call_time: REMINDER_SAMPLE.call_time };
  $('#p-subject').textContent = fillTemplate(subj, sample) || '(no subject)';
  // Plain web addresses become links, the same as in the email people get. Runs before the booking link is filled in.
  const linked = esc(d.body).replace(/https?:\/\/[^\s<]*[^\s<.,;:!?)\]'"]/g, u => `<a class="preview-link" href="${u}" target="_blank" rel="noopener noreferrer">${u.replace(/^https?:\/\//, '')}</a>`);
  $('#p-body').innerHTML = fillTemplate(linked, { ...sample, booking_link: `<span class="preview-link">${esc(link)}</span>`,
    join_link: `<span class="preview-link">${esc(REMINDER_SAMPLE.join_link)}</span>`, reschedule_link: `<span class="preview-link">${esc(REMINDER_SAMPLE.reschedule_link)}</span>` })
    .replace(/\n/g, '<br>');
}

async function save() {
  const s = current();
  const d = st.draft;
  const locked = $('#f-subject')?.disabled; // a reply: it keeps the thread's subject
  const patch = {
    subject: (locked ? $('#f-subject').value : d.subject).trim(),
    body: d.body.replace(/\s+$/, ''),
    delay_days: isReminders(seq()) ? 0 : Number(d.delay_days),
    ...(isReminders(seq()) ? { before_hours: beforeHours(d) } : {}),
    active: d.active,
    new_thread: !!d.new_thread,
    updated_at: new Date().toISOString()
  };
  if (patch.new_thread && /^re:/i.test(patch.subject)) { toast('A new email needs its own subject, not one starting with "Re:"'); return; }
  if (!patch.subject || !patch.body.trim()) { toast('Subject and message can\'t be empty'); return; }
  if (!Number.isFinite(patch.delay_days) || patch.delay_days < 0 || patch.delay_days > 90) { toast('Days must be between 0 and 90'); return; }
  if ('before_hours' in patch && !(patch.before_hours >= 0.5 && patch.before_hours <= 1440)) { toast('A reminder goes between 30 minutes and 60 days before the call'); return; }
  if (!isReminders(seq()) && patch.active && !patch.body.includes('{{booking_link}}') && !(await confirmModal({
    title: 'No booking link?', text: 'This email has no {{booking_link}}. That is fine for a "just reply" email. Save anyway?', yes: 'Save anyway'
  }))) return;

  const btn = $('#save');
  btn.disabled = true;
  try {
    await saveStep(st.seqId, s.step, patch);
    Object.assign(s, patch);
    st.draft = null;
    await loadSequences();
    renderNav();
    renderSteps();
    if (st.settings) renderSettings();
    toast(`Email ${position(s.step)} saved`);
  } catch (e) {
    btn.disabled = false;
    toast('Could not save: ' + e.message);
  }
}

async function newStep() {
  if (isStepDirty() && !(await confirmModal({ title: 'Discard changes?', text: 'Your edits to this email are not saved.', yes: 'Discard' }))) return;
  const next = Math.max(0, ...st.steps.map(s => s.step)) + 1;
  if (next > MAX_STEPS) { toast(`A sequence can have up to ${MAX_STEPS} emails`); return; }
  const firstSubject = (st.steps[0]?.subject || 'Following up').replace(/^(re:\s*)+/i, '');
  // A new reminder goes closer to the call than the last one: half its time (2 days -> 1 day, 2 hours -> 1 hour).
  const lastHours = Math.min(...st.steps.map(s => Number(s.before_hours) || 48));
  const fields = isReminders(seq())
    ? { step: next, delay_days: 0, before_hours: lastHours >= 48 ? Math.floor(lastHours / 48) * 24 : Math.max(0.5, Math.round(lastHours) / 2), active: false, new_thread: false,
        subject: `Re: ${firstSubject}`, body: REMINDER_BODY }
    : { step: next, delay_days: 2, active: false, new_thread: false,
        subject: `Re: ${firstSubject}`, body: 'Hi {{first_name}},\n\n\n\n{{booking_link}}\n\nJustin' };
  try {
    await addStep(st.seqId, fields);
    st.steps.push({ ...fields, seq_id: st.seqId });
    st.current = next;
    st.draft = null;
    await loadSequences();
    renderNav();
    renderSteps();
    $('#f-body')?.focus();
    toast(`Email ${st.steps.length} added. It stays off until you write it and turn it on.`);
  } catch (e) {
    toast('Could not add it: ' + e.message);
  }
}

async function removeStep() {
  const s = current();
  if (st.steps.length <= 1) return;
  const ok = await confirmModal({
    title: `Delete email ${position(s.step)}?`,
    text: 'Leads on this sequence skip straight to the next email. Emails already sent stay on their timeline. This cannot be undone. (To skip it for now, turn it Off instead.)',
    yes: 'Delete email'
  });
  if (!ok) return;
  try {
    await deleteStep(st.seqId, s.step);
    st.steps = st.steps.filter(x => x.step !== s.step);
    st.current = st.steps[0]?.step ?? null;
    st.draft = null;
    await loadSequences();
    renderNav();
    renderSteps();
    toast('Email deleted');
  } catch (e) {
    toast('Could not delete: ' + e.message);
  }
}
