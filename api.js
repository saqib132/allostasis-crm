// All talking to the database lives here, so views never build queries by hand.
// Every list is paged and filtered by the database, not the browser, so it stays fast with thousands of leads.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
import { NONE } from './filters.js';

export const db = createClient(SUPABASE_URL, SUPABASE_KEY);

// Who is signed in (set at boot). Used to stamp manual changes in the timeline.
export const me = { email: '' };

// Only the columns lists need. The big ones (Calendly answers) load when a lead is opened.
const LIST_COLUMNS = 'id,email,name,status,seq_id,seq_state,needs_reply,sequence_step,next_send_at,last_sent_at,no_show_at,meeting_start_time,attendance_asked_at,utm_campaign,utm_medium,utm_term,utm_content,utm_source,source,showed_at,won_back_at,stop_reason,outlook_conversation_id,timezone,seq_skipped,booked_at,reschedule_count,last_rescheduled_at,paid_cents,updated_at,created_at';

// Search text goes into a filter string, so strip characters that have meaning in that syntax.
function cleanSearch(text) {
  return String(text || '').replace(/[,()"\\%*]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

function withSearch(query, search) {
  const s = cleanSearch(search);
  return s ? query.or(`name.ilike.%${s}%,email.ilike.%${s}%`) : query;
}

function check({ data, error, count }) {
  if (error) throw error;
  return { data, count };
}

export async function fetchStats() {
  return check(await db.rpc('crm_stats')).data;
}

// The one place a Leads filter (see filters.js) becomes a database query. Lists, counts and exports all use it.
// Tags are stored trimmed, with blank saved as empty (null), so "no campaign" is simply "is null".
function byTag(q, column, value) {
  if (!value) return q;
  return value === NONE ? q.is(column, null) : q.eq(column, value);
}

function withFilter(q, f = {}) {
  if (f.statuses?.length) q = q.in('status', f.statuses);
  if (f.seqStates?.length) q = q.in('seq_state', f.seqStates);
  if (f.needsReply) q = q.eq('needs_reply', true);
  if (f.sources?.length) q = q.in('source', f.sources);
  q = byTag(q, 'utm_campaign', f.campaign);
  q = byTag(q, 'utm_term', f.adset);
  q = byTag(q, 'utm_content', f.ad);
  // came_in_at = when they booked, or when they filled in the form if they never booked (same date the Dashboard uses).
  if (f.bookedFrom) q = q.gte('came_in_at', f.bookedFrom);
  if (f.bookedTo) q = q.lte('came_in_at', f.bookedTo);
  if (f.showed) q = q.not('showed_at', 'is', null);
  if (f.missed) q = q.not('no_show_at', 'is', null);
  if (f.wonBack) q = q.not('won_back_at', 'is', null);
  if (f.rescheduled) q = q.gt('reschedule_count', 0);
  if (f.applied) q = q.not('applied_at', 'is', null);
  if (f.hasBooking) q = q.not('booked_at', 'is', null);
  return q;
}

// Choices for the filter panel: every source, and every campaign > ad set > ad, with counts.
export async function fetchFilterOptions() {
  return check(await db.rpc('crm_filter_options')).data;
}

// The one way lists are sorted: chosen column, empty values last, then id as a tie-breaker in the same direction.
// The database has an index for exactly this shape on every sortable column, so sorting stays instant at any size.
function sorted(q, column, ascending) {
  return q.order(column, { ascending, nullsFirst: false }).order('id', { ascending });
}

// withCount: false skips counting (the caller already knows the total, e.g. from the stats bar).
export async function fetchLeads({ search, filter, sort, dir, page, pageSize, withCount = true }) {
  let q = db.from('leads').select(LIST_COLUMNS, withCount ? { count: 'exact' } : undefined);
  q = withSearch(q, search);
  q = withFilter(q, filter);
  q = sorted(q, sort, dir === 'asc');
  const from = page * pageSize;
  const { data, count } = check(await q.range(from, from + pageSize - 1));
  return { rows: data, total: count ?? null };
}

export async function fetchColumn({ statuses, search, order, limit }) {
  let q = db.from('leads').select(LIST_COLUMNS, { count: 'exact' }).in('status', statuses);
  q = withSearch(q, search);
  q = sorted(q, order[0], order[1]).limit(limit);
  const { data, count } = check(await q);
  return { rows: data, total: count ?? 0 };
}

export async function fetchLead(id) {
  return check(await db.from('leads').select('*').eq('id', id).maybeSingle()).data;
}

// Stripe payments for one lead, newest first (written only by the Stripe workflow in n8n).
export async function fetchPayments(leadId) {
  return check(await db.from('payments').select('id,amount_cents,refunded_cents,currency,product,paid_at,refunded_at,receipt_url').eq('lead_id', leadId).order('paid_at', { ascending: false })).data;
}

// The saved AI summary for one lead (or null). Written only by the lead-summary Edge Function.
export async function fetchSummary(leadId) {
  return check(await db.from('lead_summaries').select('summary,model,based_on_activity_at,created_at').eq('lead_id', leadId).maybeSingle()).data;
}

// Ask the lead-summary function to (re)write the summary. force: write a new one even if nothing changed.
export async function summarizeLead(leadId, force = false) {
  const { data, error } = await db.functions.invoke('lead-summary', { body: { lead_id: leadId, force } });
  if (error) {
    let msg = error.message;
    try { msg = (await error.context.json()).error || msg; } catch { /* keep the generic message */ }
    throw new Error(msg);
  }
  return data;
}

export async function fetchActivities(leadId) {
  return check(await db.from('activities').select('*').eq('lead_id', leadId).order('occurred_at', { ascending: false }).limit(200)).data;
}

// metaTo: stage changes into that stage (plus old-style entries of the same name, e.g. 'no_show').
function feedQuery({ types, metaTo }) {
  let q = db.from('activities').select('id,type,subject,body,meta,occurred_at,lead_id,leads(name,email)');
  if (types?.length) q = q.in('type', types);
  if (metaTo && /^[a-z_]+$/.test(metaTo)) q = q.or(`type.eq.${metaTo},and(type.eq.stage_changed,meta->>to.eq.${metaTo})`);
  return q;
}

export async function fetchFeed({ types, metaTo, before, limit = 40 }) {
  let q = feedQuery({ types, metaTo });
  if (before) q = q.lt('occurred_at', before);
  return check(await q.order('occurred_at', { ascending: false }).limit(limit)).data;
}

// Export: every activity matching the filter (since = only from that date on), newest first.
export async function fetchAllActivities({ types, metaTo, since }) {
  const rows = await fetchAllPages(() => {
    const q = feedQuery({ types, metaTo });
    return since ? q.gte('occurred_at', since) : q;
  });
  return rows.sort((a, b) => (a.occurred_at < b.occurred_at ? 1 : a.occurred_at > b.occurred_at ? -1 : 0));
}

// The one "get everything" loop used by every export. It walks the table by id, 1,000 rows at a time,
// starting each page right after the last id it saw. That stays fast at any size (page 500 is as quick as
// page 1), unlike "skip the first N rows", which gets slower the deeper it goes.
// build() returns a fresh filtered query each time.
export async function fetchAllPages(build, { pageSize = 1000, max = 1000000 } = {}) {
  const out = [];
  let last = null;
  while (out.length < max) {
    let q = build();
    if (last) q = q.gt('id', last);
    const { data } = check(await q.order('id').limit(pageSize));
    out.push(...data);
    if (data.length < pageSize) break;
    last = data[data.length - 1].id;
  }
  return out;
}

// ---------- calendar ----------
// Calendly meetings (every event type, straight from the bookings archive) with the lead each one belongs to.
const MEETING_COLUMNS = 'invitee_uri,lead_id,email,name,event_type_name,start_time,end_time,invitee_status,rescheduled,no_show,cancel_reason,join_url,booked_at,moved_by_hand_at,moved_to,lead:leads(id,name,email,status,showed_at,no_show_at,meeting_start_time,reschedule_count,last_rescheduled_at)';

export async function fetchMeetings({ from, to, limit = 1000 }) {
  let q = db.from('calendly_bookings').select(MEETING_COLUMNS);
  if (from) q = q.gte('start_time', from);
  if (to) q = q.lt('start_time', to);
  const rows = check(await q.order('start_time').limit(limit)).data;
  // A booking saved a moment before its lead existed has no lead link yet: match those by email.
  const loose = [...new Set(rows.filter(r => !r.lead && r.email).map(r => r.email.toLowerCase()))];
  if (loose.length) {
    const { data } = check(await db.from('leads').select('id,name,email,status,showed_at,no_show_at,meeting_start_time,reschedule_count,last_rescheduled_at').in('email', loose));
    const byEmail = new Map(data.map(l => [l.email.toLowerCase(), l]));
    rows.forEach(r => { if (!r.lead) r.lead = byEmail.get((r.email || '').toLowerCase()) || null; });
  }
  // Calls set or moved by hand (no Calendly booking at that time): shown as meetings too.
  let mq = db.from('leads').select('id,name,email,status,showed_at,no_show_at,meeting_start_time,reschedule_count,last_rescheduled_at,event_type_name')
    .eq('call_set_by_hand', true).not('meeting_start_time', 'is', null);
  if (from) mq = mq.gte('meeting_start_time', from);
  if (to) mq = mq.lt('meeting_start_time', to);
  const manual = check(await mq.limit(500)).data;
  manual.forEach(l => rows.push({
    invitee_uri: 'hand:' + l.id, lead_id: l.id, email: l.email, name: l.name, event_type_name: l.event_type_name,
    start_time: l.meeting_start_time, end_time: new Date(new Date(l.meeting_start_time).getTime() + 15 * 60000).toISOString(),
    invitee_status: 'active', rescheduled: false, no_show: false, cancel_reason: null, join_url: null, booked_at: null,
    by_hand: true, lead: l
  }));
  if (manual.length) rows.sort((a, b) => new Date(a.start_time) - new Date(b.start_time));
  return rows;
}

// Sorts rows in the browser the same way the database does: chosen column, empty values last.
export function sortRows(rows, column, ascending) {
  const dir = ascending ? 1 : -1;
  return rows.sort((a, b) => {
    const x = a[column], y = b[column];
    if (x == null && y == null) return 0;
    if (x == null) return 1;
    if (y == null) return -1;
    return (x < y ? -1 : x > y ? 1 : 0) * dir || (a.id < b.id ? -1 : 1) * dir;
  });
}

// ---------- sequences ----------
// Kept in memory so lists can show "email 2 of 5" and sequence names without extra lookups.
export const seqStore = { list: [], byId: new Map(), loaded: false };

export async function loadSequences() {
  const { data } = check(await db.from('sequences')
    .select('id,name,stage,timing,auto_start,active,booking_url,created_at,updated_at,sequence_steps(step,active,before_hours)')
    .order('stage').order('created_at'));
  seqStore.list = data.map(s => ({
    ...s,
    total: (s.sequence_steps || []).filter(x => x.active).length,
    count: (s.sequence_steps || []).length
  }));
  seqStore.byId = new Map(seqStore.list.map(s => [s.id, s]));
  seqStore.loaded = true;
  return seqStore.list;
}

export function autoSequenceFor(stage) {
  return seqStore.list.find(s => s.stage === stage && s.auto_start && s.active && s.total > 0) || null;
}

export async function createSequence(fields) {
  return check(await db.from('sequences').insert(fields).select('id').single()).data;
}

export async function updateSequence(id, patch) {
  check(await db.from('sequences').update(patch).eq('id', id));
}

export async function deleteSequence(id) {
  check(await db.from('sequences').delete().eq('id', id));
}

// How many leads are getting (or paused on) this sequence right now.
export async function countOnSequence(seqId) {
  const { count } = check(await db.from('leads').select('id', { count: 'exact', head: true })
    .eq('seq_id', seqId).in('seq_state', ['running', 'paused']));
  return count || 0;
}

// Results for one sequence (or all when seqId is null): who was added, who replied, who booked.
// "from" limits it to people added on or after that date.
export async function fetchSequenceStats(seqId, from = null) {
  return check(await db.rpc('crm_sequence_stats', { p_seq_id: seqId, p_from: from })).data || [];
}

export async function fetchSteps(seqId) {
  return check(await db.from('sequence_steps').select('*').eq('seq_id', seqId).order('step')).data;
}

// Steps for several sequences in one request, grouped by sequence id.
export async function fetchStepsFor(seqIds) {
  const out = {};
  if (!seqIds.length) return out;
  const { data } = check(await db.from('sequence_steps').select('*').in('seq_id', seqIds).order('step'));
  for (const s of data) (out[s.seq_id] ||= []).push(s);
  return out;
}

export async function saveStep(seqId, step, patch) {
  check(await db.from('sequence_steps').update(patch).eq('seq_id', seqId).eq('step', step));
}

export async function addStep(seqId, fields) {
  check(await db.from('sequence_steps').insert({ seq_id: seqId, ...fields }));
}

export async function deleteStep(seqId, step) {
  check(await db.from('sequence_steps').delete().eq('seq_id', seqId).eq('step', step));
}

// ---------- lead changes go through database functions, so the rules live in one place ----------
// mode: 'restart' (from email 1), 'resume' (where it left off), 'none' (send nothing), or null (start only if never had it).
export async function setStage(leadId, stage, mode = null) {
  return check(await db.rpc('crm_set_stage', { p_lead_id: leadId, p_stage: stage, p_source: 'crm', p_mode: mode })).data;
}

// For each lead, the last email number already sent from one sequence (leads who never had it are left out).
// Used to ask "start over or continue?" when moving leads into a stage they were in before.
export async function fetchSentSteps(leadIds, seqId) {
  const last = new Map();
  for (let i = 0; i < leadIds.length; i += 100) {
    const { data } = check(await db.from('activities').select('lead_id, meta')
      .eq('type', 'email_sent').eq('meta->>seq_id', seqId).in('lead_id', leadIds.slice(i, i + 100)));
    for (const a of data) last.set(a.lead_id, Math.max(last.get(a.lead_id) || 0, Number(a.meta?.step) || 0));
  }
  return last;
}

// ---------- emails written in the CRM ----------
// The CRM only queues the email. n8n "CRM 7" sends it from Justin's Outlook and logs it on the timeline.
export async function queueEmail({ leadId, body, subject = null, replyTo = null, newThread = false, stopEmails = false }) {
  return check(await db.rpc('crm_queue_email', {
    p_lead_id: leadId, p_body: body, p_subject: subject, p_reply_to: replyTo, p_new_thread: newThread, p_stop_emails: stopEmails
  })).data;
}

// Emails still on their way (or failed) for one lead. Sent ones live on the timeline instead.
export async function fetchOutbox(leadId) {
  return check(await db.from('outbox').select('id,mode,to_email,subject,body,reply_to_activity,stop_emails,status,error,created_at')
    .eq('lead_id', leadId).in('status', ['queued', 'sending', 'failed']).order('created_at', { ascending: false }).limit(20)).data;
}

export async function dismissOutbox(id) {
  return check(await db.rpc('crm_outbox_dismiss', { p_id: id })).data;
}

export async function logManualActivity(leadId, kind, values) {
  return check(await db.rpc('crm_log_activity', { p_lead_id: leadId, p_kind: kind, ...values })).data;
}

// Set or change a lead's call time by hand (crm_move_call). startIso is the exact moment (UTC ISO).
export async function moveCall(leadId, startIso, reason) {
  return check(await db.rpc('crm_move_call', { p_lead_id: leadId, p_start: startIso, p_reason: reason || null, p_source: 'crm' })).data;
}

export async function deleteLead(leadId) {
  return check(await db.rpc('crm_delete_lead', { p_lead_id: leadId })).data;
}

export async function sequenceAction(leadId, action, seqId = null) {
  return check(await db.rpc('crm_sequence_action', { p_lead_id: leadId, p_action: action, p_seq_id: seqId })).data;
}

// Only update if the lead is still in the status we saw. n8n may have moved it a second ago,
// and this stops a stale screen from overwriting that.
export async function updateLeadGuarded(id, fromStatus, patch) {
  const { data } = check(await db.from('leads').update(patch).eq('id', id).eq('status', fromStatus).select('id'));
  return data.length > 0;
}

export async function logActivity(leadId, type, meta) {
  check(await db.from('activities').insert({ lead_id: leadId, type, meta }));
}

// A note Justin writes on a lead. Saved as a timeline entry.
export async function addNote(leadId, text) {
  const body = String(text || '').trim().slice(0, 5000);
  if (!body) return;
  check(await db.from('activities').insert({ lead_id: leadId, type: 'note', body, meta: { by: me.email } }));
}

// The one-row settings table: right now just the "pause all emails" switch.
export async function fetchSettings() {
  const { data } = check(await db.from('crm_settings').select('sending_paused,paused_at,paused_by,sender_last_run_at,scheduler_last_run_at,sender_stuck,wake_limit_hit').eq('id', 1).maybeSingle());
  return data || { sending_paused: false };
}

export async function setSendingPaused(paused) {
  check(await db.from('crm_settings').update({
    sending_paused: paused,
    paused_at: paused ? new Date().toISOString() : null,
    paused_by: paused ? me.email : null,
    updated_at: new Date().toISOString()
  }).eq('id', 1));
}

// Export: every lead matching the search and filter, in the same order as the table on screen.
export async function fetchAllLeads({ search, filter, sort, dir }) {
  const rows = await fetchAllPages(() => withFilter(withSearch(db.from('leads').select(LIST_COLUMNS), search), filter));
  return sortRows(rows, sort, dir === 'asc');
}

// ---------- dashboard ----------
// All counting happens in the database function crm_dashboard, so this stays fast at any number of leads.
// from = null means all time. tz = the viewer's time zone, so "per day" matches their calendar.
export async function fetchDashboard({ from = null, to = null } = {}) {
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  return check(await db.rpc('crm_dashboard', { p_from: from, p_to: to, p_tz: tz })).data;
}

// ---------- Meta ads ----------
// Copied from Justin's Meta ad account once a day by n8n (CRM 9) into the meta_* tables. Read only here.
// Tables without an id column page by row position instead of fetchAllPages.
async function allRows(build, pageSize = 1000) {
  const out = [];
  for (let start = 0; ; start += pageSize) {
    const { data } = check(await build().range(start, start + pageSize - 1));
    out.push(...data);
    if (data.length < pageSize) return out;
  }
}

const AD_DAILY_COLUMNS = 'ad_id,date,spend,impressions,reach,clicks,link_clicks,outbound_clicks,landing_page_views,results,result_type,actions,conversions,video,quality_ranking,engagement_rate_ranking,conversion_rate_ranking';

// from = 'YYYY-MM-DD' (ad account time, US Central) or null for everything.
export async function fetchMetaAds({ from = null } = {}) {
  const [campaigns, adsets, ads, conversions, daily, runs] = await Promise.all([
    db.from('meta_campaigns').select('id,name,objective,status,effective_status,buying_type,bid_strategy,daily_budget_cents,lifetime_budget_cents,start_time,stop_time,created_time'),
    db.from('meta_adsets').select('id,campaign_id,name,status,effective_status,optimization_goal,conversion_event,custom_conversion_id,billing_event,bid_strategy,destination_type,daily_budget_cents,lifetime_budget_cents,start_time,end_time,audience_summary,targeting,attribution_spec'),
    db.from('meta_ads').select('id,adset_id,campaign_id,name,status,effective_status,format,title,body,description,cta_type,landing_url,url_tags,image_url,video_id,variants,preview_url,instagram_url,created_time,synced_at'),
    db.from('meta_custom_conversions').select('id,name,custom_event_type,rule,description'),
    allRows(() => { const q = db.from('meta_ad_daily').select(AD_DAILY_COLUMNS).order('date').order('ad_id'); return from ? q.gte('date', from) : q; }),
    db.from('meta_sync_runs').select('at,account,since,until').order('id', { ascending: false }).limit(1)
  ]);
  return {
    campaigns: check(campaigns).data, adsets: check(adsets).data, ads: check(ads).data,
    conversions: check(conversions).data, daily, lastRun: check(runs).data[0] || null
  };
}

// Age / gender and placement splits for one ad. Loaded only when the ad is opened.
export async function fetchMetaBreakdowns(adId, from = null) {
  return allRows(() => {
    const q = db.from('meta_ad_breakdowns').select('date,kind,k1,k2,spend,impressions,reach,clicks,link_clicks,actions').eq('ad_id', adId).order('date').order('kind').order('k1').order('k2');
    return from ? q.gte('date', from) : q;
  });
}

// ---------- settings: stages ----------
// key = null creates a new stage. Rules (unique names, protected stages) live in the database functions.
export async function saveStage({ key = null, label, description = null, tone = 'white', allowsSequences = true }) {
  return check(await db.rpc('crm_save_stage', { p_key: key, p_label: label, p_description: description, p_tone: tone, p_allows_sequences: allowsSequences })).data;
}

export async function reorderStages(keys) {
  return check(await db.rpc('crm_reorder_stages', { p_keys: keys })).data;
}

export async function deleteStage(key) {
  return check(await db.rpc('crm_delete_stage', { p_key: key })).data;
}

export async function countInStage(key) {
  const { count } = check(await db.from('leads').select('id', { count: 'exact', head: true }).eq('status', key));
  return count || 0;
}
