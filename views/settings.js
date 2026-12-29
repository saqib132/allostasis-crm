// Settings: the stages leads move through. Add, rename, reorder or delete them here.
// Saving changes the database table public.stages through crm_save_stage / crm_reorder_stages / crm_delete_stage,
// and every open screen redraws on its own: filters, pipeline columns, stage menus and the Sequences page.
import { saveStage, reorderStages, deleteStage, fetchStats, seqStore } from '../api.js';
import { esc, toast, icons, confirmModal, formModal, STATUS, stageLabel } from '../ui.js';
import { LEAD_STAGES, loadStages } from '../stages.js';

// The automations (Calendly sync, coaching-call form, no-show detector, Slack buttons) move leads into these, so they can't be deleted.
const CORE = new Set(['new', 'applied', 'invited', 'not_fit', 'booked', 'no_show', 'attended', 'client', 'not_interested']);
const TONES = [
  ['white', 'Outline'],
  ['soft', 'Soft blue'],
  ['accent', 'Solid blue'],
  ['muted', 'Grey'],
  ['red', 'Red'],
  ['orange', 'Orange'],
  ['yellow', 'Yellow'],
  ['green', 'Green'],
  ['purple', 'Purple'],
  ['pink', 'Pink']
];

let root = null;
let counts = {};

export function mount(el, ctx) {
  // Draw into a fresh inner box: the outer #view is shared by every page, so listeners must not sit on it.
  el.innerHTML = '<div id="settings-page"></div>';
  const box = el.firstElementChild;
  root = box;
  counts = ctx?.stats?.by_status || counts;
  render();
  box.addEventListener('click', onClick);
  fetchStats().then(s => { counts = s?.by_status || {}; if (root === box && box.isConnected) render(); }).catch(() => {});
}

// Stage changes arrive by live update; the app redraws the page, so nothing extra to do here.
export function refresh() {
  if (root) render();
}

export function onStats(stats) {
  counts = stats?.by_status || counts;
  if (root) render();
}

function seqCount(key) {
  return seqStore.list.filter(s => s.stage === key).length;
}

function render() {
  const rows = LEAD_STAGES.map((key, i) => {
    const s = STATUS[key];
    const n = counts[key] || 0;
    const seqs = seqCount(key);
    return `
      <li class="stage-row" data-key="${esc(key)}">
        <div class="stage-move">
          <button class="icon-btn" data-up="${esc(key)}" ${i === 0 ? 'disabled' : ''} aria-label="Move ${esc(s.label)} up">${icons.up}</button>
          <button class="icon-btn" data-down="${esc(key)}" ${i === LEAD_STAGES.length - 1 ? 'disabled' : ''} aria-label="Move ${esc(s.label)} down">${icons.down}</button>
        </div>
        <div class="stage-main">
          <div class="stage-title"><span class="pill tone-${esc(s.tone)}">${esc(s.label)}</span>${CORE.has(key) ? '<span class="tag" title="The automations move leads into this stage, so it can be renamed but not deleted.">Used by automations</span>' : ''}</div>
          ${s.description ? `<p class="muted small">${esc(s.description)}</p>` : ''}
          <p class="stage-facts small">
            <span>${n.toLocaleString()} lead${n === 1 ? '' : 's'}</span>
            <span>${s.allowsSequences ? `Emails on · ${seqs} sequence${seqs === 1 ? '' : 's'}` : 'No emails in this stage'}</span>
          </p>
        </div>
        <div class="stage-actions">
          <button class="btn btn-secondary btn-sm" data-edit="${esc(key)}">Edit</button>
          ${CORE.has(key) ? '' : `<button class="btn btn-secondary btn-sm" data-delete="${esc(key)}">Delete</button>`}
        </div>
      </li>`;
  }).join('');

  root.innerHTML = `
    <section class="dash-card">
      <header class="dash-head dash-head-row">
        <div>
          <h2>Stages</h2>
          <p class="muted small">The steps a lead moves through. A new stage shows up straight away in the filters, the Pipeline, every stage menu, and on the Sequences page (if emails are on for it), where you can give it its own emails.</p>
        </div>
        <button class="btn btn-sm" id="add-stage">+ Add stage</button>
      </header>
      <ol class="stage-list">${rows}</ol>
    </section>`;
}

async function onClick(e) {
  if (e.target.closest('#add-stage')) return editStage(null);
  const edit = e.target.closest('[data-edit]');
  if (edit) return editStage(edit.dataset.edit);
  const del = e.target.closest('[data-delete]');
  if (del) return removeStage(del.dataset.delete);
  const up = e.target.closest('[data-up]');
  if (up) return move(up.dataset.up, -1);
  const down = e.target.closest('[data-down]');
  if (down) return move(down.dataset.down, 1);
}

async function afterChange() {
  try { await loadStages(); } catch { /* live update will catch up */ }
  if (root?.isConnected) render();
}

async function editStage(key) {
  const s = key ? STATUS[key] : { label: '', description: '', tone: 'white', allowsSequences: true };
  const hasSeqs = key ? seqCount(key) > 0 : false;
  const values = await formModal({
    title: key ? `Edit ${s.label}` : 'Add a stage',
    yes: key ? 'Save' : 'Add stage',
    html: `
      <label class="field"><span>Name</span><input type="text" id="st-label" maxlength="40" required value="${esc(s.label)}" placeholder="e.g. Follow-up call booked"></label>
      <label class="field"><span>What it means (optional, shown as a hint)</span><textarea id="st-desc" maxlength="200" placeholder="e.g. Booked a second call after the first session.">${esc(s.description || '')}</textarea></label>
      <label class="field"><span>Colour</span>
        <select id="st-tone">${TONES.map(([v, l]) => `<option value="${v}"${v === s.tone ? ' selected' : ''}>${l}</option>`).join('')}</select>
      </label>
      <p class="tone-preview">Preview: <span class="pill tone-${esc(s.tone)}" id="st-preview">${esc(s.label || 'New stage')}</span></p>
      <label class="check-row"><input type="checkbox" id="st-seq"${s.allowsSequences ? ' checked' : ''}${hasSeqs && s.allowsSequences ? ' disabled' : ''}>
        <span>Can have follow-up emails${hasSeqs && s.allowsSequences ? ' <span class="muted">(it has sequences, delete them first to turn this off)</span>' : ''}</span></label>
      ${CORE.has(key) ? '<p class="muted small">The automations use this stage. Renaming is fine, they still find it.</p>' : ''}`,
    read: form => {
      const label = form.querySelector('#st-label').value.trim();
      if (!label) return { error: 'Give the stage a name.' };
      return {
        label,
        description: form.querySelector('#st-desc').value.trim() || null,
        tone: form.querySelector('#st-tone').value,
        allowsSequences: form.querySelector('#st-seq').checked
      };
    }
  });
  if (!values) return;
  try {
    const res = await saveStage({ key, ...values });
    toast(key ? 'Stage saved' : `"${values.label}" added${values.allowsSequences ? '. Add its emails on the Sequences page.' : ''}`);
    if (res?.key) await afterChange();
  } catch (err) {
    toast(err.message);
  }
}

// Colour preview inside the form (the form is created fresh each time, so listen on the document).
document.addEventListener('input', e => {
  if (!['st-tone', 'st-label'].includes(e.target.id)) return;
  const form = e.target.closest('form');
  const pv = form?.querySelector('#st-preview');
  if (!pv) return;
  pv.className = `pill tone-${form.querySelector('#st-tone').value}`;
  pv.textContent = form.querySelector('#st-label').value.trim() || 'New stage';
});
document.addEventListener('change', e => {
  if (e.target.id === 'st-tone') e.target.dispatchEvent(new Event('input', { bubbles: true }));
});

async function removeStage(key) {
  const label = stageLabel(key);
  const ok = await confirmModal({
    title: `Delete ${label}?`,
    text: `"${label}" disappears from the filters, the Pipeline and stage menus. This only works if no lead is in it and it has no email sequences.`,
    yes: 'Delete stage',
    danger: true
  });
  if (!ok) return;
  try {
    await deleteStage(key);
    toast(`"${label}" deleted`);
    await afterChange();
  } catch (err) {
    toast(err.message);
  }
}

async function move(key, dir) {
  const keys = [...LEAD_STAGES];
  const i = keys.indexOf(key);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= keys.length) return;
  [keys[i], keys[j]] = [keys[j], keys[i]];
  try {
    await reorderStages(keys);
    await afterChange();
  } catch (err) {
    toast(err.message);
  }
}
