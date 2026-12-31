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
