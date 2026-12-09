-- All Call Recordings paused to save space (Amit, 9 Dec 2026: "delete all call recordings ... keep suspicious ones for 30 days,
-- once we upgrade we can have"). Switch: sus_state 'call_rec' {"paused": true}. While paused the refresh stores no call_rec rows
-- and sus_trim empties the table; Suspicious calls (sus_calls, sus_day) keep their 30 days. To resume after the Supabase Pro
-- upgrade: update sus_state set value = '{"paused": false}' where key = 'call_rec';
insert into sus_state (key, value) values ('call_rec', '{"paused": true}') on conflict (key) do update set value = excluded.value;

create or replace function public._call_rec_paused() returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select (value->>'paused')::boolean from sus_state where key = 'call_rec'), false) $$;
revoke all on function public._call_rec_paused() from public, anon, authenticated;

create or replace function public.sus_ingest(p_rows jsonb)
 returns integer language plpgsql security definer set search_path to 'public' as $function$
declare n int;
begin
  drop table if exists _r, _ins, _new;
  create temp table _r on commit drop as
    select (r->>'id')::bigint id, (r->>'d')::date d, r->>'caller' caller, r->>'src' src, r->>'k' k,
           coalesce((r->>'agent')::boolean, false) agent, coalesce((r->>'talk')::int, 0) talk, (r->>'cring')::int cring,
           coalesce((r->>'low')::boolean, false) low, r->>'num' num, (r->>'dt')::timestamptz dt, r->>'rec' rec, r->>'ref' ref
    from jsonb_array_elements(p_rows) r;
  create temp table _ins (id bigint) on commit drop;
  with ins as (insert into sus_seen (id, call_date, src) select distinct on (id) id, d, src from _r on conflict do nothing returning id)
  insert into _ins select id from ins;
  get diagnostics n = row_count;
  create temp table _new on commit drop as select r.* from _r r join _ins using (id);
  insert into sus_day as s (call_date, caller, src, calls, reached, answered, ans_agent, c5, c10, c20, c60, c180, lowring, exec_busy, talk_sec)
  select d, caller, src, count(*), count(*) filter (where k in ('A','R')), count(*) filter (where k = 'A'),
         count(*) filter (where k = 'A' and agent), count(*) filter (where k = 'A' and agent and talk <= 5),
         count(*) filter (where k = 'A' and agent and talk <= 10), count(*) filter (where k = 'A' and agent and talk <= 20),
         count(*) filter (where k = 'A' and agent and talk <= 60), count(*) filter (where k = 'A' and agent and talk <= 180),
         count(*) filter (where k = 'R' and low), count(*) filter (where k = 'X'), coalesce(sum(talk) filter (where k = 'A'), 0)
  from (select distinct on (id) * from _new) x group by 1, 2, 3
  on conflict (call_date, caller, src) do update set calls = s.calls + excluded.calls, reached = s.reached + excluded.reached,
    answered = s.answered + excluded.answered, ans_agent = s.ans_agent + excluded.ans_agent, c5 = s.c5 + excluded.c5,
    c10 = s.c10 + excluded.c10, c20 = s.c20 + excluded.c20, c60 = s.c60 + excluded.c60, c180 = s.c180 + excluded.c180,
    lowring = s.lowring + excluded.lowring, exec_busy = s.exec_busy + excluded.exec_busy, talk_sec = s.talk_sec + excluded.talk_sec;
  insert into sus_calls (id, src, call_datetime, call_date, caller, client_number, talk_sec, cring_sec, recording, ref)
  select distinct on (id) id, src, dt, d, caller, num, talk, cring, nullif(rec, ''), ref from _r
  where k = 'A' and agent and talk <= 180 and dt is not null
  on conflict (id) do update set recording = coalesce(excluded.recording, sus_calls.recording);
  if not _call_rec_paused() then
    insert into call_rec as cr (id, call_date, src, talk_sec, agent_end, rec, call_datetime, caller, client_number)
    select distinct on (r.id) r.id, r.d, r.src, r.talk, r.agent, r.rec, coalesce(r.dt, c.call_datetime), coalesce(nullif(r.caller, ''), c.call_owner),
           coalesce(nullif(r.num, ''), c.client_number)
    from _r r left join calls c on c.id = r.id and (r.dt is null or coalesce(r.num, '') = '')
    where r.k = 'A' and coalesce(r.rec, '') <> ''
    on conflict (id) do update set rec = excluded.rec, talk_sec = excluded.talk_sec, agent_end = excluded.agent_end,
      call_datetime = coalesce(excluded.call_datetime, cr.call_datetime), caller = coalesce(excluded.caller, cr.caller),
      client_number = coalesce(excluded.client_number, cr.client_number);
  end if;
  return n;
end $function$;

create or replace function public.sus_trim(p_from date)
 returns json language plpgsql security definer set search_path to 'public' as $function$
declare a int; b int; c int; r int; mb numeric; today date := (now() at time zone 'Asia/Kolkata')::date;
  rec_from date := greatest(p_from, today - 29);
begin
  delete from sus_calls where call_date < rec_from; get diagnostics a = row_count;
  delete from sus_day where call_date < rec_from; get diagnostics b = row_count;
  delete from sus_seen where call_date < today - 3; get diagnostics c = row_count;
  if _call_rec_paused() then delete from call_rec; else delete from call_rec where call_date < rec_from; end if;
  get diagnostics r = row_count;
  mb := round(pg_database_size(current_database()) / 1000000.0);
  insert into sus_state (key, value) values ('rec_days', jsonb_build_object('days', 30, 'since', '2026-12-03'))
  on conflict (key) do update set value = excluded.value where sus_state.value->>'days' is distinct from '30';
  return json_build_object('calls', a, 'days', b, 'seen', c, 'rec', r, 'db_mb', mb, 'rec_days', 30, 'rec_paused', _call_rec_paused());
end $function$;

create or replace function public.sus_meta()
 returns json language sql stable security definer set search_path to 'public' as $function$
  select json_build_object(
    'min_date', (select min(call_date) from sus_day), 'max_date', (select max(call_date) from sus_day),
    'teams', (select coalesce(json_agg(t order by t), '[]') from (select distinct t.team_name t from sus_day d join team_map t on t.merge_key = lower(trim(d.caller)) where t.team_name <> '') x),
    'verticals', (select coalesce(json_agg(v order by v), '[]') from (select distinct t.vertical v from sus_day d join team_map t on t.merge_key = lower(trim(d.caller)) where t.vertical <> '') y),
    'callers', (select coalesce(json_agg(json_build_object('caller', c, 'team', tm, 'vertical', vt) order by c), '[]') from (
        select distinct coalesce(t.caller_name, d.caller) c, t.team_name tm, t.vertical vt from sus_day d left join team_map t on t.merge_key = lower(trim(d.caller))) z),
    'last_run', (select json_build_object('run_at', run_at, 'status', status, 'updated_at_ampm', detail->>'updated_at_ampm',
                  'suspicious', detail->'suspicious') from refresh_log order by run_at desc limit 1),
    'backfill', (select value from sus_state where key = 'backfill'),
    'rec_days', coalesce((select (value->>'days')::int from sus_state where key = 'rec_days'), 60),
    'rec_paused', _call_rec_paused())
  where (select sus_allowed());
$function$;

truncate public.call_rec;
