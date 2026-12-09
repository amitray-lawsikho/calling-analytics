-- Followup / Discovery / Roadmap Created LSQ live sheets -> Zoho (Amit, 9 Dec 2026). LeadSquared gets a second webhook per team
-- (the Apps Script webhook stays as it is) to zoho-sheets /lsq/<team>/<key>; events wait here until the minute job writes them.
create table if not exists zoho.inbox (id bigserial primary key, at timestamptz not null default now(), team text not null, body text not null);
create index if not exists inbox_team_id on zoho.inbox (team, id);
alter table zoho.inbox enable row level security;
revoke all on zoho.inbox from anon, authenticated;
grant all on zoho.inbox to service_role;
grant all on sequence zoho.inbox_id_seq to service_role;

-- the key LeadSquared puts in the webhook path (random, kept only here)
insert into zoho.auth (k, v) values ('lsq_key', encode(extensions.gen_random_bytes(12), 'hex')) on conflict (k) do nothing;

-- the 4 Zoho copies in Amit *_^ (WorkDrive ids), tab Combined Data
insert into zoho.state (k, v) values ('lsq_sheets', '{
  "uzair":         {"resource": "y2fj89031662a66b84f39862ee9c0f7c3e5f1", "main": "Combined Data"},
  "changemakers":  {"resource": "y2fj8c0d585761534498fa4f76fb036bffeb7", "main": "Combined Data"},
  "id":            {"resource": "y2fj8d1361ca59a7e4fe3b5677ae69d1e3f03", "main": "Combined Data"},
  "usacc-cd":      {"resource": "y2fj81fa41cf431454bcf8008b81121c82f9c", "main": "Combined Data"}
}'::jsonb) on conflict (k) do update set v = excluded.v, updated_at = now();

-- every minute, only when something waits (or a refused write needs its 5-minute check)
select cron.schedule('zoho-lsq-drain', '* * * * *', $$
  select net.http_post(url := 'https://ybkldfcilvibryoxcuvq.supabase.co/functions/v1/zoho-sheets?action=drain',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-zs-token', (select v from zoho.auth where k = 'zs_token')),
    body := '{}'::jsonb, timeout_milliseconds := 150000)
  where exists (select 1 from zoho.inbox)
     or exists (select 1 from zoho.pending where tries < 99 and resource in
                (select value->>'resource' from zoho.state, jsonb_each(v) where k = 'lsq_sheets'));
$$);

-- nightly 02:40 IST: rows older than the Apps Scripts keep (Stage V2 60 days; Irrelevant and the 4 live sheets 90 days)
select cron.schedule('zoho-sheets-retention', '10 21 * * *', $$
  select net.http_post(url := 'https://ybkldfcilvibryoxcuvq.supabase.co/functions/v1/zoho-sheets?action=retention',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-zs-token', (select v from zoho.auth where k = 'zs_token')),
    body := '{}'::jsonb, timeout_milliseconds := 150000);
$$);

-- by-hand helper for checks on the Zoho copies (raw Zoho Sheet call through zoho-sheets ?action=zoho); service role only
create or replace function zoho._call(params jsonb, res text default 'y2fj89031662a66b84f39862ee9c0f7c3e5f1') returns bigint language sql security definer set search_path = '' as $$
  select net.http_post(url := 'https://ybkldfcilvibryoxcuvq.supabase.co/functions/v1/zoho-sheets?action=zoho',
    headers := jsonb_build_object('Content-Type','application/json','x-zs-token',(select v from zoho.auth where k='zs_token')),
    body := jsonb_build_object('resource', res, 'params', params), timeout_milliseconds := 120000) $$;
revoke all on function zoho._call(jsonb, text) from public, anon, authenticated;
