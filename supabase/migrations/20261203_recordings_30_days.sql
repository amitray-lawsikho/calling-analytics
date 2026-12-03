-- Recordings kept for the last 30 days (Amit, 3 Dec 2026: the free database passed 500 MB). Every refresh ends with sus_trim:
-- All Call Recordings (call_rec) and the Suspicious Calls section (sus_calls, sus_day) keep the last 30 days, so the
-- suspicious counts and their recordings always cover the same days. sus_seen keeps 3 days. Calls and manual calls keep 60.
create or replace function public.sus_trim(p_from date) returns json language plpgsql security definer set search_path = public as $$
declare a int; b int; c int; r int; mb numeric; today date := (now() at time zone 'Asia/Kolkata')::date;
  rec_from date := greatest(p_from, today - 29);
begin
  delete from sus_calls where call_date < rec_from; get diagnostics a = row_count;
  delete from sus_day where call_date < rec_from; get diagnostics b = row_count;
  delete from sus_seen where call_date < today - 3; get diagnostics c = row_count;
  delete from call_rec where call_date < rec_from; get diagnostics r = row_count;
  mb := round(pg_database_size(current_database()) / 1000000.0);
  insert into sus_state (key, value) values ('rec_days', jsonb_build_object('days', 30, 'since', '2026-12-03'))
  on conflict (key) do update set value = excluded.value where sus_state.value->>'days' is distinct from '30';
  return json_build_object('calls', a, 'days', b, 'seen', c, 'rec', r, 'db_mb', mb, 'rec_days', 30);
end $$;

-- run it now
select public.sus_trim(((now() at time zone 'Asia/Kolkata')::date - 59));
