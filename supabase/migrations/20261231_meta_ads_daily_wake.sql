-- Wakes n8n "CRM 9 - Meta Ads Daily Sync" once a day, from the same 5-minute timer as the other CRM workflows.
-- The webhook URL lives in private.n8n_hooks (name 'ads'); it is not kept in this public repo.
-- Fires at or after 13:00 UTC (6pm Pakistan, 7am US Central) if Meta has not been synced yet that UTC day.
-- If a run fails, it tries again at most every 2 hours until the day ends (n8n_wake's daily caps still apply).

create or replace function private.crm_tick()
 returns jsonb
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare r jsonb := '{}'; v_due boolean;
begin
  update public.crm_settings set scheduler_last_run_at = now(), wake_limit_hit = null where id = 1;

  -- 1. Emails due (inside the 8am-7pm window, sending not paused)
  v_due := exists (select 1 from private.crm_due_rows(1));
  if v_due then r := r || jsonb_build_object('sender', private.n8n_wake('sender')); end if;
  -- Stuck = emails have been due and n8n has not picked them up for 20+ minutes.
  update public.crm_settings
     set sender_stuck = v_due and coalesce(sender_last_run_at, '-infinity'::timestamptz) < now() - interval '20 minutes'
   where id = 1;

  -- 2. Calls that ended 30+ min ago and nobody has been asked about in Slack yet
  if exists (select 1 from public.crm_attendance_due()) then
    r := r || jsonb_build_object('attendance', private.n8n_wake('attendance'));
  end if;

  -- 3. Calendly no-show check (backup for the Slack buttons). Backs off: checks at about
  --    20m, 40m, 80m, 2.7h, 5.3h, 10.7h, 21h and once more after 24h, then the lead is settled.
  if exists (
    select 1 from public.leads l
    where l.status = 'booked' and l.calendly_invitee_uri is not null
      and l.meeting_start_time < now() - interval '20 minutes'
      and l.meeting_start_time > now() - interval '7 days'
      and (l.calendly_checked_at is null
        or now() - l.calendly_checked_at >= greatest(interval '20 minutes', l.calendly_checked_at - l.meeting_start_time)
        or (now() > l.meeting_start_time + interval '24 hours' and l.calendly_checked_at < l.meeting_start_time + interval '24 hours'))
  ) then
    if private.n8n_wake('noshow') then
      update public.leads set calendly_checked_at = now()
       where status = 'booked' and calendly_invitee_uri is not null
         and meeting_start_time < now() - interval '20 minutes'
         and meeting_start_time > now() - interval '7 days';
      r := r || '{"noshow":true}'::jsonb;
    end if;
  end if;

  -- 4. Emails written in the CRM: retry any still waiting after 2 minutes (CRM 7 missed its wake-up),
  --    and flag any stuck "sending" for 15+ minutes instead of guessing whether Outlook sent it.
  if exists (select 1 from public.outbox where status = 'queued' and created_at < now() - interval '2 minutes') then
    r := r || jsonb_build_object('outbox', private.n8n_wake('outbox'));
  end if;
  update public.outbox set status = 'failed',
         error = 'No answer from Outlook. Check Justin''s Sent folder before sending it again.'
   where status = 'sending' and claimed_at < now() - interval '15 minutes';

  -- 5. New leads (10+ min old) whose older emails have not been looked up in Outlook yet (CRM 8, once per person).
  if exists (select 1 from public.leads where history_checked_at is null and email like '%@%'
               and created_at < now() - interval '10 minutes') then
    r := r || jsonb_build_object('history', private.n8n_wake('history'));
  end if;

  -- 6. Meta ads, once a day (CRM 9): from 13:00 UTC, if there is no sync yet this UTC day
  --    and no wake-up in the last 2 hours.
  if (now() at time zone 'UTC')::time >= time '13:00'
     and not exists (select 1 from public.meta_sync_runs where at >= date_trunc('day', now() at time zone 'UTC') at time zone 'UTC')
     and not exists (select 1 from private.n8n_wakes where hook = 'ads' and at > now() - interval '2 hours') then
    r := r || jsonb_build_object('ads', private.n8n_wake('ads'));
  end if;

  delete from private.n8n_wakes where at < now() - interval '90 days';
  return r;
end $function$;
