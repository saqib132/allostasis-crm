// "Scheduled emails" for one lead: exactly what the email sender (n8n CRM 3) will send them, and when.
// It copies the sender's rules so what you see here is what goes out:
//  - only the lead's current sequence, only steps that are switched on, only steps after the last one sent
//  - the next email goes out at next_send_at; each one after waits its delay after the one before
//  - nothing sends outside 8am to 8pm in the lead's timezone (it waits for 8am), checked every 5 minutes by Supabase
//  - email 1 starts a new thread; each email after it replies in the open thread, unless it is set to go out
//    as a new email (its own subject), which then becomes the thread the next replies go into
//  - nothing sends if the sequence is switched off, or "Pause all emails" is on
import { senderIsRunning, senderOffText, esc, fmtLong, rel, STATUS, seqOf, seqSent, seqHasMore, validTz, intoWindow, displayName, stageLabel } from './ui.js';
import { SEQ_ACTIONS, sequencesForStage, seqActionsFor } from './actions.js';
import { firstName, bookingLinkFor, fillTemplate, threadSubjectAfter, upcomingReminders, callTimeText, beforeText } from './templates.js';

function theirClock(date, tz) {
  return date.toLocaleString('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
}

// "stopped by hand" -> "stopped by hand", "moved to Client" -> "stopped (moved to Client)".
export function stopText(reason) {
  if (!reason) return 'stopped';
  return /^stopped\b/.test(reason) ? reason : `stopped (${reason})`;
}

// Stages like New are set to never send emails (stages.allows_sequences in the database).
const noEmails = lead => STATUS[lead.status]?.allowsSequences === false;

const daysText = d => {
  const n = Number(d) || 0;
  if (n === 0) return 'right after the one before';
  if (n < 1) return `${Math.round(n * 24)} hours after the one before`;
  return `${n % 1 ? n : Math.round(n)} day${n === 1 ? '' : 's'} after the one before`;
};

// Works out the plan. Returns { items, sent, note, tone } where items are the emails still to go out.
export function planEmails(lead, steps, acts, settings) {
  const seq = seqOf(lead);
  const state = lead.seq_state || 'none';
  const sentActs = (acts || []).filter(a => a.type === 'email_sent' && a.meta?.seq_id === lead.seq_id)
    .sort((a, b) => (a.meta?.step || 0) - (b.meta?.step || 0));
  const out = { items: [], sent: sentActs, seq, note: '', tone: 'muted', globalPause: !!settings?.sending_paused, senderOn: senderIsRunning(settings), senderNote: senderOffText(settings) };

  const stage = stageLabel(lead.status);
  if (!['running', 'paused'].includes(state) || !lead.seq_id) {
    out.note = {
      none: noEmails(lead)
        ? `Nothing is scheduled. Leads in ${stageLabel(lead.status)} never get emails. Move them to a stage to start that stage's emails.`
        : `Nothing is scheduled. No sequence has started for this lead in ${stage}.`,
      replied: 'Nothing is scheduled. They replied, so the emails stopped.',
      stopped: `Nothing is scheduled. The emails were ${stopText(lead.stop_reason)}.`,
      finished: 'Nothing is scheduled. Every email in the sequence has gone out.'
    }[state] || 'Nothing is scheduled.';
    return out;
  }

  const reminders = seq?.timing === 'before_call';
  const tz = validTz(lead.timezone);
  const now = new Date();
  const callAt = lead.meeting_start_time ? new Date(lead.meeting_start_time) : null;
  // Reminders: each one's time comes from the call time; ones whose time has passed are skipped.
  const timed = reminders ? new Map(upcomingReminders(callAt, tz, steps, lead.sequence_step || 0, now).map(r => [r.step, r.at])) : null;
  const upcoming = (steps || []).filter(s => s.active && s.step > (lead.sequence_step || 0) && (!timed || timed.has(s.step))).sort((a, b) => a.step - b.step);
  if (!upcoming.length) {
    out.note = reminders && (!callAt || callAt <= now)
      ? 'Nothing is scheduled. There is no upcoming call time for the reminders to count back from.'
      : reminders ? 'Nothing is scheduled. The times for the reminders left have already passed.'
      : 'Nothing is scheduled. There are no emails left in this sequence.';
    return out;
  }
  if (seq && !seq.active) {
    out.note = `Nothing goes out: "${seq.name}" is switched off on the Sequences page. Switch it back on and these emails go out as shown.`;
    out.tone = 'warn';
  } else if (state === 'paused') {
    out.note = 'Paused. None of these go out until you press Resume. Times below are what happens if you resume now.';
    out.tone = 'warn';
  } else if (!out.senderOn) {
    out.note = 'Scheduled, but not going out yet: the email sender is off (see above). Times below are what happens once it is on.';
    out.tone = 'warn';
  } else if (reminders) {
    out.note = 'These go out on their own before the call. A reply does not stop them. A cancel, a reschedule (they restart for the new time) or moving the lead to another stage does.';
    out.tone = 'accent';
  } else {
    out.note = 'These go out on their own. They stop the moment they book a call, reply, or you move them to another stage.';
    out.tone = 'accent';
  }

  const link = bookingLinkFor(lead, seq);
  const fills = {
    first_name: firstName(lead), booking_link: link,
    ...(reminders ? { call_time: callTimeText(callAt, tz), join_link: '[their Zoom link]', reschedule_link: '[their Calendly reschedule link]' } : {})
  };
  // The thread that is open right now (null = the next email starts a new one).
  let thread = lead.outlook_conversation_id
    ? (threadSubjectAfter(lead.sequence_step || 0, steps) || String(sentActs[sentActs.length - 1]?.subject || '').replace(/^\s*(re:\s*)+/i, '') || 'their earlier email')
    : null;
  let t = lead.next_send_at ? new Date(lead.next_send_at) : now;

  upcoming.forEach((s, i) => {
    if (timed) t = timed.get(s.step);
    else if (i > 0) t = new Date(t.getTime() + (Number(s.delay_days) || 0) * 86400000);
    const dueNow = t <= now;
    const win = intoWindow(dueNow ? now : t, tz);
    t = win.at;
    const startsThread = !thread || !!s.new_thread;
    const subject = startsThread ? (s.subject || 'Following up') : `Re: ${thread}`;
    if (startsThread) thread = String(subject).replace(/^\s*(re:\s*)+/i, '');
    out.items.push({
      step: s.step,
      position: seqSent(lead) + i + 1,
      at: win.at,
      dueNow: dueNow && !win.moved,
      waitsForMorning: win.moved,
      gap: timed ? `${beforeText(s.before_hours)} the call` : i === 0 ? null : daysText(s.delay_days),
      theirTime: theirClock(win.at, tz),
      subject: fillTemplate(subject, fills),
      startsThread,
      body: fillTemplate(s.body, fills)
    });
  });
  return out;
}

export function scheduleCount(plan) {
  return plan.items.length;
}

// What could be sent if you act now: continue the stopped sequence, or start one for this stage.
// stepsBy maps sequence id -> its steps. Each option carries a preview list built with the same rules as above.
export function planOptions(lead, stepsBy, acts, settings) {
  const state = lead.seq_state || 'none';
  const out = { cont: null, starts: [], blocked: null, senderOn: senderIsRunning(settings) };
  if (['running', 'paused'].includes(state)) return out;
  const now = new Date();
  const name = displayName(lead);
  const stage = stageLabel(lead.status);

  if (SEQ_ACTIONS.continue.when(lead)) {
    const hyp = { ...lead, seq_state: 'running', next_send_at: now.toISOString() };
    const p = planEmails(hyp, stepsBy[lead.seq_id] || [], acts, settings);
    if (p.items.length) out.cont = { seq: seqOf(lead), items: p.items, from: p.items[0].position, total: seqSent(lead) + p.items.length };
  }

  for (const seq of sequencesForStage(lead.status)) {
    const steps = (stepsBy[seq.id] || []).filter(s => s.active).sort((a, b) => a.step - b.step);
    if (!steps.length) continue;
    let first = new Date(now.getTime() + (Number(steps[0].delay_days) || 0) * 86400000);
    if (seq.timing === 'before_call') {
      const r = upcomingReminders(lead.meeting_start_time ? new Date(lead.meeting_start_time) : null, validTz(lead.timezone), steps, 0, now);
      if (!r.length) continue;
      first = r[0].at;
    }
    const hyp = { ...lead, seq_id: seq.id, seq_state: 'running', sequence_step: 0, seq_skipped: 0, next_send_at: first.toISOString(), outlook_conversation_id: null };
    const p = planEmails(hyp, steps, [], settings);
    const hadBefore = (acts || []).filter(a => a.type === 'email_sent' && a.meta?.seq_id === seq.id).length;
    out.starts.push({ seq, items: p.items, hadBefore, isCurrent: seq.id === lead.seq_id });
  }

  if (!out.cont && !out.starts.length) {
    const prev = seqOf(lead);
    if (noEmails(lead)) {
      out.blocked = { text: `Leads in ${stage} never get emails. Move them to a stage, and that stage's sequence starts on its own (you will be asked first).` };
    } else if (prev && prev.stage !== lead.status && seqHasMore(lead)) {
      const prevStage = stageLabel(prev.stage);
      out.blocked = {
        text: `The last emails came from "${prev.name}", which belongs to the ${prevStage} stage. ${name} is in ${stage} now, and emails always follow the stage, so "${prev.name}" can't pick up here. ${stage} has no sequence of its own yet.`,
        ways: [
          `Move ${name} back to ${prevStage}. Nothing restarts from email 1: a "Continue" option shows up here that sends email ${seqSent(lead) + 1} next, with a preview first.`,
          `Or add a sequence for ${stage} on the Sequences page. It then shows up here with a preview and a Start button.`
        ],
        moveTo: prev.stage
      };
    } else {
      out.blocked = {
        text: `${stage} has no sequence set up, so there is nothing to start for ${name}.`,
        ways: [`Add a sequence for ${stage} on the Sequences page. It then shows up here with a preview and a Start button.`]
      };
    }
  }
  return out;
}

function renderItems(items, senderOn = true) {
  return `<ol class="sched-list">${items.map(it => `
      <li class="sched-item">
        <div class="sched-when">
          <span class="sched-step">Email ${it.position}</span>
          <span class="sched-time">${it.dueNow ? (senderOn ? 'Due now, goes out at the next check (within 5 minutes)' : 'Due now, waiting for email sending to work again') : esc(fmtLong(it.at))}</span>
          ${it.dueNow ? '' : `<span class="muted small">${esc(rel(it.at))} · their time ${esc(it.theirTime)}${it.waitsForMorning ? ' (waits for 8am their time)' : ''}</span>`}
          ${it.gap ? `<span class="dim small">${esc(it.gap)}</span>` : ''}
        </div>
        <details class="sched-email">
          <summary><span class="sched-subject">${esc(it.subject)}</span><span class="dim small">${it.startsThread ? 'New email' : 'Reply in the same thread'}</span></summary>
          <pre>${esc(it.body)}</pre>
        </details>
      </li>`).join('')}
    </ol>`;
}

// Pause / Resume / Stop, shown above the list while emails are live.
function renderControls(lead) {
  const acts = seqActionsFor(lead).filter(([k]) => ['pause', 'resume', 'stop'].includes(k));
  if (!acts.length) return '';
  const help = lead.seq_state === 'paused'
    ? 'Resume carries on from the next email. Stop ends this sequence for good (you can still continue it later from here).'
    : 'Pause holds the emails where they are until you press Resume. Stop ends this sequence.';
  return `<div class="sched-controls">
      ${acts.map(([key, a]) => `<button class="btn btn-sm ${a.primary ? '' : 'btn-secondary'}" data-action="${key}">${esc(a.label)}</button>`).join('')}
      <span class="dim small">${esc(help)}</span>
    </div>`;
}

function renderOptions(opts, lead) {
  const cards = [];
  const single = (opts.cont ? 1 : 0) + opts.starts.length === 1;
  if (opts.cont) {
    const c = opts.cont;
    cards.push(`<div class="opt-card">
      <div class="opt-head">
        <div><strong>Continue "${esc(c.seq?.name || 'the sequence')}"</strong>
          <span class="muted small">Picks up at email ${c.from} of ${c.total}. ${c.items.length} email${c.items.length === 1 ? '' : 's'} left.</span></div>
        <button class="btn btn-sm" data-action="continue">Continue</button>
      </div>
      <details ${single ? 'open' : ''}><summary>Preview what would be sent (${c.items.length})</summary>${renderItems(c.items, opts.senderOn)}</details>
    </div>`);
  }
  for (const o of opts.starts) {
    cards.push(`<div class="opt-card">
      <div class="opt-head">
        <div><strong>Start "${esc(o.seq.name)}"</strong>
          <span class="muted small">${o.items.length} email${o.items.length === 1 ? '' : 's'}, from email 1, as a new email thread.</span>
          ${o.hadBefore ? `<span class="warn-text small">They already got ${o.hadBefore} email${o.hadBefore === 1 ? '' : 's'} from this sequence. Starting it again sends them all over from email 1.</span>` : ''}</div>
        <button class="btn btn-sm ${opts.cont ? 'btn-secondary' : ''}" data-start-id="${esc(o.seq.id)}">Start</button>
      </div>
      <details ${single && !o.hadBefore ? 'open' : ''}><summary>Preview what would be sent (${o.items.length})</summary>${renderItems(o.items, opts.senderOn)}</details>
    </div>`);
  }
  if (opts.blocked) {
    const b = opts.blocked;
    cards.push(`<div class="opt-card">
      <p>${esc(b.text)}</p>
      ${b.ways ? `<ul class="opt-ways">${b.ways.map(w => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
      <div class="opt-buttons">
        ${b.moveTo ? `<button class="btn btn-sm" data-move-stage="${esc(b.moveTo)}">Move to ${esc(stageLabel(b.moveTo))}</button>` : ''}
        ${!noEmails(lead) ? `<a class="btn btn-sm btn-secondary" href="#/emails">Open Sequences page</a>` : ''}
      </div>
    </div>`);
  }
  if (!cards.length) return '';
  return `<section class="section sched-options"><h3>What you can do</h3>${cards.join('')}</section>`;
}

export function renderSchedule(plan, lead, opts) {
  const seqName = plan.seq ? esc(plan.seq.name) : 'the sequence';
  const banner = (plan.globalPause
    ? '<div class="sched-banner warn">All emails are paused right now (the switch at the bottom left). Nothing below goes out until sending is turned back on.</div>'
    : '') + (plan.senderOn ? '' : `<div class="sched-banner warn">${esc(plan.senderNote)}</div>`);
  if (!plan.items.length) {
    return `${banner}<div class="sched-empty">
      <p>${esc(plan.note)}</p>
      ${plan.sent.length ? `<p class="muted small">${plan.sent.length} email${plan.sent.length === 1 ? '' : 's'} already went out. They are listed below and in the Overview timeline.</p>` : ''}
    </div>${renderControls(lead)}${opts ? renderOptions(opts, lead) : ''}${renderSent(plan)}`;
  }
  return `${banner}
    <p class="sched-note tone-${plan.tone}">${esc(plan.note)}</p>
    ${renderControls(lead)}
    <p class="muted small">From "${seqName}". Sent from Justin's Outlook to ${esc(lead.email)}.</p>
    ${renderItems(plan.items, plan.senderOn)}
    <p class="dim small">Times are the earliest each email can go out. Each one is counted from when the one before actually sends, so a delay early on pushes the rest back too.</p>
    ${renderSent(plan)}`;
}

function renderSent(plan) {
  if (!plan.sent.length) return '';
  return `<div class="section"><h3>Already sent from this sequence</h3>
    <ul class="sched-sent">${plan.sent.map((a, i) => `<li><span>Email ${i + 1}: ${esc(a.subject || '(no subject)')}</span><span class="dim small">${esc(fmtLong(a.occurred_at))}</span></li>`).join('')}</ul></div>`;
}
