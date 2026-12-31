-- Scout Connect staging additive migrations bundle (generated 2026-12-31)
-- Run ONLY on staging project SQL editor. No drops/deletes.

-- ===== supabase/migrations/20261230_ai_moderation_rules_source.sql =====
-- Scout Connect free AI moderation (2026-12-30) — ADDITIVE, staging first.
-- moderation_events.source gains 'rules' (rule-filter layer) alongside
-- 'ai' (Workers AI llama-guard), 'report', 'admin'. No data is touched;
-- run after 20261230_circle_ai_admin.sql. DO NOT run on production
-- without explicit approval + backup.
alter table public.moderation_events
  drop constraint if exists moderation_events_source_check;
alter table public.moderation_events
  add constraint moderation_events_source_check
  check (source in ('ai','rules','report','admin'));
create index if not exists moderation_events_member_time
  on public.moderation_events(member_id, created_at desc);

-- ===== supabase/migrations/20261230_circle_ai_admin.sql =====
-- Scout Connect 2.0 master prompt — ADDITIVE ONLY. DO NOT run on production.
-- Staging first, after backup. No destructive statements, no existing
-- table/RPC/policy is dropped or replaced. Existing supervised-room
-- objects are preserved during transition.
-- Circle: exactly 5/group, separate queue, atomic server-side allocation,
-- replacement consent configurable, temporary hold scoped to Circle,
-- AI moderation events (no fake AI: rows only from a real integration),
-- admin roles + audit log (backend-enforced via service-role Worker).

create table if not exists public.circle_queue (
  member_id uuid primary key references public.members(id),
  status text not null default 'waiting' check (status in ('waiting','matched','left')),
  joined_at timestamptz not null default now()
);
create table if not exists public.circle_groups (
  id uuid primary key default gen_random_uuid(),
  status text not null default 'forming' check (status in ('forming','active','paused','closed')),
  target_size int not null default 5 check (target_size = 5),
  replacement_consent text check (replacement_consent in ('majority','unanimous')),
  created_at timestamptz not null default now(), closed_at timestamptz
);
create table if not exists public.circle_group_members (
  group_id uuid not null references public.circle_groups(id),
  member_id uuid not null references public.members(id),
  status text not null default 'active' check (status in ('active','left','held')),
  joined_at timestamptz not null default now(), left_at timestamptz,
  primary key (group_id, member_id)
);
-- One active Circle membership per member; no duplicate queue entry is
-- enforced by circle_queue PK.
create unique index if not exists circle_one_active_membership
  on public.circle_group_members(member_id) where status in ('active','held');
create table if not exists public.circle_replacement_votes (
  group_id uuid not null references public.circle_groups(id),
  member_id uuid not null references public.members(id),
  departed_member_id uuid references public.members(id),
  vote text not null check (vote in ('yes','no')),
  created_at timestamptz not null default now(),
  primary key (group_id, member_id, departed_member_id)
);
create table if not exists public.moderation_events (
  id uuid primary key default gen_random_uuid(),
  source text not null check (source in ('ai','report','admin')),
  category text, group_id uuid references public.circle_groups(id),
  member_id uuid references public.members(id),
  action text not null, reason text, review_status text not null default 'pending'
    check (review_status in ('pending','confirmed','false_positive','released')),
  created_at timestamptz not null default now()
);
create table if not exists public.admin_roles (
  member_id uuid primary key references public.members(id),
  role text not null check (role in ('owner','admin','read_only_support')),
  created_at timestamptz not null default now()
);
create table if not exists public.admin_audit_logs (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid, action text not null, target text, reason text,
  created_at timestamptz not null default now()
);
alter table public.circle_queue enable row level security;
alter table public.circle_groups enable row level security;
alter table public.circle_group_members enable row level security;
alter table public.circle_replacement_votes enable row level security;
alter table public.moderation_events enable row level security;
alter table public.admin_roles enable row level security;
alter table public.admin_audit_logs enable row level security;
-- Deny-by-default: no anon/authenticated policies are created here.
-- Access goes through security-definer RPCs / service-role Worker only,
-- added in a reviewed follow-up after staging tests. Audit logs get no
-- update/delete policy (not editable through Admin UI).

-- Atomic allocation sketch (service-role only): claims exactly 5 waiting
-- members with FOR UPDATE SKIP LOCKED; fewer than 5 = keep waiting.
create or replace function public.circle_allocate_group()
returns uuid language plpgsql security definer set search_path = public as $$
declare v_group uuid; v_ids uuid[];
begin
  select array_agg(member_id) into v_ids from (
    select member_id from public.circle_queue
    where status = 'waiting' order by joined_at limit 5
    for update skip locked) q;
  if v_ids is null or array_length(v_ids, 1) < 5 then return null; end if;
  insert into public.circle_groups(status) values ('active') returning id into v_group;
  insert into public.circle_group_members(group_id, member_id)
    select v_group, unnest(v_ids);
  update public.circle_queue set status = 'matched' where member_id = any(v_ids);
  return v_group;
end $$;
revoke all on function public.circle_allocate_group() from public, anon, authenticated;

-- REALTIME (critical, BLOCKED): private channels require Supabase Auth
-- identities + realtime.messages RLS policies keyed to match/group
-- membership. Current device-token members are not Auth users, so do NOT
-- enable production group chat until private-channel authorization tests
-- pass on staging. No public-channel policy is created by this migration.

-- ===== supabase/migrations/20261231_circle_on.sql =====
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

-- ===== supabase/migrations/20261231_link_auth_user.sql =====
-- Scout Connect 2.0 — Link Supabase Auth user to device-token member
-- (ADDITIVE, STAGING FIRST). DO NOT run on production until: anonymous
-- sign-ins are enabled in Supabase Auth settings, migration
-- 20261231_realtime_private.sql is reconciled/run on staging, two-session
-- private-realtime authorization tests pass, and the owner approves.
--
-- Why: private Realtime channels (realtime.messages RLS) authorise by
-- auth.uid(). Members today are identified only by the x-device-token
-- header, which is not a Supabase Auth user. The frontend (gated behind
-- VITE_REALTIME_PRIVATE) signs in anonymously, then calls this RPC to bind
-- that Auth user to the member row the device token already owns.
--
-- Safety properties:
--   * Caller must hold BOTH proofs: a valid Auth JWT (auth.uid()) and the
--     device token of an existing member (current_device_token()).
--   * Idempotent: re-linking the same pair returns 'already_linked'.
--   * Conflict-safe, never overwrites: a member already linked to a
--     different Auth user returns 'conflict_member'; an Auth user already
--     linked to a different member returns 'conflict_auth'. Resolution is
--     a manual admin/support action, never automatic (a stolen device
--     token must not silently rebind realtime access).
--   * No member for the device token returns 'no_member' (entry must run
--     first); nothing is created here.
--   * Banned/held members may link, but realtime_topic_allowed() still
--     denies them channels; linking grants nothing by itself.

-- Order-independent with 20261231_realtime_private.sql (same guard there).
alter table public.members
  add column if not exists auth_user_id uuid unique;

create or replace function public.link_auth_user()
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_token uuid := public.current_device_token();
  v_member public.members;
  v_other_id uuid;
begin
  if v_uid is null then
    raise exception 'Supabase Auth session required.' using errcode = '42501';
  end if;
  if v_token is null then
    raise exception 'Missing device token.' using errcode = '42501';
  end if;

  -- Serialise concurrent link attempts for this device and this Auth user.
  perform pg_advisory_xact_lock(hashtextextended('link_auth_user:device:' || v_token::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('link_auth_user:auth:' || v_uid::text, 0));

  select * into v_member from public.members where device_token = v_token;
  if not found then
    return jsonb_build_object('status', 'no_member');
  end if;

  if v_member.auth_user_id = v_uid then
    return jsonb_build_object('status', 'already_linked', 'member_id', v_member.id);
  end if;
  if v_member.auth_user_id is not null then
    return jsonb_build_object('status', 'conflict_member', 'member_id', v_member.id);
  end if;

  select id into v_other_id from public.members where auth_user_id = v_uid;
  if found then
    return jsonb_build_object('status', 'conflict_auth', 'member_id', v_member.id);
  end if;

  begin
    update public.members set auth_user_id = v_uid
     where id = v_member.id and auth_user_id is null;
  exception when unique_violation then
    -- Unique index is the backstop if a race slipped past the locks.
    return jsonb_build_object('status', 'conflict_auth', 'member_id', v_member.id);
  end;

  return jsonb_build_object('status', 'linked', 'member_id', v_member.id);
end $$;

-- Anonymous sign-in users carry the 'authenticated' role; the plain anon
-- role has no auth.uid() and must not call this.
revoke all on function public.link_auth_user() from public, anon;
grant execute on function public.link_auth_user() to authenticated;

-- Rollback: drop function public.link_auth_user();
-- (auth_user_id column/values may stay; they are inert without the
-- realtime.messages policies. Set VITE_REALTIME_PRIVATE=false first.)

-- ===== supabase/migrations/20261231_realtime_private.sql =====
-- Scout Connect 2.0 — Private Realtime Authorization (ADDITIVE, STAGING FIRST)
-- DO NOT run on production until: members have Supabase Auth JWTs linked
-- to members.auth_user_id, staging two-session tests pass, owner approves.
-- Device-token alone is NOT a Supabase Auth user; that is the blocker.
--
-- Design: channels are `match:<match_id>` and `room:<room_id>`.
-- realtime.messages RLS: authenticated member may receive/send only on
-- channels for matches/rooms they belong to, and not while banned/held.

alter table public.members
  add column if not exists auth_user_id uuid unique;

-- Helper: is the JWT user a participant of the channel topic?
create or replace function public.realtime_topic_allowed(topic text)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.members m
    where m.auth_user_id = auth.uid()
      and m.banned_at is null
      and (
        (topic like 'match:%' and exists (
          select 1 from public.matches mt
          where mt.id::text = split_part(topic, ':', 2)
            and (mt.member_a = m.id or mt.member_b = m.id)))
        or
        (topic like 'room:%' and exists (
          select 1 from public.room_members rm
          where rm.room_id::text = split_part(topic, ':', 2)
            and rm.member_id = m.id
            and rm.hold_at is null))
      )
  );
$$;
-- NOTE: table/column names (matches.member_a/member_b, room_members.hold_at)
-- must be reconciled with the live schema on staging before running;
-- adjust names there, never guess against production.

alter table realtime.messages enable row level security;

drop policy if exists "scout realtime receive" on realtime.messages;
create policy "scout realtime receive"
  on realtime.messages for select to authenticated
  using (public.realtime_topic_allowed(realtime.topic()));

drop policy if exists "scout realtime send" on realtime.messages;
create policy "scout realtime send"
  on realtime.messages for insert to authenticated
  with check (public.realtime_topic_allowed(realtime.topic()));

-- Rollback: drop both policies + function; set VITE_REALTIME_PRIVATE=false.
