// Allostasis CRM MCP server (Supabase Edge Function "crm-mcp").
//
// Lets Claude (Justin's, or anyone on the CRM access list) read leads and activities and log things,
// as if they were using the CRM website themselves.
//
// How sign-in works: Claude opens the CRM's sign-in page (oauth.html), the person logs in with their
// normal CRM email + password and clicks Allow. From then on every tool call carries THEIR token, so
// the database's normal access rules (Row Level Security + the private.allowed_emails list) decide
// what they can see and do. This function never uses the service key and holds no secrets.
//
// Deployed with verify_jwt = false on purpose: the middleware below checks the token itself, and the
// sign-in discovery request has to get through without one.

import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createMcpHandler, McpServer } from 'npm:@modelcontextprotocol/server@^2.0.0';
import { pipeline } from 'npm:@supabase/middleware@1';
import { withOAuthProtectedResource, withSupabase } from 'npm:@supabase/server@^1.6.0';
import { z } from 'npm:zod@^4.3.6';

const CRM_URL = 'https://allostasis-crm.vercel.app';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const INSTRUCTIONS = `This is Dr. Justin Ternes' follow-up CRM (True Self Health / Allostasis Performance).
Leads are people who booked a consultation on Calendly or filled in the coaching-call form.
Each lead has a stage (New, Applied, Invited, Upcoming, No-show, Session done, Client, Not a fit, Not interested)
and may be in an automatic follow-up email sequence.
- To find someone, use search_leads, then get_lead for their full history.
- Meeting notes, calls, emails or messages that happened outside the CRM: log_activity.
- A quick remark about a lead: add_note.
- Never send an email (send_email with confirmed=true) until the user has seen the exact text and said to send it.
- Changing a stage can start automatic emails; say so before doing it.
- If a call was moved or booked outside Calendly (Justin changed it in his calendar, agreed a time by text or phone), use change_call_time so the CRM has the right time. It logs a "Rescheduled" entry, moves the lead to Upcoming if needed (stops their follow-up emails, sends nothing) and Slack asks "did they show up?" after the new time. Times are in Justin's time (US Central) unless the user says otherwise. Say the new time back in Central time.
- Follow-up sequences can be read and edited (get_sequence, create_sequence, update_sequence, save_sequence_email). Switching a sequence on, or making it start automatically, sends real emails: confirm first. Deleting needs confirmed=true after the user agrees.
- The Upcoming stage can have call reminders (a sequence with timing "before the call"): each email goes a set number of hours before the lead's call. A reply does not stop them; a reschedule restarts them for the new time.
- Meta (Facebook/Instagram) ads, read only: ads_overview for every campaign > ad set > ad with spend, clicks, results and the CRM leads, show-ups, clients and revenue they brought; get_ad for everything about one ad (picture, copy, landing page, optimization event, audience, daily numbers, placements, ages); ads_by_day for trends; ads_breakdown for placement or age/gender splits. Ad data syncs from Meta once a day; say when it was last synced if it matters.
Every lead has a "link" that opens it in the CRM website; share it when useful.`;

type Json = Record<string, unknown>;

// ---------- small helpers ----------

const text = (value: unknown) => ({
  content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
});
const fail = (message: string) => ({ content: [{ type: 'text' as const, text: message }], isError: true });

const leadLink = (id: string) => `${CRM_URL}/#/leads?lead=${id}`;

// How far a timezone is ahead of UTC at a moment, in ms.
function tzOffset(ms: number, tz: string): number {
  const p: Record<string, string> = {};
  for (const x of new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(ms))) p[x.type] = x.value;
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
}
// "2026-12-29T10:00" in tz, or an ISO time with Z / offset -> Date.
function toUtc(input: string, tz: string): Date {
  const s = String(input || '').trim();
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const d = new Date(s);
    if (isNaN(d.getTime())) throw new Error('new_time is not a valid date and time.');
    return d;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})/.exec(s);
  if (!m) throw new Error('new_time must look like 2026-12-29T10:00 (or include an offset).');
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { throw new Error(`Unknown timezone "${tz}".`); }
  const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  let ms = wall - tzOffset(wall, tz);
  ms = wall - tzOffset(ms, tz);
  return new Date(ms);
}
const central = (d: Date) => d.toLocaleString('en-US', { timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });

// Text that goes into a PostgREST filter: drop characters that mean something in that syntax.
const clean = (s: string) => String(s || '').replace(/[,()"\\%*]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
const likeExact = (s: string) => clean(s).replace(/[_]/g, '\\_');

// Emails can be stored as HTML. Give Claude readable text, cut to a sane length.
function readable(body: unknown, max = 2500): string | null {
  if (body == null || body === '') return null;
  let s = String(body);
  if (/<[a-z][\s\S]*>/i.test(s)) {
    s = s.replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h\d)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"');
  }
  s = s.replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
  return s.length > max ? s.slice(0, max) + ' …[cut]' : s;
}

// Who is calling: the email inside their (already verified) token. Used to stamp notes.
function callerEmail(req: Request): string {
  try {
    const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return String(payload.email || '');
  } catch {
    return '';
  }
}

// ---------- the server ----------

// deno-lint-ignore no-explicit-any
function buildServer(db: any, me: string) {
  const server = new McpServer({ name: 'allostasis-crm', version: '1.0.0' }, { instructions: INSTRUCTIONS });

  let refs: { stages: Map<string, string>; types: Map<string, string> } | null = null;
  async function lookups() {
    if (refs) return refs;
    const [st, ty] = await Promise.all([
      db.from('stages').select('key,label').order('position'),
      db.from('activity_types').select('key,label'),
    ]);
    if (st.error) throw new Error(st.error.message);
    refs = {
      stages: new Map((st.data || []).map((r: Json) => [r.key as string, r.label as string])),
      types: new Map((ty.data || []).map((r: Json) => [r.key as string, r.label as string])),
    };
    return refs;
  }

  // Stops people who signed in but are not on the CRM access list, with a clear message.
  let allowed: boolean | null = null;
  async function guard() {
    if (allowed === null) {
      const { data, error } = await db.rpc('crm_access_check');
      if (error) throw new Error(error.message);
      allowed = data === true;
    }
    if (!allowed) throw new Error(`${me || 'This account'} is signed in but is not on the CRM access list. Ask Saqib to add it.`);
  }

  // A lead can be named by id, email, or (part of) their name. Refuses to guess between several matches.
  async function findLead(ref: string) {
    const r = String(ref || '').trim();
    if (!r) throw new Error('Say which lead: a name, email, or lead id.');
    let q = db.from('leads').select('id,name,email,status');
    if (UUID.test(r)) q = q.eq('id', r);
    else if (r.includes('@')) q = q.ilike('email', likeExact(r));
    else q = q.ilike('name', `%${clean(r)}%`);
    const { data, error } = await q.order('updated_at', { ascending: false }).limit(8);
    if (error) throw new Error(error.message);
    if (!data?.length) throw new Error(`No lead found for "${r}". Try search_leads with part of the name or email.`);
    if (data.length > 1) {
      const list = data.map((l: Json) => `${l.name || '(no name)'} <${l.email}> id ${l.id}`).join('; ');
      throw new Error(`More than one lead matches "${r}": ${list}. Ask which one, then pass its id.`);
    }
    return data[0] as { id: string; name: string | null; email: string; status: string };
  }

  async function stageKey(input: string) {
    const { stages } = await lookups();
    const s = String(input || '').trim().toLowerCase();
    for (const [key, label] of stages) if (key === s || label.toLowerCase() === s) return key;
    throw new Error(`Unknown stage "${input}". Stages: ${[...stages.values()].join(', ')}.`);
  }

  // Wraps every tool: access check first, errors turned into readable messages instead of crashes.
  // deno-lint-ignore no-explicit-any
  const run = (fn: (args: any) => Promise<unknown>) => async (args: any) => {
    try {
      await guard();
      return text(await fn(args));
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
  };

  const readOnly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

  // ----- read tools -----

  server.registerTool('search_leads', {
    title: 'Search leads',
    description: 'Find leads by name or email, and/or filter by stage or "waiting for a reply". With no filters, returns the most recently booked leads. Returns a short summary per lead; use get_lead for full detail.',
    inputSchema: z.object({
      query: z.string().optional().describe('Part of a name or email'),
      stage: z.string().optional().describe('Stage name, e.g. "No-show", "Upcoming", "Client"'),
      needs_reply: z.boolean().optional().describe('Only leads who replied and are waiting on Justin'),
      booked_after: z.string().optional().describe('ISO date, only leads who booked on or after this'),
      booked_before: z.string().optional().describe('ISO date, only leads who booked before this'),
      limit: z.number().int().min(1).max(100).default(25),
    }),
    annotations: readOnly,
  }, run(async ({ query, stage, needs_reply, booked_after, booked_before, limit }) => {
    const { stages } = await lookups();
    let q = db.from('leads').select(
      'id,name,email,status,booked_at,meeting_start_time,showed_at,no_show_at,seq_state,needs_reply,source,utm_campaign,utm_term,utm_content,reschedule_count',
      { count: 'exact' });
    if (query && clean(query)) q = q.or(`name.ilike.%${clean(query)}%,email.ilike.%${clean(query)}%`);
    if (stage) q = q.eq('status', await stageKey(stage));
    if (needs_reply) q = q.eq('needs_reply', true);
    if (booked_after) q = q.gte('booked_at', booked_after);
    if (booked_before) q = q.lt('booked_at', booked_before);
    const { data, error, count } = await q
      .order('booked_at', { ascending: false, nullsFirst: false })
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw new Error(error.message);
    return {
      total_matching: count,
      showing: data.length,
      leads: data.map((l: Json) => ({
        id: l.id, name: l.name, email: l.email,
        stage: stages.get(l.status as string) || l.status,
        booked_on: l.booked_at, call_time: l.meeting_start_time,
        showed_up_at: l.showed_at, no_show_at: l.no_show_at,
        follow_up_emails: l.seq_state, waiting_for_reply: l.needs_reply,
        rescheduled_times: l.reschedule_count || 0,
        source: l.source, campaign: l.utm_campaign, ad_set: l.utm_term, ad: l.utm_content,
        link: leadLink(l.id as string),
      })),
    };
  }));

  server.registerTool('get_lead', {
    title: 'Get a lead with full history',
    description: 'Everything about one lead: details, form answers, ad source, follow-up email status, Calendly bookings, and the timeline of activities (emails, replies, meetings, notes, stage changes), newest first.',
    inputSchema: z.object({
      lead: z.string().describe('Lead id, email, or name'),
      timeline_limit: z.number().int().min(1).max(200).default(60),
    }),
    annotations: readOnly,
  }, run(async ({ lead, timeline_limit }) => {
    const { stages, types } = await lookups();
    const found = await findLead(lead);
    const [l, acts, books, outbox] = await Promise.all([
      db.from('leads').select('*').eq('id', found.id).single(),
      db.from('activities').select('id,type,subject,body,meta,occurred_at').eq('lead_id', found.id)
        .order('occurred_at', { ascending: false }).limit(timeline_limit),
      db.from('calendly_bookings').select('event_type_name,start_time,end_time,timezone,invitee_status,event_status,no_show,rescheduled,cancel_reason,canceler_type,booked_at,join_url,moved_by_hand_at,moved_to')
        .eq('lead_id', found.id).order('start_time', { ascending: false }).limit(15),
      db.from('outbox').select('id,to_email,subject,status,error,created_at').eq('lead_id', found.id)
        .in('status', ['queued', 'sending', 'failed']).order('created_at', { ascending: false }).limit(10),
    ]);
    if (l.error) throw new Error(l.error.message);
    if (acts.error) throw new Error(acts.error.message);
    const v = l.data;
    let seqName = null;
    if (v.seq_id) {
      const s = await db.from('sequences').select('name').eq('id', v.seq_id).maybeSingle();
      seqName = s.data?.name || null;
    }
    return {
      id: v.id, name: v.name, email: v.email, phone: v.phone, timezone: v.timezone,
      stage: stages.get(v.status) || v.status,
      link: leadLink(v.id),
      booked_on: v.booked_at, call_type: v.event_type_name, call_time: v.meeting_start_time,
      call_time_set_by_hand: !!v.call_set_by_hand,
      showed_up_at: v.showed_at, no_show_at: v.no_show_at, won_back_at: v.won_back_at,
      rescheduled_times: v.reschedule_count || 0, applied_at: v.applied_at,
      waiting_for_reply: v.needs_reply,
      follow_up_emails: {
        sequence: seqName, state: v.seq_state, last_email_number_sent: v.sequence_step,
        next_send_at: v.next_send_at, stop_reason: v.stop_reason,
      },
      ad_source: { source: v.source, campaign: v.utm_campaign, ad_set: v.utm_term, ad: v.utm_content, medium: v.utm_medium },
      form_answers: v.questions_answers,
      emails_waiting_to_send: outbox.data || [],
      calendly_bookings: books.data || [],
      timeline: (acts.data || []).map((a: Json) => {
        const meta = (a.meta || {}) as Json;
        return {
          activity_id: a.id,
          when: a.occurred_at,
          what: types.get(a.type as string) || a.type,
          subject: a.subject || undefined,
          text: readable(a.body) || undefined,
          by: meta.by || undefined,
          from: meta.from || undefined,
          can_reply_with_send_email: !!meta.message_id && ['email_received', 'reply_received'].includes(a.type as string) || undefined,
          details: Object.fromEntries(Object.entries(meta).filter(([k]) =>
            ['outcome', 'direction', 'channel', 'stopped', 'from_stage', 'to_stage', 'reason', 'seq_name', 'step', 'start_time', 'call_was', 'by_hand'].includes(k))),
        };
      }),
    };
  }));

  server.registerTool('list_activities', {
    title: 'Recent activity across the CRM',
    description: 'What happened in the CRM recently, across all leads (or one lead): bookings, no-shows, emails sent and received, replies, meetings and notes. Good for "what happened today / this week".',
    inputSchema: z.object({
      since: z.string().optional().describe('ISO date/time. Default: 7 days ago'),
      until: z.string().optional().describe('ISO date/time'),
      kinds: z.array(z.enum(['bookings', 'no_shows', 'emails_sent', 'emails_received', 'replies', 'meetings_and_calls', 'notes', 'stage_changes'])).optional()
        .describe('Only these kinds. Default: everything'),
      lead: z.string().optional().describe('Only this lead (id, email, or name)'),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    annotations: readOnly,
  }, run(async ({ since, until, kinds, lead, limit }) => {
    const { types } = await lookups();
    const groups: Record<string, string[]> = {
      bookings: ['booked', 'rebooked', 'rescheduled', 'canceled', 'applied'],
      no_shows: ['no_show', 'manual_mark_no_show'],
      emails_sent: ['email_sent', 'email_sent_crm', 'email_sent_outlook', 'email_logged'],
      emails_received: ['email_received', 'bounced'],
      replies: ['reply_received'],
      meetings_and_calls: ['meeting_logged', 'call_logged', 'message_logged', 'attended'],
      notes: ['note'],
      stage_changes: ['stage_changed', 'manual_stage'],
    };
    let q = db.from('activities').select('id,type,subject,body,meta,occurred_at,lead_id,leads(name,email)')
      .gte('occurred_at', since || new Date(Date.now() - 7 * 864e5).toISOString());
    if (until) q = q.lt('occurred_at', until);
    if (kinds?.length) q = q.in('type', kinds.flatMap((k: string) => groups[k] || []));
    if (lead) q = q.eq('lead_id', (await findLead(lead)).id);
    const { data, error } = await q.order('occurred_at', { ascending: false }).limit(limit);
    if (error) throw new Error(error.message);
    return data.map((a: Json) => {
      const who = (a.leads || {}) as Json;
      const meta = (a.meta || {}) as Json;
      return {
        when: a.occurred_at,
        lead: who.name || who.email, lead_email: who.email, lead_id: a.lead_id,
        what: types.get(a.type as string) || a.type,
        subject: a.subject || undefined,
        text: readable(a.body, 600) || undefined,
        by: meta.by || undefined,
      };
    });
  }));

  server.registerTool('upcoming_calls', {
    title: 'Upcoming (or recent) calls',
    description: 'Calls in a time window: Calendly bookings across every event type, plus calls set or moved by hand in the CRM (source "set by hand"). Shows who booked and whether they are linked to a CRM lead. A Calendly booking that was moved by hand to another time is left out (or shown as "moved by hand" with include_canceled). Times are UTC ISO; Justin works in US Central time.',
    inputSchema: z.object({
      days_ahead: z.number().int().min(0).max(60).default(7),
      days_back: z.number().int().min(0).max(60).default(0).describe('Also include calls from this many days ago'),
      include_canceled: z.boolean().default(false),
    }),
    annotations: readOnly,
  }, run(async ({ days_ahead, days_back, include_canceled }) => {
    const from = new Date(Date.now() - days_back * 864e5).toISOString();
    const to = new Date(Date.now() + days_ahead * 864e5).toISOString();
    let q = db.from('calendly_bookings')
      .select('name,email,event_type_name,start_time,end_time,timezone,invitee_status,event_status,no_show,rescheduled,lead_id,join_url,moved_by_hand_at,moved_to')
      .gte('start_time', from).lt('start_time', to);
    if (!include_canceled) q = q.neq('invitee_status', 'canceled').is('moved_by_hand_at', null);
    const [cal, hand] = await Promise.all([
      q.order('start_time').limit(200),
      db.from('leads').select('id,name,email,event_type_name,meeting_start_time,timezone,status')
        .eq('call_set_by_hand', true).gte('meeting_start_time', from).lt('meeting_start_time', to).limit(200),
    ]);
    if (cal.error) throw new Error(cal.error.message);
    if (hand.error) throw new Error(hand.error.message);
    const rows = [
      ...cal.data.map((b: Json) => ({
        ...b, source: 'calendly',
        ...(b.moved_by_hand_at ? { invitee_status: 'moved by hand', note: `Moved by hand to ${b.moved_to}` } : {}),
        link: b.lead_id ? leadLink(b.lead_id as string) : undefined,
      })),
      ...hand.data.map((l: Json) => ({
        name: l.name, email: l.email, event_type_name: l.event_type_name, start_time: l.meeting_start_time,
        timezone: l.timezone, source: 'set by hand', stage: l.status, lead_id: l.id, link: leadLink(l.id as string),
      })),
    ];
    return rows.sort((a: Json, b: Json) => String(a.start_time).localeCompare(String(b.start_time)));
  }));

  server.registerTool('crm_summary', {
    title: 'CRM numbers for a date range',
    description: 'The CRM dashboard numbers for a period: leads, bookings, show-ups, no-shows, won back, by source, stage and campaign > ad set > ad, plus the previous period for comparison.',
    inputSchema: z.object({
      from: z.string().optional().describe('ISO date. Default: 30 days ago'),
      to: z.string().optional().describe('ISO date. Default: now'),
      timezone: z.string().default('America/Chicago'),
    }),
    annotations: readOnly,
  }, run(async ({ from, to, timezone }) => {
    const { data, error } = await db.rpc('crm_dashboard', {
      p_from: from || new Date(Date.now() - 30 * 864e5).toISOString(),
      p_to: to || new Date().toISOString(),
      p_tz: timezone,
    });
    if (error) throw new Error(error.message);
    return data;
  }));

  server.registerTool('list_stages_and_sequences', {
    title: 'Stages and follow-up sequences',
    description: 'The CRM stages (in pipeline order) and the follow-up email sequences, including which sequence starts automatically when a lead enters a stage.',
    inputSchema: z.object({}),
    annotations: readOnly,
  }, run(async () => {
    const [st, sq] = await Promise.all([
      db.from('stages').select('key,label,description,allows_sequences').order('position'),
      db.from('sequences').select('id,name,stage,active,auto_start'),
    ]);
    if (st.error) throw new Error(st.error.message);
    return { stages: st.data, sequences: sq.data || [] };
  }));

  // ----- Meta ads (read only) -----
  // The meta_* tables are filled once a day by n8n "CRM 9 - Meta Ads Daily Sync" (about 6pm Pakistan time).
  // Meta numbers are by the day the ad was shown, in US Central time. CRM numbers (leads, show-ups, clients,
  // revenue) are by the day the lead came in, matched to an ad by the tags on its link:
  // utm_campaign = campaign name, utm_term = ad set name, utm_content = ad name.

  const DAY = /^\d{4}-\d{2}-\d{2}$/;
  const dayArg = z.string().regex(DAY, 'Use a date like 2026-12-01').optional();
  const chicagoDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
  function adRange(from?: string, to?: string) {
    const until = to || chicagoDay(new Date());
    const since = from || chicagoDay(new Date(Date.parse(`${until}T12:00:00Z`) - 29 * 864e5));
    if (since > until) throw new Error('from must be on or before to.');
    return { since, until };
  }
  const n = (v: unknown) => Number(v) || 0;
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const per = (a: number, b: number) => (b > 0 ? r2(a / b) : null);
  const cents = (v: unknown) => (v == null ? null : r2(n(v) / 100));

  // Reads every row, 1000 at a time (the API stops at 1000 per request).
  // deno-lint-ignore no-explicit-any
  async function everyRow(build: () => any) {
    const out: Json[] = [];
    for (let i = 0; i < 100000; i += 1000) {
      const { data, error } = await build().range(i, i + 999);
      if (error) throw new Error(error.message);
      out.push(...(data || []));
      if (!data || data.length < 1000) break;
    }
    return out;
  }

  // Adds up day rows. Reach is left out on purpose: people reached per day do not add up across days.
  function sumDays(rows: Json[]) {
    const t = { spend: 0, impressions: 0, clicks: 0, link_clicks: 0, outbound_clicks: 0, landing_page_views: 0, results: 0 };
    const types = new Set<string>();
    for (const d of rows) {
      for (const k of Object.keys(t) as (keyof typeof t)[]) t[k] += n(d[k]);
      if (d.result_type) types.add(String(d.result_type));
    }
    return {
      spend_usd: r2(t.spend),
      impressions: t.impressions,
      all_clicks: t.clicks,
      link_clicks: t.link_clicks,
      outbound_clicks: t.outbound_clicks,
      landing_page_views: t.landing_page_views,
      link_ctr_pct: t.impressions ? r2((t.link_clicks / t.impressions) * 100) : null,
      cost_per_link_click: per(t.spend, t.link_clicks),
      cpm: t.impressions ? r2((t.spend / t.impressions) * 1000) : null,
      cost_per_landing_page_view: per(t.spend, t.landing_page_views),
      results: t.results,
      result_type: [...types].join(', ') || null,
      cost_per_result: per(t.spend, t.results),
    };
  }

  // Meta action lists ([{action_type, value}]) added up across days.
  function sumActions(rows: Json[], field: string) {
    const m = new Map<string, number>();
    for (const d of rows) for (const a of (Array.isArray(d[field]) ? d[field] : []) as Json[]) {
      const k = String(a.action_type || '');
      if (k) m.set(k, (m.get(k) || 0) + n(a.value));
    }
    return Object.fromEntries([...m].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, r2(v)]));
  }

  function sumVideo(rows: Json[]) {
    const t: Record<string, number> = { plays: 0, thruplays: 0, p25: 0, p50: 0, p75: 0, p95: 0, p100: 0 };
    let watch = 0;
    for (const d of rows) {
      const v = (d.video || {}) as Json;
      for (const k of Object.keys(t)) t[k] += n(v[k]);
      watch += n(v.avg_watch_seconds) * n(v.plays);
    }
    if (!t.plays) return null;
    const pct = (k: string) => r2((t[k] / t.plays) * 100);
    return {
      plays: t.plays, thruplays: t.thruplays, avg_watch_seconds: r2(watch / t.plays),
      watched_25_pct: pct('p25'), watched_50_pct: pct('p50'), watched_75_pct: pct('p75'), watched_95_pct: pct('p95'), watched_100_pct: pct('p100'),
    };
  }

  // CRM numbers per campaign / ad set / ad name for the same days.
  async function crmByName(since: string, until: string) {
    const start = toUtc(`${since}T00:00`, 'America/Chicago');
    const end = new Date(toUtc(`${until}T00:00`, 'America/Chicago').getTime() + 864e5);
    const { data, error } = await db.rpc('crm_dashboard', { p_from: start.toISOString(), p_to: end.toISOString(), p_tz: 'America/Chicago' });
    if (error) throw new Error(error.message);
    const key = (...p: unknown[]) => p.map(x => String(x ?? '')).join('\u0001');
    const rows = ((data?.campaigns || []) as Json[]);
    const map = new Map<string, Json>();
    for (const r of rows) map.set(r.ad != null ? key(r.campaign, r.adset, r.ad) : r.adset != null ? key(r.campaign, r.adset) : key(r.campaign), r);
    const pick = (r: Json | undefined, spend: number) => {
      const leads = n(r?.n), revenue = n(r?.revenue) / 100;
      return {
        leads, applied: n(r?.applied), upcoming: n(r?.upcoming), showed: n(r?.showed), no_shows: n(r?.no_shows),
        clients: n(r?.clients), revenue_usd: r2(revenue),
        cost_per_lead: per(spend, leads), cost_per_show: per(spend, n(r?.showed)), cost_per_client: per(spend, n(r?.clients)),
        roas: spend > 0 ? r2(revenue / spend) : null,
      };
    };
    return { map, key, pick, rows };
  }

  async function lastSync() {
    const { data } = await db.from('meta_sync_runs').select('at,since,until,account,counts').order('at', { ascending: false }).limit(1);
    const s = data?.[0];
    return s ? { last_synced: central(new Date(s.at)), covered_days: `${s.since} to ${s.until}`, account: s.account } : 'Never synced yet.';
  }

  // An ad can be named by id or (part of) its name. Refuses to guess between several matches.
  async function findAd(ref: string) {
    const r = String(ref || '').trim();
    if (!r) throw new Error('Say which ad: its name or Meta ad id.');
    let q = db.from('meta_ads').select('id,name,effective_status');
    q = /^\d{6,}$/.test(r) ? q.eq('id', r) : q.ilike('name', `%${clean(r)}%`);
    const { data, error } = await q.limit(10);
    if (error) throw new Error(error.message);
    if (!data?.length) throw new Error(`No ad found for "${r}". Use ads_overview to see every ad.`);
    const exact = data.filter((a: Json) => String(a.name).toLowerCase() === r.toLowerCase());
    if (data.length > 1 && exact.length !== 1) {
      throw new Error(`More than one ad matches "${r}": ${data.map((a: Json) => `${a.name} (${a.effective_status}) id ${a.id}`).join('; ')}. Pass the id.`);
    }
    return (exact[0] || data[0]) as { id: string; name: string };
  }

  function breakdownTable(rows: Json[], kind: string) {
    const m = new Map<string, Json>();
    for (const b of rows.filter(x => x.kind === kind)) {
      const k = `${b.k1} / ${b.k2}`;
      const t = m.get(k) || { [kind === 'placement' ? 'placement' : 'age / gender']: k, spend: 0, impressions: 0, link_clicks: 0, _rows: [] as Json[] };
      t.spend = n(t.spend) + n(b.spend); t.impressions = n(t.impressions) + n(b.impressions); t.link_clicks = n(t.link_clicks) + n(b.link_clicks);
      (t._rows as Json[]).push(b);
      m.set(k, t);
    }
    return [...m.values()].sort((a, b) => n(b.spend) - n(a.spend)).map(t => {
      const conv = { ...sumActions(t._rows as Json[], 'conversions') };
      const acts = sumActions(t._rows as Json[], 'actions');
      const { _rows, ...rest } = t;
      return {
        ...rest, spend: r2(n(t.spend)),
        link_ctr_pct: n(t.impressions) ? r2((n(t.link_clicks) / n(t.impressions)) * 100) : null,
        cost_per_link_click: per(n(t.spend), n(t.link_clicks)),
        landing_page_views: acts.landing_page_view || 0,
        conversions: Object.keys(conv).length ? conv : undefined,
      };
    });
  }

  server.registerTool('ads_overview', {
    title: 'Meta ads: every campaign, ad set and ad with results',
    description: 'All Meta (Facebook/Instagram) campaigns > ad sets > ads for a date range, each with Meta numbers (spend, impressions, link clicks, CTR, CPC, landing page views, results and cost per result) next to CRM numbers (leads, show-ups, clients, revenue, cost per lead, return on ad spend). Also the account totals, the custom conversions and when the data was last synced from Meta. Use get_ad for everything about one ad.',
    inputSchema: z.object({
      from: dayArg.describe('First day, YYYY-MM-DD in US Central time. Default: 30 days ago'),
      to: dayArg.describe('Last day, YYYY-MM-DD. Default: today'),
      only_running: z.boolean().default(false).describe('Only ads that are running right now'),
    }),
    annotations: readOnly,
  }, run(async ({ from, to, only_running }) => {
    const { since, until } = adRange(from, to);
    const [camps, sets, ads, convs, daily, crm, sync] = await Promise.all([
      everyRow(() => db.from('meta_campaigns').select('id,name,objective,effective_status,bid_strategy,daily_budget_cents,lifetime_budget_cents').order('id')),
      everyRow(() => db.from('meta_adsets').select('id,campaign_id,name,effective_status,optimization_goal,conversion_event,custom_conversion_id,daily_budget_cents,lifetime_budget_cents,audience_summary').order('id')),
      everyRow(() => db.from('meta_ads').select('id,adset_id,campaign_id,name,effective_status,format,landing_url,cta_type').order('id')),
      everyRow(() => db.from('meta_custom_conversions').select('id,name,custom_event_type,rule,is_archived').order('id')),
      everyRow(() => db.from('meta_ad_daily').select('ad_id,date,spend,impressions,clicks,link_clicks,outbound_clicks,landing_page_views,results,result_type').gte('date', since).lte('date', until).order('ad_id').order('date')),
      crmByName(since, until),
      lastSync(),
    ]);
    const convName = new Map(convs.map(c => [c.id, c.name]));
    const dayBy = new Map<string, Json[]>();
    for (const d of daily) (dayBy.get(d.ad_id as string) || dayBy.set(d.ad_id as string, []).get(d.ad_id as string)!).push(d);
    const campName = new Map(camps.map(c => [c.id, c.name]));
    const setName = new Map(sets.map(s => [s.id, s.name]));
    const matched = new Set<string>();

    const adOut = (a: Json) => {
      const rows = dayBy.get(a.id as string) || [];
      const meta = sumDays(rows);
      const k = crm.key(campName.get(a.campaign_id), setName.get(a.adset_id), a.name);
      matched.add(k);
      return { id: a.id, name: a.name, status: a.effective_status, format: a.format, button: a.cta_type, landing_url: a.landing_url, meta, crm: crm.pick(crm.map.get(k), meta.spend_usd), _rows: rows };
    };
    const tree = camps.map(c => {
      const adsets = sets.filter(s => s.campaign_id === c.id).map(s => {
        const list = ads.filter(a => a.adset_id === s.id).map(adOut).filter(a => !only_running || a.status === 'ACTIVE');
        const meta = sumDays(list.flatMap(a => a._rows));
        const k = crm.key(c.name, s.name); matched.add(k);
        return {
          id: s.id, name: s.name, status: s.effective_status,
          optimizing_for: [s.optimization_goal, s.conversion_event, s.custom_conversion_id ? `custom conversion "${convName.get(s.custom_conversion_id) || s.custom_conversion_id}"` : null].filter(Boolean).join(' / '),
          daily_budget_usd: cents(s.daily_budget_cents), lifetime_budget_usd: cents(s.lifetime_budget_cents),
          audience: s.audience_summary, meta, crm: crm.pick(crm.map.get(k), meta.spend_usd),
          ads: list.map(({ _rows, ...a }) => a),
          _rows: list.flatMap(a => a._rows),
        };
      }).filter(s => s.ads.length);
      const meta = sumDays(adsets.flatMap(s => s._rows));
      const k = crm.key(c.name); matched.add(k);
      return {
        id: c.id, name: c.name, status: c.effective_status, objective: c.objective, bid_strategy: c.bid_strategy,
        daily_budget_usd: cents(c.daily_budget_cents), lifetime_budget_usd: cents(c.lifetime_budget_cents),
        meta, crm: crm.pick(crm.map.get(k), meta.spend_usd),
        adsets: adsets.map(({ _rows, ...s }) => s),
      };
    }).filter(c => c.adsets.length || (!only_running && c.meta.spend_usd > 0))
      .sort((a, b) => b.meta.spend_usd - a.meta.spend_usd);

    const totalMeta = sumDays(daily);
    const campRows = crm.rows.filter(r => r.adset == null);
    const totalCrm = crm.pick({ n: campRows.reduce((s, r) => s + n(r.n), 0), applied: campRows.reduce((s, r) => s + n(r.applied), 0), upcoming: campRows.reduce((s, r) => s + n(r.upcoming), 0), showed: campRows.reduce((s, r) => s + n(r.showed), 0), no_shows: campRows.reduce((s, r) => s + n(r.no_shows), 0), clients: campRows.reduce((s, r) => s + n(r.clients), 0), revenue: campRows.reduce((s, r) => s + n(r.revenue), 0) }, totalMeta.spend_usd);
    const unmatched = crm.rows.filter(r => r.ad != null && !matched.has(crm.key(r.campaign, r.adset, r.ad)))
      .map(r => ({ utm_campaign: r.campaign, utm_term: r.adset, utm_content: r.ad, leads: r.n, clients: r.clients, revenue_usd: r2(n(r.revenue) / 100) }));

    return {
      days: `${since} to ${until} (US Central)`,
      sync,
      notes: 'Meta numbers are by the day the ad was shown. CRM numbers are leads that came in during these days, matched by the link tags (utm_campaign = campaign name, utm_term = ad set name, utm_content = ad name). Results = what Meta counts for the goal each ad set optimizes for. Reach is not added up across days.',
      totals: { meta: totalMeta, crm_leads_tagged_with_any_campaign: totalCrm },
      campaigns: tree,
      crm_leads_not_matched_to_a_meta_ad: unmatched.length ? unmatched : undefined,
      custom_conversions: convs,
    };
  }));

  server.registerTool('get_ad', {
    title: 'Meta ads: everything about one ad',
    description: 'Everything about one Meta ad: the picture (image_url) and preview link, format, headline, primary text, description, button, landing page and link tags, text variations, carousel cards; what the ad set tells Meta to get (objective, optimization goal, pixel event, custom conversion and its rule, attribution window, budget, bidding); the audience (plain-words summary plus full targeting); Meta numbers for the range (spend, impressions, clicks, CTR, CPC, CPM, landing page views, results, cost per result, every action and conversion, video watch rates, quality/engagement/conversion rankings), a day-by-day table, placement and age/gender splits; and CRM numbers (leads, show-ups, clients, revenue, ROAS).',
    inputSchema: z.object({
      ad: z.string().describe('Ad name (or part of it) or Meta ad id'),
      from: dayArg.describe('First day, YYYY-MM-DD in US Central time. Default: 30 days ago'),
      to: dayArg.describe('Last day, YYYY-MM-DD. Default: today'),
      include_raw: z.boolean().default(false).describe('Also return the raw objects Meta sent (large)'),
    }),
    annotations: readOnly,
  }, run(async ({ ad, from, to, include_raw }) => {
    const { since, until } = adRange(from, to);
    const found = await findAd(ad);
    const { data: a, error } = await db.from('meta_ads').select('*').eq('id', found.id).single();
    if (error) throw new Error(error.message);
    const [setQ, campQ, daily, splits, crm, sync] = await Promise.all([
      a.adset_id ? db.from('meta_adsets').select('*').eq('id', a.adset_id).maybeSingle() : Promise.resolve({ data: null }),
      a.campaign_id ? db.from('meta_campaigns').select('*').eq('id', a.campaign_id).maybeSingle() : Promise.resolve({ data: null }),
      everyRow(() => db.from('meta_ad_daily').select('*').eq('ad_id', a.id).gte('date', since).lte('date', until).order('date')),
      everyRow(() => db.from('meta_ad_breakdowns').select('kind,k1,k2,spend,impressions,link_clicks,actions,conversions').eq('ad_id', a.id).gte('date', since).lte('date', until).order('date').order('kind').order('k1').order('k2')),
      crmByName(since, until),
      lastSync(),
    ]);
    const s = setQ.data as Json | null, c = campQ.data as Json | null;
    let conv: Json | null = null;
    if (s?.custom_conversion_id) {
      const { data } = await db.from('meta_custom_conversions').select('id,name,custom_event_type,rule,description,is_archived').eq('id', s.custom_conversion_id).maybeSingle();
      conv = data || { id: s.custom_conversion_id };
    }
    const meta = sumDays(daily);
    const latest = [...daily].reverse().find(d => d.quality_ranking && d.quality_ranking !== 'UNKNOWN') || daily[daily.length - 1];
    const crmRow = crm.map.get(crm.key(c?.name, s?.name, a.name));
    const strip = (o: Json | null) => { if (!o) return o; const { raw, ...rest } = o; return include_raw ? o : rest; };

    return {
      days: `${since} to ${until} (US Central)`,
      sync,
      ad: {
        id: a.id, name: a.name, status: a.effective_status, set_status: a.status, format: a.format,
        image_url: a.image_url, image_note: 'Meta picture links expire after a few days; they are refreshed by the daily sync.',
        preview_url: a.preview_url, instagram_url: a.instagram_url, facebook_post_id: a.facebook_post_id, video_id: a.video_id,
        headline: a.title, primary_text: a.body, description: a.description, button: a.cta_type,
        landing_url: a.landing_url, url_tags: a.url_tags, variations: a.variants,
        creative_id: a.creative_id, creative_name: a.creative_name, created: a.created_time, updated: a.updated_time,
        creative: a.creative, raw: include_raw ? a.raw : undefined,
      },
      what_meta_is_told_to_get: {
        campaign: c?.name, campaign_objective: c?.objective, campaign_status: c?.effective_status,
        campaign_budget: { daily_usd: cents(c?.daily_budget_cents), lifetime_usd: cents(c?.lifetime_budget_cents), bid_strategy: c?.bid_strategy, buying_type: c?.buying_type },
        ad_set: s?.name, ad_set_status: s?.effective_status,
        optimization_goal: s?.optimization_goal, pixel_event: s?.conversion_event, pixel_id: s?.pixel_id,
        custom_conversion: conv, promoted_object: s?.promoted_object, attribution: s?.attribution_spec,
        billing_event: s?.billing_event, bid_strategy: s?.bid_strategy, destination: s?.destination_type,
        ad_set_budget: { daily_usd: cents(s?.daily_budget_cents), lifetime_usd: cents(s?.lifetime_budget_cents) },
        schedule: { start: s?.start_time, end: s?.end_time },
      },
      audience: { summary: s?.audience_summary, targeting: s?.targeting },
      meta_numbers: {
        ...meta,
        video: sumVideo(daily),
        latest_rankings: latest ? { day: latest.date, quality: latest.quality_ranking, engagement_rate: latest.engagement_rate_ranking, conversion_rate: latest.conversion_rate_ranking } : null,
        actions: sumActions(daily, 'actions'),
        conversions: sumActions(daily, 'conversions'),
        action_values_usd: sumActions(daily, 'action_values'),
      },
      by_day: daily.map(d => ({ date: d.date, spend: n(d.spend), impressions: d.impressions, reach: d.reach, frequency: d.frequency, link_clicks: d.link_clicks, landing_page_views: d.landing_page_views, results: n(d.results), link_ctr: d.link_ctr, cpc: d.cpc, cpm: d.cpm })),
      by_placement: breakdownTable(splits, 'placement'),
      by_age_and_gender: breakdownTable(splits, 'age_gender'),
      crm_numbers: { ...crm.pick(crmRow, meta.spend_usd), matched_by: `utm_campaign "${c?.name ?? ''}", utm_term "${s?.name ?? ''}", utm_content "${a.name}"`, leads_link: `${CRM_URL}/#/leads` },
      ad_set_raw: include_raw ? strip(s) : undefined,
      campaign_raw: include_raw ? strip(c) : undefined,
    };
  }));

  server.registerTool('ads_by_day', {
    title: 'Meta ads: day by day',
    description: 'Day-by-day Meta numbers (spend, impressions, link clicks, landing page views, results, CTR, CPC) for the whole account, one campaign, one ad set or one ad. Good for spotting trends, spikes and fatigue.',
    inputSchema: z.object({
      level: z.enum(['account', 'campaign', 'adset', 'ad']).default('account'),
      name: z.string().optional().describe('Name (or part of it) or Meta id of the campaign / ad set / ad. Not needed for account'),
      from: dayArg.describe('First day, YYYY-MM-DD in US Central time. Default: 30 days ago'),
      to: dayArg.describe('Last day, YYYY-MM-DD. Default: today'),
    }),
    annotations: readOnly,
  }, run(async ({ level, name, from, to }) => {
    const { since, until } = adRange(from, to);
    let adIds: string[] | null = null, label = 'Whole ad account';
    if (level !== 'account') {
      if (!name) throw new Error(`Say which ${level}: its name or id.`);
      if (level === 'ad') { const f = await findAd(name); adIds = [f.id]; label = `Ad "${f.name}"`; }
      else {
        const table = level === 'campaign' ? 'meta_campaigns' : 'meta_adsets';
        const r = String(name).trim();
        let q = db.from(table).select('id,name');
        q = /^\d{6,}$/.test(r) ? q.eq('id', r) : q.ilike('name', `%${clean(r)}%`);
        const { data, error } = await q.limit(10);
        if (error) throw new Error(error.message);
        const exact = (data || []).filter((x: Json) => String(x.name).toLowerCase() === r.toLowerCase());
        if (!data?.length) throw new Error(`No ${level} found for "${r}".`);
        if (data.length > 1 && exact.length !== 1) throw new Error(`More than one ${level} matches "${r}": ${data.map((x: Json) => `${x.name} id ${x.id}`).join('; ')}. Pass the id.`);
        const hit = exact[0] || data[0];
        label = `${level === 'campaign' ? 'Campaign' : 'Ad set'} "${hit.name}"`;
        const ads = await everyRow(() => db.from('meta_ads').select('id').eq(level === 'campaign' ? 'campaign_id' : 'adset_id', hit.id).order('id'));
        adIds = ads.map(x => x.id as string);
        if (!adIds.length) return { what: label, days: `${since} to ${until}`, by_day: [] };
      }
    }
    const rows = await everyRow(() => {
      let q = db.from('meta_ad_daily').select('ad_id,date,spend,impressions,clicks,link_clicks,outbound_clicks,landing_page_views,results,result_type').gte('date', since).lte('date', until);
      if (adIds) q = q.in('ad_id', adIds);
      return q.order('date').order('ad_id');
    });
    const byDate = new Map<string, Json[]>();
    for (const d of rows) (byDate.get(d.date as string) || byDate.set(d.date as string, []).get(d.date as string)!).push(d);
    return {
      what: label, days: `${since} to ${until} (US Central)`,
      totals: sumDays(rows),
      by_day: [...byDate].map(([date, list]) => { const t = sumDays(list); return { date, spend: t.spend_usd, impressions: t.impressions, link_clicks: t.link_clicks, link_ctr_pct: t.link_ctr_pct, cpc: t.cost_per_link_click, landing_page_views: t.landing_page_views, results: t.results }; }),
    };
  }));

  server.registerTool('ads_breakdown', {
    title: 'Meta ads: placement and age/gender splits',
    description: 'Which placements (Facebook feed, Instagram reels, stories...) and which ages and genders the money went to and how they did (spend, impressions, link clicks, CTR, CPC, landing page views, conversions), for the whole account or one campaign or ad.',
    inputSchema: z.object({
      kind: z.enum(['placement', 'age_gender']),
      ad: z.string().optional().describe('Limit to one ad (name or id). Leave out for the whole account'),
      campaign: z.string().optional().describe('Limit to one campaign (name or id)'),
      from: dayArg.describe('First day, YYYY-MM-DD in US Central time. Default: 30 days ago'),
      to: dayArg.describe('Last day, YYYY-MM-DD. Default: today'),
    }),
    annotations: readOnly,
  }, run(async ({ kind, ad, campaign, from, to }) => {
    const { since, until } = adRange(from, to);
    let adIds: string[] | null = null, label = 'Whole ad account';
    if (ad) { const f = await findAd(ad); adIds = [f.id]; label = `Ad "${f.name}"`; }
    else if (campaign) {
      const r = String(campaign).trim();
      let q = db.from('meta_campaigns').select('id,name');
      q = /^\d{6,}$/.test(r) ? q.eq('id', r) : q.ilike('name', `%${clean(r)}%`);
      const { data, error } = await q.limit(10);
      if (error) throw new Error(error.message);
      const exact = (data || []).filter((x: Json) => String(x.name).toLowerCase() === r.toLowerCase());
      if (!data?.length) throw new Error(`No campaign found for "${r}".`);
      if (data.length > 1 && exact.length !== 1) throw new Error(`More than one campaign matches "${r}": ${data.map((x: Json) => `${x.name} id ${x.id}`).join('; ')}. Pass the id.`);
      const hit = exact[0] || data[0];
      label = `Campaign "${hit.name}"`;
      adIds = (await everyRow(() => db.from('meta_ads').select('id').eq('campaign_id', hit.id).order('id'))).map(x => x.id as string);
      if (!adIds.length) return { what: label, rows: [] };
    }
    const rows = await everyRow(() => {
      let q = db.from('meta_ad_breakdowns').select('ad_id,date,kind,k1,k2,spend,impressions,link_clicks,actions,conversions').eq('kind', kind).gte('date', since).lte('date', until);
      if (adIds) q = q.in('ad_id', adIds);
      return q.order('ad_id').order('date').order('k1').order('k2');
    });
    return { what: label, days: `${since} to ${until} (US Central)`, rows: breakdownTable(rows, kind) };
  }));

  // ----- write tools -----

  server.registerTool('log_activity', {
    title: 'Log a meeting, call, email or message',
    description: 'Record something that happened outside the CRM on a lead\'s timeline: meeting notes, a phone call, an email or a text/DM. Use kind "meeting" for meeting or session notes. Can optionally stop the automatic follow-up emails (e.g. they replied by text).',
    inputSchema: z.object({
      lead: z.string().describe('Lead id, email, or name'),
      kind: z.enum(['meeting', 'call', 'email', 'message']),
      summary: z.string().max(300).optional().describe('One-line title, e.g. "Intro call, wants 3-month coaching"'),
      notes: z.string().max(20000).optional().describe('The full notes'),
      when: z.string().optional().describe('ISO date/time it happened. Default: now'),
      outcome: z.string().max(60).optional().describe('e.g. "Interested", "No answer", "Signed up"'),
      direction: z.enum(['inbound', 'outbound']).optional().describe('For calls/emails/messages: who reached out'),
      channel: z.string().max(40).optional().describe('For messages: e.g. "SMS", "WhatsApp", "Instagram"'),
      stop_follow_up_emails: z.boolean().default(false).describe('Also stop the automatic follow-up emails for this lead'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, run(async (a) => {
    if (!a.summary && !a.notes) throw new Error('Add a summary or notes.');
    const found = await findLead(a.lead);
    const { data, error } = await db.rpc('crm_log_activity', {
      p_lead_id: found.id, p_kind: a.kind, p_occurred_at: a.when || null,
      p_direction: a.direction || null, p_outcome: a.outcome || null, p_channel: a.channel || null,
      p_subject: a.summary || null, p_body: a.notes || null, p_stop_emails: a.stop_follow_up_emails,
    });
    if (error) throw new Error(error.message);
    return { ...data, lead: found.name || found.email, link: leadLink(found.id) };
  }));

  server.registerTool('add_note', {
    title: 'Add a note to a lead',
    description: 'Add a short note to a lead\'s timeline (anything worth remembering that is not a meeting, call, email or message).',
    inputSchema: z.object({
      lead: z.string().describe('Lead id, email, or name'),
      note: z.string().min(1).max(5000),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, run(async ({ lead, note }) => {
    const found = await findLead(lead);
    const { error } = await db.from('activities').insert({
      lead_id: found.id, type: 'note', body: note.trim(), meta: { by: me, via: 'claude' },
    });
    if (error) throw new Error(error.message);
    return { action: 'noted', lead: found.name || found.email, link: leadLink(found.id) };
  }));

  server.registerTool('change_stage', {
    title: 'Move a lead to another stage',
    description: 'Change a lead\'s stage (e.g. to Client, Not interested, No-show). Any follow-up emails running now stop. If the new stage has an automatic sequence (e.g. No-show), it starts by default: tell the user before doing that, or pass follow_up_emails "none".',
    inputSchema: z.object({
      lead: z.string().describe('Lead id, email, or name'),
      stage: z.string().describe('Stage name, e.g. "Client", "Not interested", "No-show"'),
      follow_up_emails: z.enum(['auto', 'resume', 'restart', 'none']).default('auto')
        .describe('auto = what the CRM normally does; resume = continue where they left off; restart = from email 1; none = only move the stage'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, run(async ({ lead, stage, follow_up_emails }) => {
    const found = await findLead(lead);
    const { data, error } = await db.rpc('crm_set_stage', {
      p_lead_id: found.id, p_stage: await stageKey(stage), p_source: 'crm',
      p_mode: follow_up_emails === 'auto' ? null : follow_up_emails,
    });
    if (error) throw new Error(error.message);
    return { ...data, link: leadLink(found.id) };
  }));

  server.registerTool('change_call_time', {
    title: 'Change or set a lead\'s call time',
    description: 'Use when a call was moved or booked outside Calendly (e.g. Justin moved it in his calendar or agreed a new time by text). Saves the new time on the lead and logs it on their timeline as "Rescheduled" (or "Rebooked" for a No-show, "Call set" if they had no call). A lead who is not in Upcoming (and not a Client) is moved to Upcoming: their follow-up emails stop, nothing is sent. Slack asks "did they show up?" 30 minutes after the new time. Their old Calendly booking is left in Calendly (Calendly may still send reminders for the old time; tell the user if old_calendly_booking_upcoming is true).',
    inputSchema: z.object({
      lead: z.string().describe('Lead id, email, or name'),
      new_time: z.string().describe('The new call time. Either local clock time "YYYY-MM-DDTHH:MM" (read in the timezone below), or a full ISO time with offset, e.g. "2026-12-29T10:00:00-06:00"'),
      timezone: z.string().default('America/Chicago').describe('IANA timezone of new_time when it has no offset. Default: Justin\'s time (US Central)'),
      reason: z.string().max(500).optional().describe('Why it moved, e.g. "Justin moved it in his calendar"'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, run(async ({ lead, new_time, timezone, reason }) => {
    const found = await findLead(lead);
    const at = toUtc(new_time, timezone);
    const { data, error } = await db.rpc('crm_move_call', {
      p_lead_id: found.id, p_start: at.toISOString(), p_reason: reason || null, p_source: 'claude',
    });
    if (error) throw new Error(error.message);
    return { ...data, new_time_central: central(at), link: leadLink(found.id) };
  }));

  server.registerTool('follow_up_emails', {
    title: 'Start, pause, resume or stop follow-up emails',
    description: 'Control a lead\'s automatic follow-up email sequence. start = begin the stage\'s sequence (or the one named); continue = pick a stopped sequence back up; pause / resume; stop = stop for good; handled = clear the "waiting for a reply" flag.',
    inputSchema: z.object({
      lead: z.string().describe('Lead id, email, or name'),
      action: z.enum(['start', 'continue', 'pause', 'resume', 'stop', 'handled']),
      sequence_id: z.string().optional().describe('Only for start: a specific sequence id from list_stages_and_sequences'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, run(async ({ lead, action, sequence_id }) => {
    const found = await findLead(lead);
    if (sequence_id && !UUID.test(sequence_id)) throw new Error('sequence_id must be an id from list_stages_and_sequences.');
    const { data, error } = await db.rpc('crm_sequence_action', {
      p_lead_id: found.id, p_action: action, p_seq_id: sequence_id || null,
    });
    if (error) throw new Error(error.message);
    return { ...data, link: leadLink(found.id) };
  }));

  server.registerTool('send_email', {
    title: 'Send an email to a lead from Justin\'s Outlook',
    description: 'Send an email to a lead from Justin\'s Outlook (it is logged on their timeline automatically). FIRST call with confirmed=false to get a preview, show the user the exact text, and only call again with confirmed=true after they clearly say to send it. To answer an email they sent, pass reply_to_activity_id (from get_lead, where can_reply_with_send_email is true).',
    inputSchema: z.object({
      lead: z.string().describe('Lead id, email, or name'),
      body: z.string().min(1).max(20000).describe('Plain text email body'),
      subject: z.string().max(300).optional().describe('Needed for a new email; ignored for replies'),
      reply_to_activity_id: z.string().optional(),
      new_thread: z.boolean().default(false).describe('Start a fresh email thread instead of continuing the last one'),
      stop_follow_up_emails: z.boolean().default(false),
      confirmed: z.boolean().describe('true only after the user approved this exact email'),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  }, run(async (a) => {
    const found = await findLead(a.lead);
    if (a.reply_to_activity_id && !UUID.test(a.reply_to_activity_id)) throw new Error('reply_to_activity_id must be an activity id from get_lead.');
    if (!a.confirmed) {
      return {
        sent: false,
        preview: {
          to: `${found.name || ''} <${found.email}>`.trim(),
          kind: a.reply_to_activity_id ? 'reply to their email' : a.new_thread ? 'new email thread' : 'in the existing thread if there is one, otherwise a new email',
          subject: a.reply_to_activity_id ? '(Re: their subject)' : a.subject || '(none given)',
          body: a.body,
          stops_follow_up_emails: a.stop_follow_up_emails,
        },
        next: 'Show this to the user. Send only if they say yes, by calling send_email again with confirmed=true.',
      };
    }
    const { data, error } = await db.rpc('crm_queue_email', {
      p_lead_id: found.id, p_body: a.body, p_subject: a.subject || null,
      p_reply_to: a.reply_to_activity_id || null, p_new_thread: a.new_thread, p_stop_emails: a.stop_follow_up_emails,
    });
    if (error) throw new Error(error.message);
    return { sent: 'queued', detail: data, note: 'It usually leaves Justin\'s Outlook within a few seconds and then shows on the timeline.', link: leadLink(found.id) };
  }));

  // ----- sequences (the automatic follow-up emails) -----
  // Same rules as the Sequences page. The database itself enforces: one auto-start sequence per stage
  // (turning one on switches the other off), only stages that allow emails, delays 0-90 days, max 30 emails,
  // and it moves already-scheduled send dates when a delay changes. Deleting a sequence stops it for its leads.

  async function findSequence(ref: string) {
    const r = String(ref || '').trim();
    if (!r) throw new Error('Say which sequence: its name or id (see list_stages_and_sequences).');
    let q = db.from('sequences').select('id,name,stage,timing,active,auto_start,booking_url');
    q = UUID.test(r) ? q.eq('id', r) : q.ilike('name', `%${clean(r)}%`);
    const { data, error } = await q.limit(8);
    if (error) throw new Error(error.message);
    if (!data?.length) throw new Error(`No sequence found for "${r}".`);
    const exact = data.filter((s: Json) => String(s.name).toLowerCase() === r.toLowerCase());
    if (data.length > 1 && exact.length !== 1) {
      throw new Error(`More than one sequence matches "${r}": ${data.map((s: Json) => `${s.name} (id ${s.id})`).join('; ')}. Pass the id.`);
    }
    return (exact[0] || data[0]) as { id: string; name: string; stage: string; timing: string; active: boolean; auto_start: boolean; booking_url: string | null };
  }

  async function stepsOf(seqId: string) {
    const { data, error } = await db.from('sequence_steps').select('step,delay_days,before_hours,subject,body,active,new_thread')
      .eq('seq_id', seqId).order('step');
    if (error) throw new Error(error.message);
    return data as { step: number; delay_days: number; before_hours: number | null; subject: string; body: string; active: boolean; new_thread: boolean }[];
  }

  async function leadsOn(seqId: string) {
    const { count, error } = await db.from('leads').select('id', { count: 'exact', head: true })
      .eq('seq_id', seqId).in('seq_state', ['running', 'paused']);
    if (error) throw new Error(error.message);
    return count || 0;
  }

  async function describeSequence(seqId: string) {
    const { stages } = await lookups();
    const { data: s, error } = await db.from('sequences').select('id,name,stage,timing,active,auto_start,booking_url').eq('id', seqId).single();
    if (error) throw new Error(error.message);
    const steps = await stepsOf(seqId);
    const firstOn = steps.find(x => x.active)?.step;
    const remind = s.timing === 'before_call';
    let day = 0;
    return {
      id: s.id, name: s.name, stage: stages.get(s.stage) || s.stage,
      timing: remind
        ? 'before the call: each email goes a set number of hours before the lead\'s call. Reminders whose time already passed when they booked are skipped; a reply does not stop them; a reschedule restarts them for the new time.'
        : 'after the stage: email 1 goes N days after the lead enters the stage, then each one N days after the one before. A reply stops it.',
      switched_on: s.active, starts_automatically: s.auto_start,
      booking_link: remind ? undefined : (s.booking_url || 'the same Calendly page the lead booked before'),
      leads_getting_it_now: await leadsOn(seqId),
      emails: steps.map((x, i) => {
        if (x.active) day += Number(x.delay_days);
        return {
          email_number: i + 1, switched_on: x.active,
          ...(remind
            ? { hours_before_call: Number(x.before_hours) }
            : { send_after_days: Number(x.delay_days), roughly_day: x.active ? day : undefined }),
          sent_as: x.step === firstOn || x.new_thread ? 'new email' : 'reply in the same thread',
          subject: x.subject, body: x.body,
        };
      }),
      placeholders: remind
        ? '{{first_name}}, {{call_time}} (e.g. "Thursday, January 7 at 10:00 AM CST", in the lead\'s time zone), {{join_link}} (their Zoom link), {{reschedule_link}} (their Calendly reschedule link) and {{booking_link}} (the booking page) are filled in for each lead when the email is sent.'
        : '{{first_name}} and {{booking_link}} are filled in for each lead when the email is sent.',
    };
  }

  const editHint = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

  server.registerTool('get_sequence', {
    title: 'Read a follow-up sequence',
    description: 'One follow-up email sequence in full: its settings, every email (subject, body, delay, on/off, new email or reply), and how many leads are getting it right now.',
    inputSchema: z.object({ sequence: z.string().describe('Sequence name or id') }),
    annotations: readOnly,
  }, run(async ({ sequence }) => describeSequence((await findSequence(sequence)).id)));

  server.registerTool('create_sequence', {
    title: 'Create a follow-up sequence',
    description: 'Create a new follow-up email sequence for a stage, optionally with its emails. It is created switched OFF so nothing sends until the user turns it on with update_sequence. Emails can use {{first_name}} and {{booking_link}}. For call reminders in the Upcoming stage use timing "before_call": each email then needs hours_before_call (in order, each closer to the call), and can also use {{call_time}}, {{join_link}} and {{reschedule_link}}.',
    inputSchema: z.object({
      name: z.string().min(1).max(80),
      stage: z.string().describe('Stage name, e.g. "No-show". Only stages that allow emails work. before_call sequences must be Upcoming.'),
      timing: z.enum(['after_stage', 'before_call']).default('after_stage').describe('after_stage = days after entering the stage (default). before_call = hours before the lead\'s call (Upcoming only). Cannot be changed later.'),
      booking_url: z.string().optional().describe('A https://calendly.com/... link for {{booking_link}}. Empty = the Calendly page the lead booked before'),
      emails: z.array(z.object({
        subject: z.string().min(1).max(300),
        body: z.string().min(1).max(20000),
        send_after_days: z.number().min(0).max(90).optional().describe('after_stage sequences: days after the previous email'),
        hours_before_call: z.number().min(0.5).max(1440).optional().describe('before_call sequences: e.g. 168 = 7 days, 24 = 1 day, 2 = 2 hours'),
        new_email: z.boolean().default(false).describe('Send as a new email instead of a reply in the same thread (the first email is always new)'),
      })).max(30).optional(),
    }),
    annotations: editHint,
  }, run(async ({ name, stage, timing, booking_url, emails }) => {
    const remind = timing === 'before_call';
    if (emails?.some((e: Json) => remind ? e.hours_before_call === undefined : e.send_after_days === undefined)) {
      throw new Error(remind ? 'Each reminder needs hours_before_call.' : 'Each email needs send_after_days.');
    }
    const { data, error } = await db.from('sequences').insert({
      name: name.trim(), stage: await stageKey(stage), timing: timing || 'after_stage', active: false, auto_start: false, booking_url: booking_url || null,
    }).select('id').single();
    if (error) throw new Error(error.message);
    if (emails?.length) {
      const rows = emails.map((e: Json, i: number) => ({
        seq_id: data.id, step: i + 1, subject: e.subject, body: e.body,
        delay_days: remind ? 0 : e.send_after_days, before_hours: remind ? e.hours_before_call : null,
        new_thread: !!e.new_email, active: true,
      }));
      const ins = await db.from('sequence_steps').insert(rows);
      if (ins.error) throw new Error(`The sequence was created but its emails were not saved: ${ins.error.message}`);
    }
    return { created: true, note: 'It is switched OFF. Turn it on with update_sequence when it is ready.', sequence: await describeSequence(data.id) };
  }));

  server.registerTool('update_sequence', {
    title: 'Change a sequence\'s settings',
    description: 'Rename a sequence, switch it on or off, make it start automatically for its stage (this turns off auto-start on any other sequence for that stage), move it to another stage, or change its booking link. Turning a sequence on or making it automatic means real emails go to leads: confirm with the user first.',
    inputSchema: z.object({
      sequence: z.string().describe('Sequence name or id'),
      name: z.string().min(1).max(80).optional(),
      switched_on: z.boolean().optional(),
      starts_automatically: z.boolean().optional(),
      stage: z.string().optional(),
      booking_url: z.string().optional().describe('https://calendly.com/... link, or "" for the Calendly page the lead booked before'),
    }),
    annotations: editHint,
  }, run(async (a) => {
    const s = await findSequence(a.sequence);
    const patch: Json = {};
    if (a.name !== undefined) patch.name = a.name.trim();
    if (a.switched_on !== undefined) patch.active = a.switched_on;
    if (a.starts_automatically !== undefined) patch.auto_start = a.starts_automatically;
    if (a.stage !== undefined) patch.stage = await stageKey(a.stage);
    if (a.booking_url !== undefined) patch.booking_url = a.booking_url.trim() || null;
    if (!Object.keys(patch).length) throw new Error('Nothing to change.');
    if (patch.active === true || patch.auto_start === true) {
      const steps = await stepsOf(s.id);
      if (!steps.some(x => x.active)) throw new Error('This sequence has no switched-on emails yet. Add or switch on an email first.');
    }
    const { error } = await db.from('sequences').update(patch).eq('id', s.id);
    if (error) throw new Error(error.message);
    return { updated: true, sequence: await describeSequence(s.id) };
  }));

  server.registerTool('save_sequence_email', {
    title: 'Add or edit an email in a sequence',
    description: 'Edit one email of a sequence (pass email_number, 1 = first email) or add a new one at the end (leave email_number out). Only the fields you pass change. Changing the delay (or hours_before_call for reminders) moves the send date for leads already waiting on that email. Emails can use {{first_name}} and {{booking_link}}; reminder (before_call) emails can also use {{call_time}}, {{join_link}} and {{reschedule_link}}. New emails are added switched OFF unless switched_on is true.',
    inputSchema: z.object({
      sequence: z.string().describe('Sequence name or id'),
      email_number: z.number().int().min(1).max(30).optional().describe('Which email to edit, as numbered in get_sequence. Leave out to add a new email'),
      subject: z.string().min(1).max(300).optional(),
      body: z.string().min(1).max(20000).optional(),
      send_after_days: z.number().min(0).max(90).optional().describe('Days after the previous email (for email 1: after the lead enters the stage). Not for reminder sequences'),
      hours_before_call: z.number().min(0.5).max(1440).optional().describe('Reminder sequences only: hours before the call (168 = 7 days). Each reminder must be closer to the call than the one before'),
      switched_on: z.boolean().optional(),
      new_email: z.boolean().optional().describe('true = send as a new email with its own subject; false = reply in the same thread'),
    }),
    annotations: editHint,
  }, run(async (a) => {
    const s = await findSequence(a.sequence);
    const steps = await stepsOf(s.id);
    const patch: Json = {};
    if (a.subject !== undefined) patch.subject = a.subject.trim();
    if (a.body !== undefined) patch.body = a.body;
    const remind = s.timing === 'before_call';
    if (remind && a.send_after_days !== undefined) throw new Error('This is a reminder sequence: use hours_before_call instead of send_after_days.');
    if (!remind && a.hours_before_call !== undefined) throw new Error('hours_before_call is only for reminder (before the call) sequences.');
    if (a.send_after_days !== undefined) patch.delay_days = a.send_after_days;
    if (a.hours_before_call !== undefined) patch.before_hours = a.hours_before_call;
    if (a.switched_on !== undefined) patch.active = a.switched_on;
    if (a.new_email !== undefined) patch.new_thread = a.new_email;
    const target = a.email_number ? steps[a.email_number - 1] : null;
    if (a.email_number && !target) throw new Error(`That sequence has ${steps.length} emails, there is no email ${a.email_number}.`);
    const merged = { ...(target || {}), ...patch } as Json;
    if (merged.new_thread && /^re:/i.test(String(merged.subject || ''))) throw new Error('A new email needs its own subject, not one starting with "Re:".');
    if (target) {
      if (!Object.keys(patch).length) throw new Error('Nothing to change.');
      const { error } = await db.from('sequence_steps').update(patch).eq('seq_id', s.id).eq('step', target.step);
      if (error) throw new Error(error.message);
    } else {
      if (!a.subject || !a.body) throw new Error('A new email needs a subject and a body.');
      if (remind && a.hours_before_call === undefined) throw new Error('A new reminder needs hours_before_call.');
      const next = Math.max(0, ...steps.map(x => x.step)) + 1;
      if (next > 30) throw new Error('A sequence can have up to 30 emails.');
      const { error } = await db.from('sequence_steps').insert({
        seq_id: s.id, step: next, subject: a.subject.trim(), body: a.body,
        delay_days: remind ? 0 : (a.send_after_days ?? 2), before_hours: remind ? a.hours_before_call : null,
        active: a.switched_on ?? false, new_thread: a.new_email ?? false,
      });
      if (error) throw new Error(error.message);
    }
    const warn = !remind && merged.active !== false && merged.body && !String(merged.body).includes('{{booking_link}}')
      ? 'Note: this email has no {{booking_link}}. Fine for a "just reply" email.' : undefined;
    return { saved: true, warning: warn, sequence: await describeSequence(s.id) };
  }));

  server.registerTool('delete_sequence_email', {
    title: 'Delete an email from a sequence',
    description: 'Permanently delete one email from a sequence. Leads waiting on it skip to the next email. To skip it for now instead, use save_sequence_email with switched_on=false. Call with confirmed=false first, tell the user what will be deleted, and only call with confirmed=true after they agree.',
    inputSchema: z.object({
      sequence: z.string().describe('Sequence name or id'),
      email_number: z.number().int().min(1).max(30),
      confirmed: z.boolean(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, run(async ({ sequence, email_number, confirmed }) => {
    const s = await findSequence(sequence);
    const steps = await stepsOf(s.id);
    const target = steps[email_number - 1];
    if (!target) throw new Error(`That sequence has ${steps.length} emails, there is no email ${email_number}.`);
    if (steps.length <= 1) throw new Error('This is the only email. Switch the sequence off instead, or delete the whole sequence.');
    if (!confirmed) {
      return { deleted: false, would_delete: { sequence: s.name, email_number, subject: target.subject }, next: 'Confirm with the user, then call again with confirmed=true. This cannot be undone.' };
    }
    const { error } = await db.from('sequence_steps').delete().eq('seq_id', s.id).eq('step', target.step);
    if (error) throw new Error(error.message);
    return { deleted: true, sequence: await describeSequence(s.id) };
  }));

  server.registerTool('delete_sequence', {
    title: 'Delete a whole sequence',
    description: 'Permanently delete a follow-up sequence and all its emails. Leads getting it now stop receiving emails. Past emails stay on their timelines. To pause it instead, use update_sequence with switched_on=false. Call with confirmed=false first, tell the user how many leads are on it, and only call with confirmed=true after they agree.',
    inputSchema: z.object({
      sequence: z.string().describe('Sequence name or id'),
      confirmed: z.boolean(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, run(async ({ sequence, confirmed }) => {
    const s = await findSequence(sequence);
    const onIt = await leadsOn(s.id);
    if (!confirmed) {
      return { deleted: false, would_delete: s.name, leads_getting_it_now: onIt, next: 'Confirm with the user, then call again with confirmed=true. This cannot be undone.' };
    }
    const { error } = await db.from('sequences').delete().eq('id', s.id);
    if (error) throw new Error(error.message);
    return { deleted: s.name, emails_stopped_for_leads: onIt };
  }));

  return server;
}

Deno.serve(
  pipeline(
    [withOAuthProtectedResource(), withSupabase({ auth: 'user' })],
    // deno-lint-ignore no-explicit-any
    async (req: Request, ctx: any) => {
      const me = String(ctx.userClaims?.email || '') || callerEmail(req);
      const handler = createMcpHandler(() => buildServer(ctx.supabase, me));
      return handler.fetch(req);
    },
  ),
);
