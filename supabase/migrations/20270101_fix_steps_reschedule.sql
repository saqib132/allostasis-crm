-- Fix: the reminder branch declared a plpgsql variable named l, which clashed with the
-- table alias l in the after-stage branch ("record l is not assigned yet"). That broke editing,
-- adding or deleting emails in normal sequences, and deleting a sequence. Variable renamed.

create or replace function private.steps_reschedule()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_seq uuid := coalesce(new.seq_id, old.seq_id); v_lead record; r record; v_left int;
begin
  if exists (select 1 from public.sequences q where q.id = v_seq and q.timing = 'before_call') then
    for v_lead in select id, sequence_step from public.leads where seq_id = v_seq and seq_state in ('running', 'paused') loop
      select * into r from private.crm_reminder_next(v_lead.id, v_seq, v_lead.sequence_step);
      if r.step is null then
        select count(*) into v_left from public.sequence_steps where seq_id = v_seq and active and step > v_lead.sequence_step;
        update public.leads set seq_state = 'finished', next_send_at = null, seq_skipped = seq_skipped + v_left,
          stop_reason = 'no reminder times left before the call' where id = v_lead.id;
      else
        update public.leads set next_send_at = r.send_at, sequence_step = r.step - 1, seq_skipped = seq_skipped + r.skipped
          where id = v_lead.id;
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
