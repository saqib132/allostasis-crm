// Setting or changing a lead's call time by hand: for calls Justin moved or booked outside Calendly
// (his calendar, a text, a phone call). Same database function Claude uses: crm_move_call.
import { moveCall } from './api.js';
import { esc, toast, formModal, zonedToDate, dateToZoned, fmtIn, validTz, stageLabel } from './ui.js';

const JUSTIN_TZ = 'America/Chicago';

function zoneOptions(lead) {
  const mine = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const opts = [[JUSTIN_TZ, "Justin's time (US Central)"]];
  if (mine && mine !== JUSTIN_TZ) opts.push([mine, `Your time (${mine.replace(/_/g, ' ')})`]);
  const theirs = lead.timezone && validTz(lead.timezone) === lead.timezone ? lead.timezone : null;
  if (theirs && !opts.some(([z]) => z === theirs)) opts.push([theirs, `Their time (${theirs.replace(/_/g, ' ')})`]);
  return opts;
}

export async function moveCallFor(lead) {
  const zones = zoneOptions(lead);
  const hasCall = !!lead.meeting_start_time;
  const future = hasCall && new Date(lead.meeting_start_time) > new Date();
  const moving = lead.status !== 'booked' && lead.status !== 'client';
  const live = ['running', 'paused'].includes(lead.seq_state);
  const note = [
    hasCall ? `Call right now: ${esc(fmtIn(lead.meeting_start_time, JUSTIN_TZ))}.` : 'No call on the books right now.',
    moving ? `This moves them from ${esc(stageLabel(lead.status))} to Upcoming${live ? ' and stops the follow-up emails they are getting' : ''}. No emails are sent.` : '',
    lead.status === 'no_show' ? 'It counts as a rebook (won back).' : '',
    'Slack asks "did they show up?" 30 minutes after the new time.'
  ].filter(Boolean).join(' ');

  const html = `
    <p class="muted small">${note}</p>
    <div class="field-row">
      <label class="field"><span>New call time</span><input type="datetime-local" id="mc-when" required value="${future ? dateToZoned(lead.meeting_start_time, JUSTIN_TZ) : ''}"></label>
      <label class="field"><span>Time zone of that time</span><select id="mc-tz">${zones.map(([z, t]) => `<option value="${esc(z)}">${esc(t)}</option>`).join('')}</select></label>
    </div>
    <p class="muted small" id="mc-preview" aria-live="polite"></p>
    <label class="field"><span>Reason (optional)</span><input type="text" id="mc-reason" maxlength="500" placeholder="e.g. Justin moved it, they asked for a later slot"></label>
    ${hasCall && lead.calendly_invitee_uri && future ? '<p class="muted small">Their Calendly booking stays in Calendly, so Calendly may still send them reminders for the old time. Cancel it in Calendly if you want those to stop. That will not undo the new time here.</p>' : ''}`;

  // Live "that is ... for you / for them" line under the picker.
  const wire = () => {
    const root = document.getElementById('form-overlay');
    if (!root) return;
    const when = root.querySelector('#mc-when'), tz = root.querySelector('#mc-tz'), out = root.querySelector('#mc-preview');
    let prevTz = tz.value;
    const show = () => {
      const d = zonedToDate(when.value, tz.value);
      if (!d) { out.textContent = ''; return; }
      const others = [...new Set([JUSTIN_TZ, Intl.DateTimeFormat().resolvedOptions().timeZone, lead.timezone && validTz(lead.timezone)].filter(Boolean))];
      out.textContent = others.map(z => fmtIn(d, z)).join('  ·  ');
    };
    // Switching the zone keeps the same moment, so the clock time in the box changes with it.
    tz.onchange = () => { const d = zonedToDate(when.value, prevTz); if (d) when.value = dateToZoned(d, tz.value); prevTz = tz.value; show(); };
    when.oninput = show;
    show();
  };
  setTimeout(wire, 0);

  const values = await formModal({
    title: hasCall ? 'Change call time' : 'Set call time',
    html,
    yes: 'Save new time',
    read: root => {
      const d = zonedToDate(root.querySelector('#mc-when').value, root.querySelector('#mc-tz').value);
      if (!d || isNaN(d)) return { error: 'Pick the new date and time.' };
      if (d < Date.now() - 14 * 864e5) return { error: 'That is more than 14 days ago. Log it as a meeting instead.' };
      if (d > Date.now() + 365 * 864e5) return { error: 'That is more than a year away.' };
      return { start: d.toISOString(), reason: root.querySelector('#mc-reason').value.trim() };
    }
  });
  if (!values) return false;
  try {
    const r = await moveCall(lead.id, values.start, values.reason);
    if (r?.action === 'unchanged') toast('That is already their call time.');
    else {
      let msg = `Call ${r?.action === 'rescheduled' ? 'moved' : 'set'} to ${fmtIn(values.start, JUSTIN_TZ)}`;
      if (r?.moved_to_upcoming) msg += '. Moved to Upcoming';
      if (r?.stopped) msg += `, stopped "${r.stopped}"`;
      if (r?.old_calendly_booking_upcoming) msg += '. Their old Calendly booking is still in Calendly';
      toast(msg);
    }
    window.dispatchEvent(new CustomEvent('crm:changed'));
    return true;
  } catch (e) {
    toast('Could not save: ' + e.message);
    return false;
  }
}
