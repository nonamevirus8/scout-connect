-- PREPARED, NOT APPLIED (2027-01-01): optional DB-table home for the
-- Admin Control Center. Live system uses Cloudflare KV ($0) for staff,
-- audit, chat controls and events; run this in Supabase SQL Editor only
-- if/when moving those records into Postgres. No data is migrated by
-- this file and the Worker does not read these tables yet.
create table if not exists public.admin_staff_accounts (
  id text primary key,
  email text not null unique,
  role text not null check (role in ('super_admin','admin','moderator')),
  status text not null check (status in ('invited','active','suspended')),
  password_hash text,
  password_algo text,
  invite_hash text,
  invite_expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists public.admin_audit_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor text not null,
  role text not null,
  action text not null,
  target text not null,
  result text not null default 'ok',
  device text,
  ip_hash text
);
create table if not exists public.admin_chat_controls (
  id boolean primary key default true check (id),
  live_chat boolean not null default true,
  new_conversation boolean not null default true,
  ai_bot boolean not null default true,
  maintenance boolean not null default false,
  message text not null default 'Chat is briefly paused for maintenance. Please try again soon.',
  updated_at timestamptz not null default now()
);
create table if not exists public.admin_events (
  id text primary key,
  name text not null,
  tag text not null,
  status text not null check (status in ('draft','active','ended')),
  starts_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.admin_staff_accounts enable row level security;
alter table public.admin_audit_log enable row level security;
alter table public.admin_chat_controls enable row level security;
alter table public.admin_events enable row level security;
revoke all on public.admin_staff_accounts, public.admin_audit_log,
  public.admin_chat_controls, public.admin_events from anon, authenticated;
