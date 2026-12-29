// Email placeholders, in one place. The preview on the Sequences page and the Emails scheduled tab both use this.
// (The real send happens in n8n "CRM 3", which fills the same two placeholders the same way.)
import { DEFAULT_BOOKING_LINK, BOOKING_LINKS } from './config.js';

export const PLACEHOLDERS = { first_name: 'First name', booking_link: 'Booking link' };

// "sam o'neil" -> "Sam". Falls back to "there" ("Hi there,").
export function firstName(lead) {
  const raw = ((lead?.name || '').trim().split(/\s+/)[0]) || 'there';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

// The sequence's own link wins, then the page they originally booked on, then the default.
export function bookingLinkFor(lead, seq) {
  return (seq && seq.booking_url) || BOOKING_LINKS[lead?.event_type_uri] || DEFAULT_BOOKING_LINK;
}

// Replaces {{key}} (spaces allowed inside the braces) with values[key]. Unknown placeholders are left as they are.
export function fillTemplate(text, values) {
  return String(text || '').replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (m, key) => (key in values ? values[key] : m));
}

// ---------- email threads ----------
// Each email either replies in the thread of the email before it, or goes out as a new email with its own subject
// (sequence_steps.new_thread). The first email that is switched on always starts a thread.
// Replies keep the subject of the email that started their thread, the same as Outlook does.

const stripRe = s => String(s || '').replace(/^\s*(re:\s*)+/i, '').trim();

function activeSorted(steps) {
  return (steps || []).filter(s => s.active).sort((a, b) => a.step - b.step);
}

// Does this email start a new thread?
export function startsThread(step, steps) {
  const first = activeSorted(steps)[0];
  return !first || first.step === step.step || !!step.new_thread;
}

// Subject of the thread that is open after email number `upto` has gone out (null if none yet).
export function threadSubjectAfter(upto, steps) {
  let subj = null;
  for (const s of activeSorted(steps)) {
    if (s.step > upto) break;
    if (startsThread(s, steps)) subj = stripRe(s.subject);
  }
  return subj;
}

// The subject the lead actually sees for this email.
export function subjectFor(step, steps) {
  if (startsThread(step, steps)) return step.subject || 'Following up';
  const prev = activeSorted(steps).filter(s => s.step < step.step).pop();
  return `Re: ${(prev && threadSubjectAfter(prev.step, steps)) || stripRe(step.subject) || 'Following up'}`;
}
