-- Zoho Sheets mirror of the LSQ live sheets (Amit, 8 Dec 2026): the Cloudflare webhook workers also send their batches to the
-- edge function zoho-sheets, which writes the same rows as the Google Apps Scripts into the Zoho copies. Google is untouched.
-- zoho.auth holds the Zoho refresh token and the two request keys (zs_token for the workers, zs_setup_token for GitHub).
create schema if not exists zoho;
create table if not exists zoho.auth (k text primary key, v text not null, updated_at timestamptz not null default now());
create table if not exists zoho.seen (key text primary key, at timestamptz not null default now());
create table if not exists zoho.state (k text primary key, v jsonb not null, updated_at timestamptz not null default now());
create table if not exists zoho.log (id bigserial primary key, at timestamptz not null default now(), sheet text, received int,
  written int, parse_failed int, error text);
alter table zoho.auth enable row level security;
alter table zoho.seen enable row level security;
alter table zoho.state enable row level security;
alter table zoho.log enable row level security;
revoke all on all tables in schema zoho from anon, authenticated;
grant usage on schema zoho to service_role;
grant all on all tables in schema zoho to service_role;
grant all on all sequences in schema zoho to service_role;
