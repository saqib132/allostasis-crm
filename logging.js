// Logging things by hand: a meeting, a call, an email or a message (text, DM) that the automations
// did not pick up. Each one goes on the lead's timeline with the real date it happened.
import { logManualActivity } from './api.js';
import { esc, toast, formModal } from './ui.js';

export const LOG_KINDS = {
  meeting: { button: 'Log meeting', title: 'Log a meeting' },
  call:    { button: 'Log call',    title: 'Log a phone call' },
  email:   { button: 'Log email',   title: 'Log an email' },
  message: { button: 'Log message', title: 'Log a text or DM' }
};

// yyyy-MM-ddTHH:mm in the viewer's local time, for <input type="datetime-local">.
function localNow() {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
}

const select = (id, label, options) => `<label class="field"><span>${esc(label)}</span><select id="${id}">${options.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('')}</select></label>`;
const when = label => `<label class="field"><span>${esc(label)}</span><input type="datetime-local" id="lg-when" value="${localNow()}" required></label>`;
const notes = (label, placeholder, rows = 4) => `<label class="field"><span>${esc(label)}</span><textarea id="lg-body" rows="${rows}" maxlength="20000" placeholder="${esc(placeholder)}"></textarea></label>`;

function fieldsFor(kind) {
  switch (kind) {
    case 'meeting': return `
      ${when('When was it')}
      <div class="field-row">
        ${select('lg-outcome', 'What happened', [['met', 'We met'], ['no_show', "They didn't show"], ['rescheduled', 'Rescheduled'], ['canceled', 'Canceled']])}
        ${select('lg-channel', 'Where', [['Zoom', 'Zoom'], ['Phone', 'Phone'], ['In person', 'In person'], ['Other', 'Other']])}
      </div>
      ${notes('Notes', 'What you talked about, next steps')}`;
    case 'call': return `
      ${when('When was it')}
      <div class="field-row">
        ${select('lg-direction', 'Who called', [['out', 'We called them'], ['in', 'They called us']])}
        ${select('lg-outcome', 'What happened', [['talked', 'Talked'], ['no_answer', 'No answer'], ['voicemail', 'Left a voicemail'], ['wrong_number', 'Wrong number']])}
      </div>
      ${notes('Notes', 'What was said, next steps')}`;
    case 'email': return `
      ${when('When was it sent')}
      ${select('lg-direction', 'Who sent it', [['in', 'They emailed us'], ['out', 'We emailed them']])}
      <label class="field"><span>Subject</span><input type="text" id="lg-subject" maxlength="300"></label>
      ${notes('Email', 'Paste the email here', 6)}`;
    case 'message': return `
      ${when('When was it sent')}
      <div class="field-row">
        ${select('lg-channel', 'Where', [['Text', 'Text message'], ['WhatsApp', 'WhatsApp'], ['Instagram', 'Instagram DM'], ['Facebook', 'Facebook Messenger'], ['LinkedIn', 'LinkedIn'], ['Other', 'Other']])}
        ${select('lg-direction', 'Who sent it', [['in', 'They messaged us'], ['out', 'We messaged them']])}
      </div>
      ${notes('Message', 'Paste the message here', 5)}`;
  }
  return '';
}

export async function logActivityFor(lead, kind) {
  const k = LOG_KINDS[kind];
  if (!k) return false;
  const live = ['running', 'paused'].includes(lead.seq_state);
  const stopDefault = kind === 'email' || kind === 'message';
  const html = fieldsFor(kind) + (live ? `
    <label class="check-row"><input type="checkbox" id="lg-stop" ${stopDefault ? 'checked' : ''}>
      <span>Stop the follow-up emails to them<em>They are getting automatic emails right now. Tick this if they replied or you are now talking to them.</em></span></label>` : '');

  const values = await formModal({
    title: k.title,
    html,
    yes: 'Save to timeline',
    read: root => {
      const whenVal = root.querySelector('#lg-when')?.value;
      if (!whenVal) return { error: 'Pick when it happened.' };
      const at = new Date(whenVal);
      if (isNaN(at)) return { error: 'That date does not look right.' };
      const body = root.querySelector('#lg-body')?.value || '';
      const subject = root.querySelector('#lg-subject')?.value || '';
      if ((kind === 'email' || kind === 'message') && !body.trim() && !subject.trim()) return { error: 'Paste the message, or at least a subject.' };
      return {
        p_occurred_at: at.toISOString(),
        p_direction: root.querySelector('#lg-direction')?.value || null,
        p_outcome: root.querySelector('#lg-outcome')?.value || null,
        p_channel: root.querySelector('#lg-channel')?.value || null,
        p_subject: subject || null,
        p_body: body || null,
        p_stop_emails: !!root.querySelector('#lg-stop')?.checked
      };
    }
  });
  if (!values) return false;
  try {
    const r = await logManualActivity(lead.id, kind, values);
    toast(r?.stopped ? `Saved. Emails from "${r.stopped}" stopped.` : 'Saved to the timeline');
    window.dispatchEvent(new CustomEvent('crm:changed'));
    return true;
  } catch (e) {
    toast('Could not save: ' + e.message);
    return false;
  }
}
