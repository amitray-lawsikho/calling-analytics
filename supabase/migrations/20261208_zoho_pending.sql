-- Zoho adds refused with "too many people are working on this spreadsheet" can still land later, so they are parked here
-- and checked after 5 minutes instead of being sent again at once (zoho-sheets settlePending; Amit, 8 Dec 2026).
create table if not exists zoho.pending (id bigserial primary key, at timestamptz not null default now(), resource text not null,
  worksheet text not null, probe_col text, probe text, before int not null default 0, data jsonb not null, tries int not null default 0,
  error text);
alter table zoho.pending enable row level security;
revoke all on zoho.pending from anon, authenticated;
grant all on zoho.pending to service_role;
grant all on sequence zoho.pending_id_seq to service_role;
