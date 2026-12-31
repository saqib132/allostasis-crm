-- "Before the call" reminders for the Upcoming stage.
--
-- A sequence now has a timing:
--   after_stage  (every sequence until now) = emails go N days after the lead enters the stage, then N days apart.
--   before_call  = each email goes a set number of hours before the lead's call (e.g. 168 = 7 days, 2 = 2 hours).
--
-- Rules for before_call (reminder) sequences:
--   * Only for the Upcoming stage (status 'booked').
--   * They start when a call is booked (Calendly or by hand) or a lead is moved to Upcoming with a future call.
--   * A reminder whose time already passed is skipped (someone booking 2 days out never gets the 7-day one).
--   * Send times stay inside 8am-7:59pm in the lead's time zone: a time outside that moves to 8am the same morning
--     (only if that is still 30+ minutes before the call) or 7:30pm the evening before, whichever is closer.
--   * A reschedule restarts the reminders for the new time (passed ones skipped again).
--   * A reply does NOT stop them. It is logged, flagged "needs reply" and posted to Slack; the rest still go.
--   * They stop on any stage change (showed up, no-show, cancel...), a bounce, a hand stop, or Justin canceling.
--   * leads.seq_skipped counts reminders skipped because their time had passed, so "1 of 2 sent" stays honest.

-- 1. Columns ---------------------------------------------------------------------------------------------------
alter table public.sequences add column if not exists timing text not null default 'after_stage';
alter table public.sequences drop constraint if exists sequences_timing_check;
alter table public.sequences add constraint sequences_timing_check
  check (timing in ('after_stage', 'before_call') and (timing <> 'before_call' or stage = 'booked'));

alter table public.sequence_steps add column if not exists before_hours numeric;
alter table public.sequence_steps drop constraint if exists sequence_steps_before_hours_check;
alter table public.sequence_steps add constraint sequence_steps_before_hours_check
  check (before_hours is null or (before_hours > 0 and before_hours <= 1440));

alter table public.leads add column if not exists seq_skipped integer not null default 0;

-- 2. Guards ----------------------------------------------------------------------------------------------------
-- A sequence cannot switch timing once it has emails (their timing fields would not make sense).
create or replace function private.sequences_timing_locked()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.timing is distinct from old.timing and exists (select 1 from public.sequence_steps s where s.seq_id = new.id) then
    raise exception 'A sequence cannot switch between "before the call" and "after the stage" once it has emails. Make a new sequence instead.';
  end if;
  return new;
end $$;
drop trigger if exists sequences_timing_locked on public.sequences;
create trigger sequences_timing_locked before update of timing on public.sequences
  for each row execute function private.sequences_timing_locked();

-- Reminder emails need an hours-before value, in order: each one closer to the call than the one before it.
create or replace function private.steps_before_call_check()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.sequences q where q.id = new.seq_id and q.timing = 'before_call') then
    return new;
  end if;
  if new.before_hours is null then
    raise exception 'A reminder needs a time before the call (hours or days).';
  end if;
  if exists (select 1 from public.sequence_steps s where s.seq_id = new.seq_id and s.step <> new.step and s.before_hours is not null
               and ((s.step < new.step and s.before_hours <= new.before_hours) or (s.step > new.step and s.before_hours >= new.before_hours))) then
    raise exception 'Reminders have to stay in order: each one closer to the call than the one before it.';
  end if;
  new.delay_days := 0;
  return new;
end $$;
drop trigger if exists sequence_steps_before_call_check on public.sequence_steps;
create trigger sequence_steps_before_call_check before insert or update on public.sequence_steps
  for each row execute function private.steps_before_call_check();

-- 3. Timing helpers --------------------------------------------------------------------------------------------
-- When a reminder set "p_hours before p_start" actually goes out, kept inside 8am-7:59pm in the lead's time zone.
create or replace function private.crm_reminder_at(p_start timestamptz, p_hours numeric, p_tz text)
returns timestamptz language plpgsql stable set search_path = '' as $$
declare
  tz text := case when exists (select 1 from pg_catalog.pg_timezone_names z where z.name = p_tz) then p_tz else 'America/Chicago' end;
  t timestamptz := p_start - make_interval(secs => (p_hours * 3600)::double precision);
  l timestamp := t at time zone tz;
  fwd timestamptz; back timestamptz;
begin
  if extract(hour from l) between 8 and 19 then return t; end if;
  if extract(hour from l) < 8 then
    fwd  := (date_trunc('day', l) + interval '8 hours') at time zone tz;
    back := (date_trunc('day', l) - interval '1 day' + interval '19 hours 30 minutes') at time zone tz;
  else
    fwd  := (date_trunc('day', l) + interval '1 day 8 hours') at time zone tz;
    back := (date_trunc('day', l) + interval '19 hours 30 minutes') at time zone tz;
  end if;
  if fwd <= p_start - interval '30 minutes' and (back < now() or fwd - t <= t - back) then return fwd; end if;
  return back;
end $$;

-- The next reminder to send after email p_after: its number, when it goes, and how many in between were skipped
-- because their time has passed. No row = nothing left before the call (or no call time).
create or replace function private.crm_reminder_next(p_lead uuid, p_seq uuid, p_after integer)
returns table(step integer, send_at timestamptz, skipped integer)
language sql stable set search_path = '' as $$
  select s.step, x.at,
    (select count(*) from public.sequence_steps s2
      where s2.seq_id = p_seq and s2.active and s2.step > p_after and s2.step < s.step)::int
  from public.leads l
  join public.sequence_steps s on s.seq_id = p_seq and s.active and s.step > p_after and s.before_hours is not null
  cross join lateral (select private.crm_reminder_at(l.meeting_start_time, s.before_hours, l.timezone) as at) x
  where l.id = p_lead and l.meeting_start_time > now()
    and x.at > now() - interval '5 minutes' and x.at < l.meeting_start_time
  order by s.step
  limit 1;
$$;

-- Start (or restart, after a reschedule) the Upcoming reminders for a lead whose call is in the future.
-- Leaves alone: leads not in Upcoming, other sequences running, and reminders Justin stopped by hand.
create or replace function private.crm_reminders_sync(p_lead uuid, p_by text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v public.leads; v_seq public.sequences; v_restart boolean := false; r record; v_left int;
begin
  select * into v from public.leads where id = p_lead for update;
  if not found or v.status <> 'booked' or v.meeting_start_time is null or v.meeting_start_time <= now() then return null; end if;

  select * into v_seq from public.sequences q where q.id = v.seq_id and q.timing = 'before_call';
  if found and v.seq_state in ('running', 'paused') then
    v_restart := true;
  elsif found and v.seq_state = 'stopped' and v.stop_reason = 'stopped by hand' then
    return null;
  elsif v.seq_state in ('running', 'paused') then
    return null;
  else
    select * into v_seq from public.sequences q
      where q.stage = 'booked' and q.timing = 'before_call' and q.active and q.auto_start limit 1;
    if not found then return null; end if;
  end if;

  select * into r from private.crm_reminder_next(v.id, v_seq.id, 0);
  if r.step is null then
    if v_restart then
      select count(*) into v_left from public.sequence_steps where seq_id = v_seq.id and active;
      update public.leads set seq_state = 'finished', next_send_at = null, sequence_step = 0, seq_skipped = v_left,
        stop_reason = 'call too soon for any reminder' where id = v.id;
      return jsonb_build_object('reminders', 'none_left', 'seq_name', v_seq.name);
    end if;
    return null;
  end if;

  -- Step 0 first so the enrollment log (leads_track_enrollment) sees a fresh start, then jump past skipped ones.
  update public.leads set seq_id = v_seq.id,
    seq_state = case when v_restart and seq_state = 'paused' then 'paused' else 'running' end,
    sequence_step = 0, seq_skipped = r.skipped, next_send_at = r.send_at, stop_reason = null,
    outlook_conversation_id = null, outlook_message_id = null
  where id = v.id;
  if r.step > 1 then update public.leads set sequence_step = r.step - 1 where id = v.id; end if;
  insert into public.activities (lead_id, type, meta) values (v.id, 'seq_started', jsonb_strip_nulls(jsonb_build_object(
    'by', coalesce(p_by, 'Booking'), 'seq_id', v_seq.id, 'seq_name', v_seq.name,
    'restarted', case when v_restart then true end, 'first_send', r.send_at, 'skipped', nullif(r.skipped, 0))));
  return jsonb_build_object('reminders', case when v_restart then 'restarted' else 'started' end,
    'seq_name', v_seq.name, 'first_send', r.send_at, 'skipped', r.skipped);
end $$;

-- 4. Start a sequence: reminder sequences schedule from the call time -----------------------------------------
create or replace function private.crm_start_seq(p_lead uuid, p_seq uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_first public.sequence_steps; v_timing text; r record;
begin
  select timing into v_timing from public.sequences where id = p_seq;
  if v_timing = 'before_call' then
    select * into r from private.crm_reminder_next(p_lead, p_seq, 0);
    if r.step is null then return false; end if;
    -- Step 0 first so the enrollment log sees a fresh start, then jump past reminders whose time has passed.
    update public.leads set seq_id = p_seq, seq_state = 'running', sequence_step = 0, seq_skipped = r.skipped,
      next_send_at = r.send_at, stop_reason = null, outlook_conversation_id = null, outlook_message_id = null, needs_reply = false
    where id = p_lead;
    if r.step > 1 then update public.leads set sequence_step = r.step - 1 where id = p_lead; end if;
    return true;
  end if;
  select * into v_first from public.sequence_steps where seq_id = p_seq and active order by step limit 1;
  if not found then return false; end if;
  update public.leads set seq_id = p_seq, seq_state = 'running', sequence_step = 0, seq_skipped = 0,
    next_send_at = now() + make_interval(secs => (v_first.delay_days * 86400)::double precision),
    stop_reason = null, outlook_conversation_id = null, outlook_message_id = null, needs_reply = false
  where id = p_lead;
  return true;
end $$;

-- 5. Due emails: adds timing, call time, time zone, Zoom and reschedule links for the reminder placeholders ------
drop function if exists public.crm_due_sends(integer);
drop function if exists private.crm_due_rows(integer);

create function private.crm_due_rows(p_limit integer default 20)
returns table(lead_id uuid, email text, name text, next_step integer, subject text, body text, conversation_id text,
  is_last_step boolean, event_type_uri text, seq_id uuid, seq_name text, booking_url text, stage text,
  timing text, meeting_start_time timestamptz, timezone text, join_url text, reschedule_url text)
language sql stable set search_path = '' as $$
  select l.id, l.email, l.name, s.step, s.subject, s.body,
    case when s.new_thread then null else l.outlook_conversation_id end,
    not exists (select 1 from public.sequence_steps s2 where s2.seq_id = l.seq_id and s2.active and s2.step > s.step),
    l.event_type_uri, q.id, q.name, q.booking_url, l.status,
    q.timing, l.meeting_start_time, l.timezone, b.join_url, b.reschedule_url
  from public.leads l
  join public.sequences q on q.id = l.seq_id and q.active
  join lateral (
    select * from public.sequence_steps s where s.seq_id = l.seq_id and s.active and s.step > l.sequence_step
    order by s.step limit 1
  ) s on true
  left join public.calendly_bookings b on b.invitee_uri = l.calendly_invitee_uri
  where l.seq_state = 'running'
    and l.next_send_at <= now()
    and not coalesce((select cs.sending_paused from public.crm_settings cs where cs.id = 1), false)
    and (
      -- Reminders: only before the call. Their time was already put inside 8am-7:59pm, so a few minutes late
      -- (the 5-minute check landing just after 8pm) still sends; anything older waits for the morning window.
      (q.timing = 'before_call' and l.meeting_start_time > now()
        and (l.next_send_at >= now() - interval '20 minutes'
          or extract(hour from now() at time zone (
               case when exists (select 1 from pg_catalog.pg_timezone_names z where z.name = l.timezone)
                 then l.timezone else 'America/Chicago' end)) between 8 and 19))
      or
      (q.timing <> 'before_call'
        and extract(hour from now() at time zone (
              case when exists (select 1 from pg_catalog.pg_timezone_names z where z.name = l.timezone)
                then l.timezone else 'America/Chicago' end)) between 8 and 19)
    )
  order by l.next_send_at
  limit p_limit;
$$;

create function public.crm_due_sends(p_limit integer default 20)
returns table(lead_id uuid, email text, name text, next_step integer, subject text, body text, conversation_id text,
  is_last_step boolean, event_type_uri text, seq_id uuid, seq_name text, booking_url text, stage text,
  timing text, meeting_start_time timestamptz, timezone text, join_url text, reschedule_url text)
language plpgsql security definer set search_path = '' as $$
begin
  update public.crm_settings set sender_last_run_at = now() where id = 1;
  return query select * from private.crm_due_rows(p_limit);
end $$;

revoke all on function private.crm_due_rows(integer) from public, anon, authenticated;
revoke all on function public.crm_due_sends(integer) from public, anon, authenticated;
grant execute on function public.crm_due_sends(integer) to service_role;

-- 6. After a send: reminders schedule the next one from the call time -----------------------------------------
create or replace function public.crm_record_sent(p_lead_id uuid, p_step integer, p_conversation_id text, p_message_id text, p_subject text, p_body text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v public.leads; v_next public.sequence_steps; v_total int; v_name text; v_timing text; r record;
  v_has_next boolean; v_at timestamptz; v_new_step int; v_skip int := 0;
begin
  select * into v from public.leads where id = p_lead_id for update;
  if not found then return jsonb_build_object('action', 'not_found'); end if;
  select count(*) into v_total from public.sequence_steps where seq_id = v.seq_id and active;
  select name, timing into v_name, v_timing from public.sequences where id = v.seq_id;

  if v_timing = 'before_call' then
    select * into r from private.crm_reminder_next(p_lead_id, v.seq_id, p_step);
    v_has_next := r.step is not null;
    v_at := r.send_at;
    v_new_step := case when v_has_next and v.seq_state = 'running' then r.step - 1 else p_step end;
    v_skip := case when v.seq_state <> 'running' then 0 when v_has_next then r.skipped
      else (select count(*) from public.sequence_steps where seq_id = v.seq_id and active and step > p_step) end;
  else
    select * into v_next from public.sequence_steps where seq_id = v.seq_id and active and step > p_step order by step limit 1;
    v_has_next := v_next.step is not null;
    v_at := case when v_has_next then now() + make_interval(secs => (v_next.delay_days * 86400)::double precision) end;
    v_new_step := p_step;
  end if;

  update public.leads set
    sequence_step = v_new_step, last_sent_at = now(), seq_skipped = seq_skipped + v_skip,
    -- A fresh email (first one, or the old thread was deleted) starts a new thread: follow-ups reply in that one.
    outlook_conversation_id = coalesce(nullif(p_conversation_id, ''), outlook_conversation_id),
    outlook_message_id = coalesce(p_message_id, outlook_message_id),
    next_send_at = case when seq_state <> 'running' then next_send_at when not v_has_next then null else v_at end,
    seq_state = case when seq_state = 'running' and not v_has_next then 'finished' else seq_state end,
    stop_reason = case when seq_state = 'running' and not v_has_next
      then case when v_timing = 'before_call' then 'all reminders sent' else 'sequence complete' end else stop_reason end
  where id = p_lead_id;

  if nullif(p_conversation_id, '') is not null then
    insert into public.lead_threads (conversation_id, lead_id) values (p_conversation_id, p_lead_id) on conflict do nothing;
  end if;

  insert into public.activities (lead_id, type, subject, body, meta)
  values (p_lead_id, 'email_sent', p_subject, p_body, jsonb_build_object('step', p_step, 'of', v_total, 'seq_id', v.seq_id, 'seq_name', v_name));
  return jsonb_build_object('action', 'recorded', 'finished', not v_has_next);
end $$;

-- 7. A reply: logged and flagged, but reminders keep going ----------------------------------------------------
create or replace function public.crm_record_inbound(p_lead_id uuid, p_message_id text, p_subject text, p_body text, p_kind text, p_reason text, p_from text default null, p_match text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v public.leads; v_following boolean; v_remind boolean; v_type text; v_from text; v_seq text; v_total int; v_sent int;
begin
  if p_message_id is not null and exists (select 1 from public.activities where meta ? 'message_id' and meta->>'message_id' = p_message_id) then
    return jsonb_build_object('action', 'duplicate', 'notify', false);
  end if;
  select * into v from public.leads where id = p_lead_id for update;
  if not found then return jsonb_build_object('action', 'not_found', 'notify', false); end if;
  v_following := v.seq_state in ('running','paused');
  v_remind := v_following and exists (select 1 from public.sequences q where q.id = v.seq_id and q.timing = 'before_call');
  v_from := case when p_from is not null and lower(p_from) <> lower(v.email) then lower(p_from) end;
  v_type := case when p_kind = 'bounce' then 'bounced'
                 when p_kind = 'human' and v_following then 'reply_received'
                 when p_kind = 'human' then 'email_received'
                 else 'auto_reply_ignored' end;
  select name into v_seq from public.sequences where id = v.seq_id;
  select count(*) into v_total from public.sequence_steps where seq_id = v.seq_id and active;
  select count(*) into v_sent from public.sequence_steps where seq_id = v.seq_id and active and step <= v.sequence_step;

  insert into public.activities (lead_id, type, subject, body, meta)
  values (v.id, v_type, p_subject, p_body, jsonb_build_object('message_id', p_message_id, 'reason', p_reason,
    'step_at_reply', v.sequence_step, 'from', v_from, 'match', p_match, 'stage_at_email', v.status,
    'seq_name', case when v_following then v_seq end,
    'reminders_continue', case when v_remind then true end));

  if p_kind = 'human' then
    update public.leads set needs_reply = true,
      seq_state = case when v_following and not v_remind then 'replied' else seq_state end,
      next_send_at = case when v_following and not v_remind then null else next_send_at end,
      stop_reason = case when v_following and not v_remind then 'replied' else stop_reason end
    where id = v.id;
    if v_following then
      return jsonb_build_object('action', 'replied', 'notify', true, 'lead_id', v.id, 'name', v.name, 'email', v.email,
        'from', v_from, 'step', v.sequence_step, 'of', v_total, 'seq_name', v_seq,
        'stage', private.crm_stage_label(v.status), 'reason', p_reason, 'subject', p_subject, 'body', p_body,
        'reminders_continue', v_remind, 'sent', greatest(v_sent - v.seq_skipped, 0),
        'total', greatest(v_total - v.seq_skipped, 0), 'call_time', v.meeting_start_time, 'timezone', v.timezone);
    end if;
    return jsonb_build_object('action', 'logged', 'notify', false);
  end if;

  if p_kind = 'bounce' and v_following then
    update public.leads set seq_state = 'stopped', next_send_at = null, stop_reason = 'email bounced' where id = v.id;
  else
    update public.leads set updated_at = now() where id = v.id;
  end if;
  return jsonb_build_object('action', v_type, 'notify', false);
end $$;

-- 8. Stage changes: a reminder sequence always schedules fresh from the call time -----------------------------
create or replace function public.crm_set_stage(p_lead_id uuid, p_stage text, p_by text default null, p_source text default 'crm', p_autostart boolean default null, p_mode text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v public.leads; v_seq public.sequences; v_next public.sequence_steps; v_by text; v_mode text;
  v_started boolean := false; v_held boolean := false; v_all_sent boolean := false; v_resumed int := null;
  v_last int; v_stopped text := null; v_steps int := 0; v_clear_call boolean;
begin
  perform private.crm_guard();
  if not exists (select 1 from public.stages s where s.key = p_stage) then
    raise exception 'unknown stage %', p_stage;
  end if;
  select * into v from public.leads where id = p_lead_id for update;
  if not found then return jsonb_build_object('action', 'not_found'); end if;
  v_by := private.crm_actor(p_by);
  if v.status = p_stage then
    return jsonb_build_object('action', 'unchanged', 'lead_id', v.id, 'name', v.name, 'email', v.email, 'stage', v.status);
  end if;
  v_mode := case when p_mode in ('restart','resume','none') then p_mode
                 when p_autostart is false then 'none'
                 when p_autostart is true then 'restart'
                 else 'auto' end;
  v_clear_call := p_stage = 'booked' and v.meeting_start_time is not null and v.meeting_start_time <= now();

  if v.seq_state in ('running','paused') then
    select name into v_stopped from public.sequences where id = v.seq_id;
    v_stopped := coalesce(v_stopped, 'sequence');
    update public.leads set seq_state = 'stopped', next_send_at = null,
      stop_reason = 'moved to ' || private.crm_stage_label(p_stage) where id = v.id;
  end if;

  update public.leads set status = p_stage, needs_reply = false,
    no_show_at = case when p_stage = 'no_show' then now() else no_show_at end,
    meeting_start_time = case when v_clear_call then null else meeting_start_time end,
    attendance_asked_at = case when p_stage = 'booked' then null else attendance_asked_at end,
    slack_attendance_ts = case when p_stage = 'booked' then null else slack_attendance_ts end
  where id = v.id;

  if v_mode <> 'none' then
    select * into v_seq from public.sequences where stage = p_stage and auto_start and active limit 1;
    if found then
      select max((a.meta->>'step')::int) into v_last from public.activities a
      where a.lead_id = v.id and a.type = 'email_sent' and a.meta->>'seq_id' = v_seq.id::text;
      -- Reminders belong to one call, so "already got it before" does not apply: always plan from the call time.
      if v_last is null or v_mode = 'restart' or v_seq.timing = 'before_call' then
        v_started := private.crm_start_seq(v.id, v_seq.id);
      elsif v_mode = 'resume' then
        select * into v_next from public.sequence_steps where seq_id = v_seq.id and active and step > v_last order by step limit 1;
        if found then
          update public.leads set seq_id = v_seq.id, seq_state = 'running', sequence_step = v_last,
            next_send_at = now(), stop_reason = null, needs_reply = false
          where id = v.id;
          v_started := true;
          v_resumed := v_next.step;
        else
          v_held := true; v_all_sent := true;
        end if;
      else
        v_held := true;
      end if;
      if v_started then select count(*) into v_steps from public.sequence_steps where seq_id = v_seq.id and active; end if;
    end if;
  end if;

  insert into public.activities (lead_id, type, meta) values (v.id, 'stage_changed', jsonb_build_object(
    'from', v.status, 'to', p_stage, 'by', v_by, 'source', p_source,
    'started', case when v_started then v_seq.name end,
    'resumed_at', v_resumed,
    'held', case when v_held then v_seq.name end,
    'stopped', v_stopped,
    'cleared_call', case when v_clear_call then v.meeting_start_time end));

  return jsonb_build_object('action', 'moved', 'lead_id', v.id, 'name', v.name, 'email', v.email,
    'from', v.status, 'to', p_stage, 'started', v_started, 'resumed_at', v_resumed, 'seq_name', v_seq.name,
    'steps', v_steps, 'held', v_held, 'all_sent', v_all_sent, 'stopped', v_stopped);
end $$;

-- 9. Calendly bookings: reminders start (new call) or restart (reschedule); a booking no longer stops them ------
create or replace function public.crm_upsert_booking(p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_email text := lower(trim(coalesce(p->>'email', '')));
  v public.leads; v_is_consult boolean := coalesce((p->>'is_consultation')::boolean, false);
  v_type text := nullif(p->>'event_type', ''); v_id uuid; v_following boolean; v_won_back boolean; v_seq_name text;
  v_client boolean; v_to_booked boolean; v_adopt boolean; v_reminding boolean; v_rem jsonb;
  v_old_inv text := nullif(p->>'old_invitee_uri', '');
  v_resched boolean := false; v_old_start timestamptz; v_reason text;
  v_new_booked timestamptz := coalesce(nullif(p->>'booked_at', '')::timestamptz, now());
  u_source text := private.crm_clean_utm(p->>'utm_source');
  u_medium text := private.crm_clean_utm(p->>'utm_medium');
  u_campaign text := private.crm_clean_utm(p->>'utm_campaign');
  u_term text := private.crm_clean_utm(p->>'utm_term');
  u_content text := private.crm_clean_utm(p->>'utm_content');
  v_utm jsonb;
begin
  if v_email = '' then return jsonb_build_object('action', 'skipped_no_email'); end if;
  v_utm := jsonb_strip_nulls(jsonb_build_object('source', u_source, 'medium', u_medium, 'campaign', u_campaign, 'ad_set', u_term, 'ad', u_content));
  select * into v from public.leads where lower(email) = v_email for update;

  if found then
    -- Calendly sometimes sends the same booking twice (webhook retry). The copy changes nothing.
    if coalesce(p->>'invitee_uri', '') <> '' and v.calendly_invitee_uri = p->>'invitee_uri' then
      return jsonb_build_object('action', 'skipped_repeat', 'lead_id', v.id);
    end if;
    -- Upcoming reminders are not "follow-ups to stop": a new time restarts them instead (below).
    v_reminding := v.seq_state in ('running','paused')
      and exists (select 1 from public.sequences q where q.id = v.seq_id and q.timing = 'before_call');
    v_following := v.seq_state in ('running','paused') and not v_reminding;
    v_won_back := v.status = 'no_show';
    v_client := v.status = 'client';
    v_to_booked := not v_client and (v_is_consult or v_won_back);
    if not (v_following or v_won_back or v_is_consult) then
      return jsonb_build_object('action', 'skipped_not_consultation');
    end if;
    -- A Calendly reschedule (they moved the call with the reschedule link) is not a new booking:
    -- keep the first booked_at, count it, and log the old and new call times. After a no-show it stays a rebook.
    v_resched := v_old_inv is not null and not v_won_back;
    if v_resched then
      select b.start_time, nullif(trim(b.cancel_reason), '') into v_old_start, v_reason
        from public.calendly_bookings b where b.invitee_uri = v_old_inv;
      v_old_start := coalesce(v_old_start, v.meeting_start_time);
    end if;
    -- Only fill in a source if the lead has none yet, and never let our own follow-up emails claim the lead.
    v_adopt := v.utm_source is null and v.utm_campaign is null
      and coalesce(u_source, u_campaign) is not null and coalesce(lower(u_source), '') <> 'crm-sequence';
    select name into v_seq_name from public.sequences where id = v.seq_id;
    update public.leads set
      seq_state = case when v_following then 'stopped' else seq_state end,
      next_send_at = case when v_following then null else next_send_at end,
      stop_reason = case when v_following then 'booked a call' else stop_reason end,
      status = case when v_to_booked then 'booked' else status end,
      attendance_asked_at = case when v_to_booked then null else attendance_asked_at end,
      slack_attendance_ts = case when v_to_booked then null else slack_attendance_ts end,
      name = coalesce(nullif(p->>'name', ''), name),
      calendly_invitee_uri = p->>'invitee_uri', calendly_event_uri = p->>'event_uri',
      event_type_name = p->>'event_name', meeting_start_time = (p->>'start_time')::timestamptz,
      event_type_uri = case when v_is_consult then coalesce(v_type, event_type_uri) else event_type_uri end,
      timezone = coalesce(nullif(p->>'timezone', ''), timezone),
      booked_at = case when v_resched then coalesce(booked_at, v_new_booked)
                       when v_is_consult or v_won_back then v_new_booked else booked_at end,
      call_set_by_hand = false,
      reschedule_count = reschedule_count + case when v_resched then 1 else 0 end,
      last_rescheduled_at = case when v_resched then v_new_booked else last_rescheduled_at end,
      questions_answers = case when v_is_consult then coalesce(p->'questions_answers', questions_answers) else questions_answers end,
      utm_source = case when v_adopt then u_source else utm_source end,
      utm_medium = case when v_adopt then u_medium else utm_medium end,
      utm_campaign = case when v_adopt then u_campaign else utm_campaign end,
      utm_term = case when v_adopt then u_term else utm_term end,
      utm_content = case when v_adopt then u_content else utm_content end
    where id = v.id;
    insert into public.activities (lead_id, type, subject, meta)
    values (v.id, case when v_won_back then 'rebooked' when v_resched then 'rescheduled' else 'booked' end, p->>'event_name',
      jsonb_strip_nulls(jsonb_build_object('start_time', p->>'start_time', 'invitee_uri', p->>'invitee_uri',
        'call_was', case when v_resched then v_old_start end,
        'old_invitee_uri', case when v_resched then v_old_inv end,
        'reason', case when v_resched then v_reason end,
        'after_step', case when v_following then v.sequence_step end, 'stopped', case when v_following then v_seq_name end,
        'stayed_client', case when v_client then true end,
        'utm', case when v_utm <> '{}'::jsonb and not v_resched then v_utm end)));
    update public.calendly_bookings set lead_id = v.id where invitee_uri = p->>'invitee_uri' and lead_id is null;
    v_rem := private.crm_reminders_sync(v.id, 'Calendly booking');
    return jsonb_build_object('action', case when v_won_back then 'rebooked' when v_following then 'booked_stopped'
        when v_resched then 'rescheduled' else 'updated' end,
      'lead_id', v.id, 'name', v.name, 'email', v.email, 'after_step', v.sequence_step,
      'seq_name', v_seq_name, 'event_name', p->>'event_name',
      'call_was', v_old_start, 'reason', v_reason, 'reschedule_count', v.reschedule_count + case when v_resched then 1 else 0 end,
      'reminders', v_rem->>'reminders');
  end if;

  if not v_is_consult then return jsonb_build_object('action', 'skipped_not_consultation'); end if;

  insert into public.leads (email, name, status, calendly_invitee_uri, calendly_event_uri,
    event_type_name, event_type_uri, meeting_start_time, timezone, questions_answers,
    utm_campaign, utm_source, utm_medium, utm_term, utm_content, booked_at)
  values (v_email, nullif(p->>'name', ''), 'booked', p->>'invitee_uri', p->>'event_uri',
    p->>'event_name', v_type, (p->>'start_time')::timestamptz, nullif(p->>'timezone', ''),
    coalesce(p->'questions_answers', '[]'::jsonb),
    u_campaign, u_source, u_medium, u_term, u_content, v_new_booked)
  on conflict ((lower(email))) do nothing
  returning id into v_id;
  if v_id is null then
    return public.crm_upsert_booking(p);
  end if;
  insert into public.activities (lead_id, type, subject, meta)
  values (v_id, 'booked', p->>'event_name', jsonb_strip_nulls(jsonb_build_object('start_time', p->>'start_time',
    'invitee_uri', p->>'invitee_uri', 'utm', case when v_utm <> '{}'::jsonb then v_utm end)));
  update public.calendly_bookings set lead_id = v_id where invitee_uri = p->>'invitee_uri' and lead_id is null;
  v_rem := private.crm_reminders_sync(v_id, 'Calendly booking');
  return jsonb_build_object('action', 'created', 'lead_id', v_id, 'reminders', v_rem->>'reminders');
end $$;

-- 10. Call moved by hand: reminders start or restart for the new time -----------------------------------------
create or replace function public.crm_move_call(p_lead_id uuid, p_start timestamptz, p_reason text default null, p_by text default null, p_source text default 'crm')
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v public.leads; v_by text; v_reason text := nullif(left(trim(coalesce(p_reason, '')), 500), '');
  v_kind text; v_was timestamptz; v_stage jsonb := null; v_client boolean;
  v_old_start timestamptz; v_old_upcoming boolean := false; v_rem jsonb := null;
begin
  perform private.crm_guard();
  if p_start is null then raise exception 'Pick the new call time.'; end if;
  if p_start < now() - interval '14 days' or p_start > now() + interval '365 days' then
    raise exception 'The call time has to be within the last 14 days or the next year.';
  end if;
  select * into v from public.leads where id = p_lead_id for update;
  if not found then return jsonb_build_object('action', 'not_found'); end if;
  v_by := private.crm_actor(p_by);
  v_was := v.meeting_start_time;
  v_client := v.status = 'client';

  if v.status = 'booked' and v_was = p_start then
    return jsonb_build_object('action', 'unchanged', 'lead_id', v.id, 'name', v.name, 'email', v.email, 'start_time', p_start);
  end if;

  v_kind := case when v.status = 'no_show' then 'rebooked' when v_was is not null then 'rescheduled' else 'booked' end;

  -- Not in Upcoming (and not a client): move them there first. That stops any follow-up emails, sends nothing new.
  if v.status <> 'booked' and not v_client then
    v_stage := public.crm_set_stage(v.id, 'booked', v_by, p_source, null, 'none');
  end if;

  -- The Calendly booking they had is now out of date. Mark it moved, and unlink it so a later cancel of that old
  -- booking in Calendly cannot touch the new call (or mark them Not interested).
  if v.calendly_invitee_uri is not null then
    update public.calendly_bookings set moved_by_hand_at = now(), moved_to = p_start
      where invitee_uri = v.calendly_invitee_uri and invitee_status = 'active'
      returning start_time into v_old_start;
    v_old_upcoming := v_old_start is not null and v_old_start > now();
  end if;

  update public.leads set
    meeting_start_time = p_start,
    call_set_by_hand = true,
    calendly_invitee_uri = null, calendly_event_uri = null,
    event_type_name = coalesce(event_type_name, '15-Minute Coaching Consultation with Dr. Justin'),
    attendance_asked_at = null, slack_attendance_ts = null, calendly_checked_at = null,
    booked_at = case when v_kind = 'rescheduled' then coalesce(booked_at, now()) else now() end,
    reschedule_count = reschedule_count + case when v_kind = 'rescheduled' then 1 else 0 end,
    last_rescheduled_at = case when v_kind = 'rescheduled' then now() else last_rescheduled_at end
  where id = v.id;

  insert into public.activities (lead_id, type, subject, meta)
  values (v.id, v_kind, coalesce(v.event_type_name, '15-Minute Coaching Consultation with Dr. Justin'),
    jsonb_strip_nulls(jsonb_build_object('by_hand', true, 'by', v_by, 'source', p_source,
      'start_time', p_start, 'call_was', v_was, 'reason', v_reason,
      'old_invitee_uri', v.calendly_invitee_uri,
      'old_booking_still_in_calendly', case when v_old_upcoming then v_old_start end,
      'stayed_client', case when v_client then true end)));

  if not v_client then v_rem := private.crm_reminders_sync(v.id, v_by); end if;

  return jsonb_build_object('action', v_kind, 'lead_id', v.id, 'name', v.name, 'email', v.email,
    'from_stage', v.status, 'moved_to_upcoming', v_stage is not null,
    'stopped', v_stage->>'stopped', 'call_was', v_was, 'start_time', p_start,
    'old_calendly_booking_upcoming', v_old_upcoming, 'old_calendly_booking_time', case when v_old_upcoming then v_old_start end,
    'reminders', v_rem->>'reminders', 'reminders_first_send', v_rem->>'first_send');
end $$;

-- 11. Justin cancels in Calendly: no call on the books, so reminders stop ------------------------------------
create or replace function public.crm_booking_canceled(p_invitee_uri text, p_rescheduled boolean default false, p_reason text default null, p_by_host boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v public.leads; r jsonb; v_lead uuid; v_reason text := nullif(trim(coalesce(p_reason, '')), '');
begin
  if coalesce(p_rescheduled, false) then
    -- The cancel half of a reschedule. The new booking (crm_upsert_booking) does the real work; this only makes
    -- sure the reason they typed reaches the "Rescheduled" timeline entry, whichever of the two arrives first.
    -- Locking the lead makes the two wait for each other instead of missing each other.
    select l.id into v_lead from public.leads l
      where l.calendly_invitee_uri = p_invitee_uri
         or l.id = (select b.lead_id from public.calendly_bookings b where b.invitee_uri = p_invitee_uri)
         or lower(l.email) = (select lower(b.email) from public.calendly_bookings b where b.invitee_uri = p_invitee_uri)
      limit 1;
    if v_lead is not null then perform 1 from public.leads where id = v_lead for update; end if;
    if v_reason is not null then
      update public.calendly_bookings set cancel_reason = coalesce(cancel_reason, v_reason), rescheduled = true
        where invitee_uri = p_invitee_uri;
      if v_lead is not null then
        update public.activities set meta = meta || jsonb_build_object('reason', v_reason)
          where lead_id = v_lead and type = 'rescheduled' and meta->>'old_invitee_uri' = p_invitee_uri and meta->>'reason' is null;
      end if;
    end if;
    return jsonb_build_object('action', 'skipped_rescheduled');
  end if;
  select * into v from public.leads where calendly_invitee_uri = p_invitee_uri for update;
  if not found or v.status <> 'booked' then return jsonb_build_object('action', 'skipped'); end if;

  if coalesce(p_by_host, false) then
    -- Justin canceled (e.g. he could not make it). Keep them in Upcoming with no call on the books,
    -- so nobody asks "did they show up?" for a call that never happened. Their call reminders stop.
    update public.leads set meeting_start_time = null, attendance_asked_at = null, slack_attendance_ts = null,
      seq_state = case when seq_state in ('running','paused') then 'stopped' else seq_state end,
      next_send_at = case when seq_state in ('running','paused') then null else next_send_at end,
      stop_reason = case when seq_state in ('running','paused') then 'Justin canceled the call' else stop_reason end
    where id = v.id;
    insert into public.activities (lead_id, type, meta) values (v.id, 'canceled', jsonb_build_object(
      'reason', nullif(p_reason, ''), 'by', 'Justin (Calendly)', 'by_host', true, 'call_was', v.meeting_start_time));
    return jsonb_build_object('action', 'host_canceled', 'lead_id', v.id, 'name', v.name, 'email', v.email,
      'reason', nullif(p_reason, ''));
  end if;

  r := public.crm_set_stage(v.id, 'not_interested', 'Calendly', 'calendly');
  update public.leads set stop_reason = 'canceled booking' where id = v.id;
  insert into public.activities (lead_id, type, meta) values (v.id, 'canceled', jsonb_build_object(
    'reason', nullif(p_reason, ''), 'before_call', v.meeting_start_time > now()));
  return jsonb_build_object('action', 'canceled', 'lead_id', v.id, 'name', v.name, 'email', v.email,
    'reason', nullif(p_reason, ''), 'started', r->'started', 'seq_name', r->>'seq_name');
end $$;

-- 12. Buttons on a lead: continue / resume a reminder sequence from the call time, never "send now" -----------
create or replace function public.crm_sequence_action(p_lead_id uuid, p_action text, p_seq_id uuid default null, p_by text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v public.leads; v_seq public.sequences; v_by text; v_next int; v_ok boolean; r record; v_left int;
begin
  perform private.crm_guard();
  select * into v from public.leads where id = p_lead_id for update;
  if not found then return jsonb_build_object('action', 'not_found', 'ok', false); end if;
  v_by := private.crm_actor(p_by);

  if p_action = 'start' then
    if p_seq_id is null then
      select * into v_seq from public.sequences where stage = v.status and auto_start and active limit 1;
    else
      select * into v_seq from public.sequences where id = p_seq_id;
    end if;
    if v_seq.id is null then return jsonb_build_object('action', 'start', 'ok', false, 'message', 'No sequence to start for this stage'); end if;
    if not v_seq.active then return jsonb_build_object('action', 'start', 'ok', false, 'message', 'That sequence is switched off'); end if;
    if v_seq.stage <> v.status then
      return jsonb_build_object('action', 'start', 'ok', false, 'message', 'That sequence is for the ' || private.crm_stage_label(v_seq.stage) || ' stage');
    end if;
    v_ok := private.crm_start_seq(v.id, v_seq.id);
    if not v_ok then
      return jsonb_build_object('action', 'start', 'ok', false, 'message', case when v_seq.timing = 'before_call'
        then case when v.meeting_start_time is null or v.meeting_start_time <= now() then 'This lead has no upcoming call time'
                  else 'The call is too soon: every reminder''s time has already passed' end
        else 'That sequence has no emails yet' end);
    end if;
    select * into v from public.leads where id = p_lead_id;
    insert into public.activities (lead_id, type, meta) values (v.id, 'seq_started', jsonb_strip_nulls(jsonb_build_object('by', v_by, 'seq_id', v_seq.id, 'seq_name', v_seq.name,
      'first_send', case when v_seq.timing = 'before_call' then v.next_send_at end, 'skipped', nullif(v.seq_skipped, 0))));
    return jsonb_build_object('action', 'start', 'ok', true, 'seq_name', v_seq.name, 'name', v.name, 'email', v.email,
      'first_send', v.next_send_at, 'skipped', v.seq_skipped);

  elsif p_action = 'continue' then
    if v.seq_id is null or v.seq_state not in ('replied','stopped','paused') then
      return jsonb_build_object('action', 'continue', 'ok', false, 'message', 'There is no stopped sequence to continue');
    end if;
    select * into v_seq from public.sequences where id = v.seq_id;
    if v_seq.stage is distinct from v.status then
      return jsonb_build_object('action', 'continue', 'ok', false, 'message',
        'That sequence is for the ' || coalesce(private.crm_stage_label(v_seq.stage), 'old') || ' stage, and this lead has moved on. Start a new one instead.');
    end if;
    if v_seq.timing = 'before_call' then
      select * into r from private.crm_reminder_next(v.id, v.seq_id, v.sequence_step);
      if r.step is null then
        select count(*) into v_left from public.sequence_steps where seq_id = v.seq_id and active and step > v.sequence_step;
        update public.leads set seq_state = 'finished', next_send_at = null, seq_skipped = seq_skipped + v_left,
          stop_reason = 'no reminder times left before the call' where id = v.id;
        return jsonb_build_object('action', 'continue', 'ok', false, 'message', 'No reminder times are left before this call');
      end if;
      update public.leads set seq_state = 'running', next_send_at = r.send_at, sequence_step = r.step - 1,
        seq_skipped = seq_skipped + r.skipped, stop_reason = null where id = v.id;
      v_next := r.step;
    else
      select step into v_next from public.sequence_steps where seq_id = v.seq_id and active and step > v.sequence_step order by step limit 1;
      if v_next is null then
        update public.leads set seq_state = 'finished', needs_reply = false, stop_reason = 'sequence complete' where id = v.id;
        return jsonb_build_object('action', 'continue', 'ok', false, 'message', 'All emails in this sequence were already sent');
      end if;
      update public.leads set seq_state = 'running', next_send_at = now(), stop_reason = null, needs_reply = false where id = v.id;
    end if;
    insert into public.activities (lead_id, type, meta) values (v.id, 'seq_continued', jsonb_build_object('by', v_by, 'seq_id', v.seq_id, 'seq_name', v_seq.name, 'next_step', v_next));
    return jsonb_build_object('action', 'continue', 'ok', true, 'seq_name', v_seq.name, 'next_step', v_next, 'name', v.name, 'email', v.email);

  elsif p_action = 'pause' then
    if v.seq_state <> 'running' then return jsonb_build_object('action', 'pause', 'ok', false, 'message', 'Nothing is running'); end if;
    update public.leads set seq_state = 'paused' where id = v.id;
    insert into public.activities (lead_id, type, meta) values (v.id, 'seq_paused', jsonb_build_object('by', v_by, 'seq_id', v.seq_id));
    return jsonb_build_object('action', 'pause', 'ok', true);

  elsif p_action = 'resume' then
    if v.seq_state <> 'paused' then return jsonb_build_object('action', 'resume', 'ok', false, 'message', 'Nothing is paused'); end if;
    if exists (select 1 from public.sequences q where q.id = v.seq_id and q.timing = 'before_call') then
      -- A reminder whose time passed while paused is skipped rather than sent late with the wrong timing.
      select * into r from private.crm_reminder_next(v.id, v.seq_id, v.sequence_step);
      if r.step is null then
        select count(*) into v_left from public.sequence_steps where seq_id = v.seq_id and active and step > v.sequence_step;
        update public.leads set seq_state = 'finished', next_send_at = null, seq_skipped = seq_skipped + v_left,
          stop_reason = 'no reminder times left before the call' where id = v.id;
        return jsonb_build_object('action', 'resume', 'ok', false, 'message', 'No reminder times are left before this call');
      end if;
      update public.leads set seq_state = 'running', next_send_at = r.send_at, sequence_step = r.step - 1,
        seq_skipped = seq_skipped + r.skipped where id = v.id;
    else
      update public.leads set seq_state = 'running', next_send_at = coalesce(next_send_at, now()) where id = v.id;
    end if;
    insert into public.activities (lead_id, type, meta) values (v.id, 'seq_resumed', jsonb_build_object('by', v_by, 'seq_id', v.seq_id));
    return jsonb_build_object('action', 'resume', 'ok', true);

  elsif p_action = 'stop' then
    if v.seq_state not in ('running','paused','replied') and not v.needs_reply then
      return jsonb_build_object('action', 'stop', 'ok', false, 'message', 'Nothing to stop');
    end if;
    update public.leads set seq_state = case when seq_state in ('running','paused','replied') then 'stopped' else seq_state end,
      next_send_at = null, needs_reply = false,
      stop_reason = case when seq_state in ('running','paused','replied') then 'stopped by hand' else stop_reason end
    where id = v.id;
    insert into public.activities (lead_id, type, meta) values (v.id, 'seq_stopped', jsonb_build_object('by', v_by, 'seq_id', v.seq_id));
    return jsonb_build_object('action', 'stop', 'ok', true, 'name', v.name, 'email', v.email);

  elsif p_action = 'handled' then
    update public.leads set needs_reply = false where id = v.id;
    insert into public.activities (lead_id, type, meta) values (v.id, 'marked_handled', jsonb_build_object('by', v_by));
    return jsonb_build_object('action', 'handled', 'ok', true);
  end if;

  raise exception 'unknown action %', p_action;
end $$;

-- 13. Editing a reminder's timing moves the scheduled send for leads already waiting ------------------------
create or replace function private.steps_reschedule()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_seq uuid := coalesce(new.seq_id, old.seq_id); l record; r record; v_left int;
begin
  if exists (select 1 from public.sequences q where q.id = v_seq and q.timing = 'before_call') then
    for l in select id, sequence_step from public.leads where seq_id = v_seq and seq_state in ('running', 'paused') loop
      select * into r from private.crm_reminder_next(l.id, v_seq, l.sequence_step);
      if r.step is null then
        select count(*) into v_left from public.sequence_steps where seq_id = v_seq and active and step > l.sequence_step;
        update public.leads set seq_state = 'finished', next_send_at = null, seq_skipped = seq_skipped + v_left,
          stop_reason = 'no reminder times left before the call' where id = l.id;
      else
        update public.leads set next_send_at = r.send_at, sequence_step = r.step - 1, seq_skipped = seq_skipped + r.skipped
          where id = l.id;
      end if;
    end loop;
    return null;
  end if;

  with cur as (
    select s.step, s.delay_days, s.active from public.sequence_steps s where s.seq_id = v_seq
  ), prev as (
    select c.step, c.delay_days, c.active from cur c
      where not (tg_op in ('INSERT', 'UPDATE') and c.step = new.step)
    union all
    select old.step, old.delay_days, old.active where tg_op in ('UPDATE', 'DELETE')
  ), plan as (
    select l.id,
      (select p.step from prev p where p.active and p.step > l.sequence_step order by p.step limit 1) o_step,
      (select p.delay_days from prev p where p.active and p.step > l.sequence_step order by p.step limit 1) o_delay,
      (select c.step from cur c where c.active and c.step > l.sequence_step order by c.step limit 1) n_step,
      (select c.delay_days from cur c where c.active and c.step > l.sequence_step order by c.step limit 1) n_delay
    from public.leads l
    where l.seq_id = v_seq and l.seq_state in ('running', 'paused')
  )
  update public.leads l set next_send_at = case
      when p.o_step is null then coalesce(l.last_sent_at, now()) + make_interval(secs => (p.n_delay * 86400)::double precision)
      else coalesce(l.next_send_at, now()) + make_interval(secs => ((p.n_delay - p.o_delay) * 86400)::double precision)
    end
  from plan p
  where l.id = p.id and p.n_step is not null
    and (p.o_step is distinct from p.n_step or p.o_delay is distinct from p.n_delay);
  return null;
end $$;

drop trigger if exists sequence_steps_reschedule on public.sequence_steps;
create trigger sequence_steps_reschedule after insert or delete or update of delay_days, active, before_hours
  on public.sequence_steps for each row execute function private.steps_reschedule();

revoke all on function private.crm_reminder_at(timestamptz, numeric, text) from public, anon, authenticated;
revoke all on function private.crm_reminder_next(uuid, uuid, integer) from public, anon, authenticated;
revoke all on function private.crm_reminders_sync(uuid, text) from public, anon, authenticated;
revoke all on function private.sequences_timing_locked() from public, anon, authenticated;
revoke all on function private.steps_before_call_check() from public, anon, authenticated;
