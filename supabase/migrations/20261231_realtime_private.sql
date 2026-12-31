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
