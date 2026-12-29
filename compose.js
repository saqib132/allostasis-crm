// Writing an email inside the CRM. The CRM only queues it: n8n "CRM 7" sends it from Justin's Outlook
// a few seconds later and saves it on the lead's timeline once Outlook accepts it. Replies stay in the
// same Outlook thread, so the lead sees one normal conversation.
import { queueEmail } from './api.js';
import { esc, toast, formModal } from './ui.js';
import { DEFAULT_BOOKING_LINK, BOOKING_LINKS } from './config.js';

const firstName = lead => {
  const n = String(lead.name || '').trim().split(/\s+/)[0] || '';
  return n ? n.charAt(0).toUpperCase() + n.slice(1) : '';
};
const bookingLink = lead => BOOKING_LINKS[lead.event_type_uri] || DEFAULT_BOOKING_LINK;
const re = s => (/^re:/i.test(s || '') ? s : 'Re: ' + (s || '(no subject)'));

// lead: the lead. acts: their timeline, newest first. replyTo: the email (activity) being answered, or null.
export async function composeEmail(lead, acts, replyTo = null) {
  const live = ['running', 'paused', 'replied'].includes(lead.seq_state);
  const lastSent = acts.find(a => ['email_sent', 'email_sent_crm', 'email_sent_outlook'].includes(a.type) && a.subject);
  const threadSubject = lastSent ? re(lastSent.subject) : '';
  const canThread = !replyTo && !!lead.outlook_conversation_id;
  const to = replyTo ? (replyTo.meta?.from || lead.email) : lead.email;
  const hi = firstName(lead) ? `Hi ${firstName(lead)},\n\n` : '';

  const html = `
    <p class="compose-meta"><span>To</span>${esc(to)}</p>
    ${replyTo ? `<p class="compose-meta"><span>Subject</span>${esc(re(replyTo.subject))}</p>
      ${replyTo.body ? `<details class="compose-quote"><summary>Their email</summary><pre>${esc(replyTo.body)}</pre></details>` : ''}` : ''}
    ${canThread ? `<label class="field"><span>Send as</span><select id="cp-kind">
        <option value="thread">A reply in your email thread with them${threadSubject ? ` (${esc(threadSubject)})` : ''}</option>
        <option value="new">A new email with its own subject</option>
      </select></label>` : ''}
    ${replyTo ? '' : `<label class="field" id="cp-subject-row" ${canThread ? 'hidden' : ''}><span>Subject</span><input type="text" id="cp-subject" maxlength="300"></label>`}
    <div class="field">
      <span class="field-label-row">Email <button type="button" class="link small" id="cp-link">Insert booking link</button></span>
      <textarea id="cp-body" rows="10" maxlength="20000">${esc(hi)}</textarea>
    </div>
    ${live ? `<label class="check-row"><input type="checkbox" id="cp-stop" ${replyTo ? 'checked' : ''}>
      <span>Stop the follow-up emails to them<em>Their automatic emails are still set up. Tick this if you are now talking to them yourself.</em></span></label>` : ''}
    <p class="compose-note">Sent from Justin's Outlook within a few seconds, then saved on their timeline.</p>`;

  const pending = formModal({
    title: replyTo ? `Reply to ${lead.name || lead.email}` : `Email ${lead.name || lead.email}`,
    html,
    yes: 'Send email',
    read: root => {
      const body = root.querySelector('#cp-body').value.trim();
      const kind = replyTo ? 'reply' : (root.querySelector('#cp-kind')?.value || 'new');
      const subject = kind === 'new' ? root.querySelector('#cp-subject').value.trim() : kind === 'thread' ? threadSubject : null;
      if (kind === 'new' && !subject) return { error: 'Add a subject.' };
      if (!body || body === hi.trim()) return { error: 'Write your email before sending.' };
      return { body, subject, newThread: kind === 'new', stopEmails: !!root.querySelector('#cp-stop')?.checked };
    }
  });

  // formModal has drawn the form by now: wire the extras.
  const root = document.getElementById('form-overlay');
  root.querySelector('form').classList.add('modal-compose');
  const box = root.querySelector('#cp-body');
  box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
  root.querySelector('#cp-kind')?.addEventListener('change', e => {
    const row = root.querySelector('#cp-subject-row');
    row.hidden = e.target.value !== 'new';
    if (!row.hidden) row.querySelector('input').focus();
  });
  root.querySelector('#cp-link').onclick = () => {
    const link = bookingLink(lead);
    const at = box.selectionStart ?? box.value.length;
    box.setRangeText(link, at, box.selectionEnd ?? at, 'end');
    box.focus();
  };

  const v = await pending;
  if (!v) return false;
  try {
    await queueEmail({ leadId: lead.id, body: v.body, subject: v.subject, replyTo: replyTo?.id || null, newThread: v.newThread, stopEmails: v.stopEmails });
    toast('Sending from Outlook…');
    window.dispatchEvent(new CustomEvent('crm:changed'));
    return true;
  } catch (e) {
    toast('Could not send: ' + e.message);
    return false;
  }
}
