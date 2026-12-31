-- Scout Connect 2.0 — Private Realtime Authorization (CORRECTED)
-- Actual schema: matches(member_a,member_b), scout_room_members(room_id,member_id,left_at),
-- circle_group_members(group_id,member_id,status), members(banned_at,hold_at)
alter table public.members add column if not exists auth_user_id uuid unique;
alter table public.members add column if not exists hold_at timestamptz;

create or replace function public.realtime_topic_allowed(topic text)
returns boolean
language sql stable security definer set search_path = public
as $$
  select exists (
    select 1 from public.members m
    where m.auth_user_id = auth.uid()
      and m.banned_at is null
      and m.hold_at is null
      and (
        (topic like 'match:%' and exists (
          select 1 from public.matches mt
          where mt.id::text = split_part(topic, ':', 2)
            and (mt.member_a = m.id or mt.member_b = m.id)))
        or
        (topic like 'room:%' and exists (
          select 1 from public.scout_room_members rm
          where rm.room_id::text = split_part(topic, ':', 2)
            and rm.member_id = m.id
            and rm.left_at is null))
        or
        (topic like 'circle:%' and exists (
          select 1 from public.circle_group_members cg
          where cg.group_id::text = split_part(topic, ':', 2)
            and cg.member_id = m.id
            and cg.status = 'active'))
      )
  );
$$;

alter table realtime.messages enable row level security;

drop policy if exists "scout realtime receive" on realtime.messages;
create policy "scout realtime receive"
  on realtime.messages for select to authenticated
  using (public.realtime_topic_allowed(realtime.topic()));

drop policy if exists "scout realtime send" on realtime.messages;
create policy "scout realtime send"
  on realtime.messages for insert to authenticated
  with check (public.realtime_topic_allowed(realtime.topic()));
