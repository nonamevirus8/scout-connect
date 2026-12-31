-- Scout Circle ON (owner decision 2026-12-31): exactly 5, AI controller,
-- no roster leader. ADDITIVE ONLY. Backup before running; staging first.
-- NOTE 2026-12-31: live staging Circle runs on the separate staging
-- Circle Worker (Durable Object queue) because no Supabase admin/SQL
-- access is available to the agent; this file is the Supabase-parity
-- migration to run when dashboard access exists. Nothing destructive.
create table if not exists public.circle_members_note (
  member_id uuid primary key references public.members(id),
  meet_preference text not null default 'worldwide'
    check (meet_preference in ('worldwide','bangladesh')),
  interests text[] not null default '{}',
  guardian_confirmed_at timestamptz,
  last_join_at timestamptz
);
alter table public.circle_members_note enable row level security;
-- Deny-by-default: no anon/authenticated policies; service-role only.
