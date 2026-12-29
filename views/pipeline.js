// Pipeline: leads grouped by stage. Each column loads 25 at a time with "Show more".
import { fetchColumn } from '../api.js';
import { STATUS, stageLabel, esc, fmtDate, rel, displayName, avatar, nextEmail, toast, debounce, icons, seqCell, needsReplyTag, rescheduledTag } from '../ui.js';
import { openDrawer } from '../drawer.js';
import { changeStage, LEAD_STAGES } from '../actions.js';

// One column per stage, from stages.js (the database table public.stages): its label, hint and sort order.
const COLUMNS = () => LEAD_STAGES.map(key => ({
  key, title: stageLabel(key), statuses: [key],
  order: [STATUS[key].pipelineSort || 'updated_at', !!STATUS[key].pipelineAsc],
  hint: STATUS[key].description || ''
}));

const PAGE = 25;
const leadsById = new Map();
const st = { search: '', limits: {} }; // per column: how many cards to show
const limitOf = key => st.limits[key] || PAGE;
let root = null;
let token = 0;
const $ = sel => root.querySelector(sel);

export function mount(el) {
  root = el;
  el.innerHTML = `
    <div class="toolbar">
      <label class="search">${icons.search}<input type="search" id="q" placeholder="Search by name or email" value="${esc(st.search)}" autocomplete="off"></label>
    </div>
    <div class="board" id="board">
      ${COLUMNS().map(c => `
        <section class="col" data-col="${c.key}">
          <header class="col-head"><h3>${esc(c.title)}</h3><span class="count" data-count>…</span></header>
          ${c.hint ? `<p class="col-hint">${esc(c.hint)}</p>` : ''}
          <div class="col-body" data-body><span class="sk sk-card"></span><span class="sk sk-card"></span></div>
        </section>`).join('')}
    </div>`;

  const onSearch = debounce(() => { st.limits = {}; load(); }, 300);
  $('#q').addEventListener('input', e => { st.search = e.target.value; onSearch(); });
  // Drag and drop: drag a card onto another column to change its stage.
  const board = $('#board');
  board.addEventListener('dragstart', e => {
    const card = e.target.closest('[data-lead]');
    if (!card) return;
    e.dataTransfer.setData('text/plain', card.dataset.lead);
    e.dataTransfer.effectAllowed = 'move';
    card.classList.add('dragging');
  });
  board.addEventListener('dragend', e => {
    e.target.closest?.('[data-lead]')?.classList.remove('dragging');
    board.querySelectorAll('.drop-target').forEach(c => c.classList.remove('drop-target'));
  });
  board.addEventListener('dragover', e => {
    const col = e.target.closest('[data-col]');
    if (!col) return;
    e.preventDefault();
    board.querySelectorAll('.drop-target').forEach(c => c !== col && c.classList.remove('drop-target'));
    col.classList.add('drop-target');
  });
  board.addEventListener('drop', async e => {
    const col = e.target.closest('[data-col]');
    if (!col) return;
    e.preventDefault();
    col.classList.remove('drop-target');
    const lead = leadsById.get(e.dataTransfer.getData('text/plain'));
    const def = COLUMNS().find(c => c.key === col.dataset.col);
    if (!lead || !def || def.statuses.includes(lead.status)) return;
    await changeStage(def.statuses[0], [lead]);
  });

  $('#board').addEventListener('click', e => {
    const more = e.target.closest('[data-more]');
    if (more) { st.limits[more.dataset.more] = limitOf(more.dataset.more) + PAGE; load(more.dataset.more); return; }
    const card = e.target.closest('[data-lead]');
    if (card) openDrawer(card.dataset.lead);
  });
  load();
}

export function refresh() {
  if (root) load();
}

async function load(onlyKey) {
  const mine = ++token;
  const all = COLUMNS();
  const cols = onlyKey ? all.filter(c => c.key === onlyKey) : all;
  try {
    const results = await Promise.all(cols.map(c =>
      fetchColumn({ statuses: c.statuses, search: st.search, order: c.order, limit: limitOf(c.key) })));
    if ((!onlyKey && mine !== token) || !root?.isConnected) return;
    cols.forEach((c, i) => renderColumn(c, results[i]));
  } catch (e) {
    toast('Could not load the pipeline: ' + e.message);
  }
}

function renderColumn(col, { rows, total }) {
  rows.forEach(r => leadsById.set(r.id, r));
  const el = root.querySelector(`[data-col="${col.key}"]`);
  el.querySelector('[data-count]').textContent = total;
  el.querySelector('[data-body]').innerHTML = rows.length
    ? rows.map(card).join('') + (total > rows.length ? `<button class="btn btn-secondary btn-sm more" data-more="${col.key}">Show ${Math.min(PAGE, total - rows.length)} more</button>` : '')
    : '<p class="col-empty">Nobody here</p>';
}

function card(lead) {
  const next = nextEmail(lead);
  const needsResult = lead.status === 'booked' && lead.meeting_start_time && new Date(lead.meeting_start_time) < new Date();
  const meta = [];
  if (lead.meeting_start_time && lead.status === 'booked') meta.push(`${needsResult ? 'Call was' : 'Call'} ${esc(fmtDate(lead.meeting_start_time, { tz: false }))}`);
  if (lead.status === 'booked' && !lead.meeting_start_time) meta.push('<span class="accent">No call booked yet</span>');
  if (needsResult) meta.push(`<span class="accent">${lead.attendance_asked_at ? 'Answer in Slack: showed up?' : 'Slack will ask if they showed'}</span>`);
  if (next) meta.push(next.due ? `<span class="accent">Email ${next.step} due now</span>` : `Email ${next.step} ${esc(next.text)}`);
  if (lead.status === 'not_interested' && lead.stop_reason === 'canceled booking') meta.push('Canceled their booking');

  return `
    <button class="card${lead.needs_reply ? ' card-hot' : ''}" data-lead="${esc(lead.id)}" draggable="true" title="Click to open. Drag to another column to change stage.">
      <div class="card-top">${avatar(lead, 'sm')}<div class="lead-text"><div class="lead-name">${esc(displayName(lead))}</div>${lead.name ? `<div class="lead-email">${esc(lead.email)}</div>` : ''}</div></div>
      ${lead.needs_reply ? needsReplyTag() : ''}
      ${rescheduledTag(lead)}
      ${meta.length ? `<div class="card-meta">${meta.map(m => `<div>${m}</div>`).join('')}</div>` : ''}
      ${seqCell(lead, { compact: true })}
      ${lead.utm_campaign ? `<span class="tag" title="Campaign: ${esc(lead.utm_campaign)}">${esc(lead.utm_campaign)}</span>` : ''}
    </button>`;
}
