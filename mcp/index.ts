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
    let q = db.from('sequences').select('id,name,stage,active,auto_start,booking_url');
    q = UUID.test(r) ? q.eq('id', r) : q.ilike('name', `%${clean(r)}%`);
    const { data, error } = await q.limit(8);
    if (error) throw new Error(error.message);
    if (!data?.length) throw new Error(`No sequence found for "${r}".`);
    const exact = data.filter((s: Json) => String(s.name).toLowerCase() === r.toLowerCase());
    if (data.length > 1 && exact.length !== 1) {
      throw new Error(`More than one sequence matches "${r}": ${data.map((s: Json) => `${s.name} (id ${s.id})`).join('; ')}. Pass the id.`);
    }
    return (exact[0] || data[0]) as { id: string; name: string; stage: string; active: boolean; auto_start: boolean; booking_url: string | null };
  }

  async function stepsOf(seqId: string) {
    const { data, error } = await db.from('sequence_steps').select('step,delay_days,subject,body,active,new_thread')
      .eq('seq_id', seqId).order('step');
    if (error) throw new Error(error.message);
    return data as { step: number; delay_days: number; subject: string; body: string; active: boolean; new_thread: boolean }[];
  }

  async function leadsOn(seqId: string) {
    const { count, error } = await db.from('leads').select('id', { count: 'exact', head: true })
      .eq('seq_id', seqId).in('seq_state', ['running', 'paused']);
    if (error) throw new Error(error.message);
    return count || 0;
  }

  async function describeSequence(seqId: string) {
    const { stages } = await lookups();
    const { data: s, error } = await db.from('sequences').select('id,name,stage,active,auto_start,booking_url').eq('id', seqId).single();
    if (error) throw new Error(error.message);
    const steps = await stepsOf(seqId);
    const firstOn = steps.find(x => x.active)?.step;
    let day = 0;
    return {
      id: s.id, name: s.name, stage: stages.get(s.stage) || s.stage,
      switched_on: s.active, starts_automatically: s.auto_start,
      booking_link: s.booking_url || 'the same Calendly page the lead booked before',
      leads_getting_it_now: await leadsOn(seqId),
      emails: steps.map((x, i) => {
        if (x.active) day += Number(x.delay_days);
        return {
          email_number: i + 1, switched_on: x.active,
          send_after_days: Number(x.delay_days), roughly_day: x.active ? day : undefined,
          sent_as: x.step === firstOn || x.new_thread ? 'new email' : 'reply in the same thread',
          subject: x.subject, body: x.body,
        };
      }),
      placeholders: '{{first_name}} and {{booking_link}} are filled in for each lead when the email is sent.',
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
    description: 'Create a new follow-up email sequence for a stage, optionally with its emails. It is created switched OFF so nothing sends until the user turns it on with update_sequence. Emails can use {{first_name}} and {{booking_link}}.',
    inputSchema: z.object({
      name: z.string().min(1).max(80),
      stage: z.string().describe('Stage name, e.g. "No-show". Only stages that allow emails work.'),
      booking_url: z.string().optional().describe('A https://calendly.com/... link for {{booking_link}}. Empty = the Calendly page the lead booked before'),
      emails: z.array(z.object({
        subject: z.string().min(1).max(300),
        body: z.string().min(1).max(20000),
        send_after_days: z.number().min(0).max(90),
        new_email: z.boolean().default(false).describe('Send as a new email instead of a reply in the same thread (the first email is always new)'),
      })).max(30).optional(),
    }),
    annotations: editHint,
  }, run(async ({ name, stage, booking_url, emails }) => {
    const { data, error } = await db.from('sequences').insert({
      name: name.trim(), stage: await stageKey(stage), active: false, auto_start: false, booking_url: booking_url || null,
    }).select('id').single();
    if (error) throw new Error(error.message);
    if (emails?.length) {
      const rows = emails.map((e: Json, i: number) => ({
        seq_id: data.id, step: i + 1, subject: e.subject, body: e.body,
        delay_days: e.send_after_days, new_thread: !!e.new_email, active: true,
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
    description: 'Edit one email of a sequence (pass email_number, 1 = first email) or add a new one at the end (leave email_number out). Only the fields you pass change. Changing the delay moves the send date for leads already waiting on that email. Emails can use {{first_name}} and {{booking_link}}. New emails are added switched OFF unless switched_on is true.',
    inputSchema: z.object({
      sequence: z.string().describe('Sequence name or id'),
      email_number: z.number().int().min(1).max(30).optional().describe('Which email to edit, as numbered in get_sequence. Leave out to add a new email'),
      subject: z.string().min(1).max(300).optional(),
      body: z.string().min(1).max(20000).optional(),
      send_after_days: z.number().min(0).max(90).optional().describe('Days after the previous email (for email 1: after the lead enters the stage)'),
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
    if (a.send_after_days !== undefined) patch.delay_days = a.send_after_days;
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
      const next = Math.max(0, ...steps.map(x => x.step)) + 1;
      if (next > 30) throw new Error('A sequence can have up to 30 emails.');
      const { error } = await db.from('sequence_steps').insert({
        seq_id: s.id, step: next, subject: a.subject.trim(), body: a.body,
        delay_days: a.send_after_days ?? 2, active: a.switched_on ?? false, new_thread: a.new_email ?? false,
      });
      if (error) throw new Error(error.message);
    }
    const warn = merged.active !== false && merged.body && !String(merged.body).includes('{{booking_link}}')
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
