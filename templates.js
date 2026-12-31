// Email placeholders, in one place. The preview on the Sequences page and the Emails scheduled tab both use this.
// (The real send happens in n8n "CRM 3", which fills the same two placeholders the same way.)
import { DEFAULT_BOOKING_LINK, BOOKING_LINKS } from './config.js';

export const PLACEHOLDERS = { first_name: 'First name', booking_link: 'Booking link' };
// Extra placeholders for "before the call" reminders (Upcoming stage). CRM 3 fills them from the lead's booking.
export const REMINDER_PLACEHOLDERS = { call_time: 'Call time', join_link: 'Zoom link', reschedule_link: 'Reschedule link' };
// What the preview shows for them.
export const REMINDER_SAMPLE = {
  call_time: 'Thursday, January 7 at 10:00 AM CST',
  join_link: 'us06web.zoom.us/j/12345678901',
  reschedule_link: 'calendly.com/reschedulings/...'
};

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

// ---------- "before the call" reminders ----------
// Same rules as the database (private.crm_reminder_at): a reminder set N hours before the call goes out then,
// unless that is outside 8am-7:59pm in the lead's time zone. Then it moves to 8am that morning (only if that is
// still 30+ minutes before the call) or 7:30pm the evening before, whichever is closer.

function clockParts(date, tz) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' }).formatToParts(date);
  const get = t => Number(parts.find(p => p.type === t)?.value || 0);
  return { h: get('hour') % 24, m: get('minute'), s: get('second') };
}

export function reminderAt(start, hours, tz, now = new Date()) {
  const H = 3600000;
  const t = new Date(start.getTime() - Number(hours) * H);
  const { h, m, s } = clockParts(t, tz);
  if (h >= 8 && h <= 19) return t;
  const midnight = t.getTime() - ((h * 60 + m) * 60 + s) * 1000 - t.getMilliseconds();
  const fwd = new Date(midnight + (h < 8 ? 8 : 32) * H);
  const back = new Date(midnight + (h < 8 ? -4.5 : 19.5) * H);
  if (fwd.getTime() <= start.getTime() - 30 * 60000 && (back < now || fwd - t <= t - back)) return fwd;
  return back;
}

// The reminders still to come for a call: [{ step, at }]. Ones whose time has passed are left out (skipped).
export function upcomingReminders(start, tz, steps, afterStep = 0, now = new Date()) {
  if (!start || start <= now) return [];
  return (steps || [])
    .filter(s => s.active && s.step > afterStep && s.before_hours != null)
    .sort((a, b) => a.step - b.step)
    .map(s => ({ step: s.step, at: reminderAt(start, s.before_hours, tz, now) }))
    .filter(r => r.at > new Date(now.getTime() - 5 * 60000) && r.at < start);
}

// "Thursday, January 7 at 10:00 AM CST", in the lead's own time zone (CRM 3 writes it the same way).
export function callTimeText(start, tz) {
  if (!start) return '';
  return new Date(start).toLocaleString('en-US', { timeZone: tz, weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
}

// 168 -> "7 days before", 2 -> "2 hours before", 1.5 -> "1.5 hours before".
export function beforeText(hours) {
  const n = Number(hours) || 0;
  const fmt = x => (Number.isInteger(x) ? String(x) : x.toFixed(1));
  if (n >= 24 && n % 24 === 0) return `${n / 24} day${n === 24 ? '' : 's'} before`;
  return `${fmt(n)} hour${n === 1 ? '' : 's'} before`;
}
