// Changing a lead: move it to a stage, or start / pause / continue / stop its email sequence.
// Every change goes through a database function (crm_set_stage / crm_sequence_action), so the rules
// are the same whether the click comes from here, from Slack, or from n8n.
import { setStage, sequenceAction, autoSequenceFor, seqStore, deleteLead, fetchSentSteps } from './api.js';
import { confirmModal, formModal, toast, displayName, esc, STATUS, seqHasMore, seqOf, stageLabel } from './ui.js';

// Stage lists come from stages.js (the database table public.stages). Re-exported here for older imports.
// STAGE_ORDER = stages that allow sequences (New does not), LEAD_STAGES = every stage.
export { STAGE_ORDER, LEAD_STAGES } from './stages.js';

const who = leads => (leads.length === 1 ? displayName(leads[0]) : `${leads.length} leads`);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// Runs 10 at a time so a big selection doesn't flood the database.
async function inChunks(leads, fn) {
  const results = [];
  for (let i = 0; i < leads.length; i += 10) {
    results.push(...await Promise.all(leads.slice(i, i + 10).map(async l => {
      try { return await fn(l); } catch (e) { return { error: e.message }; }
    })));
  }
  return results;
}

function changed() {
  window.dispatchEvent(new CustomEvent('crm:changed'));
}

// ---------- stage ----------

function stageConfirm(leads, to) {
  const label = stageLabel(to);
  const seq = autoSequenceFor(to);
  const sending = leads.filter(l => ['running', 'paused'].includes(l.seq_state)).length;
  const parts = [];
  if (sending) parts.push(`${sending === leads.length && leads.length === 1 ? displayName(leads[0]) + ' is' : plural(sending, 'lead') + ' are'} getting emails. Moving stops them.`);
  if (seq) parts.push(`"${seq.name}" (${plural(seq.total, 'email')}) starts automatically for anyone who has not had it before. First email within 5 minutes, 8am to 8pm their time.`);
  if (!parts.length) return null;
  return { title: `Move ${who(leads)} to ${label}?`, text: parts.join(' '), yes: `Move to ${label}` };
}

// Some of these leads already got emails from this stage's sequence before (e.g. No-show, then New, then No-show again).
// Ask what to do: continue where they left off, start over from email 1, or send nothing.
// Returns 'resume' | 'restart' | 'none', or null if cancelled.
async function askRestartOrResume(moving, to, seq, lastBy) {
  const had = moving.filter(l => lastBy.has(l.id));
  const one = moving.length === 1;
  const last = one ? lastBy.get(moving[0].id) : 0;
  const allDone = had.every(l => lastBy.get(l.id) >= seq.total);
  const sending = moving.filter(l => ['running', 'paused'].includes(l.seq_state)).length;
  const intro = one
    ? `${displayName(moving[0])} already got ${last} of ${seq.total} emails from "${seq.name}" the last time they were in ${stageLabel(to)}.`
    : `${had.length} of these ${moving.length} leads already got emails from "${seq.name}" before. Leads who never had it start from email 1 either way.`;
  const option = (value, title, text, { checked = false, disabled = false } = {}) => `
    <label class="choice${disabled ? ' disabled' : ''}">
      <input type="radio" name="mode" value="${value}"${checked ? ' checked' : ''}${disabled ? ' disabled' : ''}>
      <span><strong>${esc(title)}</strong><span class="muted">${esc(text)}</span></span>
    </label>`;
  const html = `
    <p class="muted">${esc(intro)}${sending ? ' Emails running now for them stop either way.' : ''}</p>
    <div class="choices" role="radiogroup">
      ${option('resume', 'Continue where they left off',
        allDone ? `Nothing left: every email in "${seq.name}" was already sent.`
          : one ? `Picks up after email ${last}. The next one goes out at the next check (8am to 8pm their time), in the same email thread.`
            : 'Each lead gets the email after the last one they received, at the next check, in the same email thread.',
        { checked: !allDone, disabled: allDone })}
      ${option('restart', 'Start over from email 1',
        `Email 1 of ${seq.total} goes out once its delay has passed, as a new email thread.`, { checked: allDone })}
      ${option('none', "Don't send emails", 'Only move the stage. You can start or continue emails from the lead panel later.')}
    </div>`;
  const res = await formModal({
    title: `Move ${who(moving)} to ${stageLabel(to)}`,
    html,
    yes: `Move to ${stageLabel(to)}`,
    read: form => ({ mode: form.querySelector('input[name="mode"]:checked')?.value || 'restart' })
  });
  return res?.mode || null;
}

export async function changeStage(to, leads) {
  const moving = leads.filter(l => l.status !== to);
  if (!moving.length) { toast(`Already in ${stageLabel(to)}`); return 0; }

  let mode = null;
  const seq = autoSequenceFor(to);
  let lastBy = new Map();
  if (seq) {
    try { lastBy = await fetchSentSteps(moving.map(l => l.id), seq.id); } catch (e) { toast('Could not check past emails: ' + e.message); return 0; }
  }
  if (lastBy.size) {
    mode = await askRestartOrResume(moving, to, seq, lastBy);
    if (!mode) return 0;
  } else {
    const confirm = stageConfirm(moving, to);
    if (confirm && !(await confirmModal(confirm))) return 0;
  }

  const results = await inChunks(moving, l => setStage(l.id, to, mode));
  const moved = results.filter(r => r?.action === 'moved');
  const resumed = moved.filter(r => r.resumed_at).length;
  const started = moved.filter(r => r.started && !r.resumed_at).length;
  const allSent = moved.filter(r => r.all_sent).length;
  const held = moved.filter(r => r.held && !r.all_sent).length;
  const failed = results.filter(r => r?.error).length;
  const parts = [moved.length === 1 && moving.length === 1 ? `Moved to ${stageLabel(to)}` : `${moved.length} moved to ${stageLabel(to)}`];
  if (resumed) parts.push(moved.length === 1 ? `continuing from email ${moved[0].resumed_at}` : `${resumed} continuing where they left off`);
  if (started) parts.push(moved.length === 1 ? 'emails started from email 1' : `emails started for ${started}`);
  if (allSent) parts.push(moved.length === 1 ? 'every email was already sent, nothing to continue' : `${allSent} already got every email`);
  if (held && mode !== 'none') parts.push(`${held} already had that sequence, not restarted`);
  if (failed) parts.push(`${failed} failed`);
  toast(parts.join(', '));
  changed();
  return moved.length;
}

// ---------- sequence ----------

export const SEQ_ACTIONS = {
  continue: { label: 'Continue sequence', primary: true, when: l => ['replied', 'stopped'].includes(l.seq_state) && !!l.seq_id && seqOf(l)?.stage === l.status && seqHasMore(l) },
  pause:    { label: 'Pause', when: l => l.seq_state === 'running' },
  resume:   { label: 'Resume', primary: true, when: l => l.seq_state === 'paused' },
  stop:     { label: 'Stop emails', when: l => ['running', 'paused', 'replied'].includes(l.seq_state) },
  handled:  { label: 'Mark handled', when: l => l.needs_reply }
};

export function seqActionsFor(lead) {
  return Object.entries(SEQ_ACTIONS).filter(([, a]) => a.when(lead));
}

export function sequencesForStage(stage) {
  return seqStore.list.filter(s => s.stage === stage && s.active && s.total > 0);
}

const CONFIRM = {
  start: (leads, seq) => ({
    title: `Start "${seq.name}"?`,
    text: `${who(leads)} ${leads.length === 1 ? 'gets' : 'get'} email 1 of ${seq.total} once its delay has passed, between 8am and 8pm their time (the Emails scheduled tab shows every email and time). Anything else running for them stops. Emails stop on their own if they book or reply.`,
    yes: 'Start emails'
  }),
  continue: leads => ({
    title: 'Continue the emails?',
    text: `The next email goes to ${who(leads)} at the next check, in the same email thread.`,
    yes: 'Continue'
  }),
  stop: leads => ({
    title: 'Stop the emails?',
    text: `No more emails go to ${who(leads)} from this sequence. You can start a sequence again later.`,
    yes: 'Stop emails'
  })
};

export async function runSeqAction(action, leads, seqId = null) {
  let eligible = leads;
  if (action !== 'start') eligible = leads.filter(l => SEQ_ACTIONS[action].when(l));
  if (!eligible.length) { toast('None of these leads can do that right now.'); return 0; }

  if (action === 'start') {
    const seq = seqStore.byId.get(seqId);
    if (!seq) { toast('Pick a sequence first'); return 0; }
    eligible = leads.filter(l => l.status === seq.stage);
    if (!eligible.length) { toast(`"${seq.name}" is for leads in ${stageLabel(seq.stage)}`); return 0; }
    if (!(await confirmModal(CONFIRM.start(eligible, seq)))) return 0;
  } else if (CONFIRM[action] && !(await confirmModal(CONFIRM[action](eligible)))) {
    return 0;
  }

  const results = await inChunks(eligible, l => sequenceAction(l.id, action, seqId));
  const ok = results.filter(r => r?.ok).length;
  const notes = [...new Set(results.filter(r => r && !r.ok && r.message).map(r => r.message))];
  const failed = results.filter(r => r?.error).length;
  const label = { start: 'Emails started', continue: 'Continuing', pause: 'Paused', resume: 'Resumed', stop: 'Emails stopped', handled: 'Marked handled' }[action];
  const parts = [eligible.length === 1 && ok === 1 ? label : `${label}: ${ok} of ${eligible.length}`];
  if (notes.length) parts.push(notes.join('; '));
  if (failed) parts.push(`${failed} failed`);
  toast(parts.join('. '));
  changed();
  return ok;
}

// ---------- delete ----------

export async function deleteLeads(leads) {
  if (!leads.length) return 0;
  const ok = await confirmModal({
    title: `Delete ${who(leads)}?`,
    text: `This permanently removes ${leads.length === 1 ? 'this lead' : 'these leads'} and everything attached: timeline, notes, emails logged, and saved Calendly bookings. Any emails running for ${leads.length === 1 ? 'them' : 'these leads'} stop. This cannot be undone. If they book again later, they come back as a fresh lead.`,
    yes: leads.length === 1 ? 'Delete lead' : `Delete ${leads.length} leads`,
    danger: true
  });
  if (!ok) return 0;
  const results = await inChunks(leads, l => deleteLead(l.id));
  const done = results.filter(r => r?.action === 'deleted').length;
  const failed = results.filter(r => r?.error).length;
  toast(done === 1 && leads.length === 1 ? 'Lead deleted' : `${done} deleted${failed ? `, ${failed} failed` : ''}`);
  changed();
  return done;
}
