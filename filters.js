// The one definition of a Leads filter: what it can hold, how it turns into a link, and how it reads back.
// The Dashboard builds links with leadsLink(), the Leads page reads them with fromQuery(), and the database
// query is built from the same object in api.js (withFilter). To add a filter: add a field here (EMPTY,
// toQuery, fromQuery, describe), one line in api.js withFilter, and one control in views/leads.js.
import { stageLabel } from './stages.js';

// Use for "no campaign" / "no ad set" / "no ad": the lead has no tag at all.
export const NONE = '__none__';

export const EMPTY = Object.freeze({
  statuses: [], sources: [], seqStates: [], needsReply: false,
  campaign: null, adset: null, ad: null,
  bookedFrom: null, bookedTo: null,
  showed: false, missed: false, wonBack: false, rescheduled: false, applied: false, hasBooking: false
});

export function blankFilter() {
  return { ...EMPTY, statuses: [], sources: [], seqStates: [] };
}

export function isEmpty(f) {
  return activeCount(f) === 0;
}

export function activeCount(f) {
  return describe(f).length;
}

const list = s => (s ? s.split(',').map(decodeURIComponent).filter(Boolean) : []);
const csv = a => a.map(encodeURIComponent).join(',');

export function toQuery(f) {
  const p = [];
  const add = (k, v) => p.push(`${k}=${encodeURIComponent(v)}`);
  if (f.statuses?.length) p.push(`stage=${csv(f.statuses)}`);
  if (f.sources?.length) p.push(`source=${csv(f.sources)}`);
  if (f.seqStates?.length) p.push(`seq=${csv(f.seqStates)}`);
  if (f.needsReply) add('reply', 1);
  if (f.campaign) add('campaign', f.campaign);
  if (f.adset) add('adset', f.adset);
  if (f.ad) add('ad', f.ad);
  if (f.bookedFrom) add('from', f.bookedFrom);
  if (f.bookedTo) add('to', f.bookedTo);
  if (f.showed) add('showed', 1);
  if (f.missed) add('missed', 1);
  if (f.wonBack) add('wonback', 1);
  if (f.rescheduled) add('resched', 1);
  if (f.applied) add('applied', 1);
  if (f.hasBooking) add('booked', 1);
  return p.join('&');
}

export function fromQuery(query) {
  const q = new URLSearchParams(query || '');
  const f = blankFilter();
  f.statuses = list(q.get('stage'));
  f.sources = list(q.get('source'));
  f.seqStates = list(q.get('seq'));
  f.needsReply = q.get('reply') === '1';
  f.campaign = q.get('campaign') || null;
  f.adset = q.get('adset') || null;
  f.ad = q.get('ad') || null;
  f.bookedFrom = q.get('from') || null;
  f.bookedTo = q.get('to') || null;
  f.showed = q.get('showed') === '1';
  f.missed = q.get('missed') === '1';
  f.wonBack = q.get('wonback') === '1';
  f.rescheduled = q.get('resched') === '1';
  f.applied = q.get('applied') === '1';
  f.hasBooking = q.get('booked') === '1';
  return f;
}

// A link to the Leads page with this filter switched on.
export function leadsLink(f) {
  const q = toQuery(f);
  return `#/leads?${q || 'all=1'}`; // always carries a query, so "all leads" also clears an old filter
}

const day = iso => new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const tag = v => (v === NONE ? 'none' : v);

// The active filters in words, one entry per removable tag: { key, label }.
export function describe(f) {
  const out = [];
  if (f.needsReply) out.push({ key: 'needsReply', label: 'Needs your reply' });
  if (f.seqStates?.includes('running')) out.push({ key: 'seqStates', label: 'Emails running' });
  if (f.statuses?.length) out.push({ key: 'statuses', label: `Stage: ${f.statuses.map(stageLabel).join(', ')}` });
  if (f.sources?.length) out.push({ key: 'sources', label: `Source: ${f.sources.join(', ')}` });
  if (f.campaign) out.push({ key: 'campaign', label: f.campaign === NONE ? 'No campaign' : `Campaign: ${f.campaign}` });
  if (f.adset) out.push({ key: 'adset', label: `Ad set: ${tag(f.adset)}` });
  if (f.ad) out.push({ key: 'ad', label: `Ad: ${tag(f.ad)}` });
  if (f.bookedFrom || f.bookedTo) {
    out.push({ key: 'booked', label: `Came in ${f.bookedFrom && f.bookedTo ? `${day(f.bookedFrom)} to ${day(f.bookedTo)}` : f.bookedFrom ? `since ${day(f.bookedFrom)}` : `until ${day(f.bookedTo)}`}` });
  }
  if (f.showed) out.push({ key: 'showed', label: 'Showed up' });
  if (f.missed) out.push({ key: 'missed', label: 'Missed a call' });
  if (f.wonBack) out.push({ key: 'wonBack', label: 'Won back' });
  if (f.rescheduled) out.push({ key: 'rescheduled', label: 'Rescheduled their call' });
  if (f.applied) out.push({ key: 'applied', label: 'Filled in the coaching-call form' });
  if (f.hasBooking) out.push({ key: 'hasBooking', label: 'Booked a call' });
  return out;
}

// Remove one tag (the key from describe()). Removing a campaign also clears its ad set and ad.
export function without(f, key) {
  const n = { ...f, statuses: [...f.statuses], sources: [...f.sources], seqStates: [...f.seqStates] };
  if (key === 'booked') { n.bookedFrom = null; n.bookedTo = null; }
  else if (key === 'campaign') { n.campaign = null; n.adset = null; n.ad = null; }
  else if (key === 'adset') { n.adset = null; n.ad = null; }
  else if (Array.isArray(n[key])) n[key] = [];
  else n[key] = EMPTY[key];
  return n;
}
