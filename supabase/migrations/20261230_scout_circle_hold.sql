-- Scout Connect 2.0 Phase 1 update 2026-12-30 (STAGING FIRST).
-- User model: ONE roster leader supervises a group adda of 5-10 stranger
-- Scouts. Bad comment / rules break reported -> reported member ON HOLD
-- (cannot chat / cannot rejoin) until moderator/admin review ends it
-- (admin resolve/strike, or admin_release_hold). Do NOT run on
-- production until staging-verified and separately approved.
-- Note: chat messages are broadcast, not stored; this migration enforces
-- hold at join/report/admin layers. Private realtime channel auth
-- (Phase 2) is still required to server-enforce message sending itself;
-- the client drops held senders' messages and disables their composer.

alter table public.members add column if not exists hold_at timestamptz;
alter table public.members add column if not exists hold_report_id uuid
  references public.reports (id) on delete set null;
create index if not exists members_on_hold_idx
  on public.members (hold_at) where hold_at is not null;

-- Report in a Scout room -> hold the reported member immediately.
create or replace function public.hold_on_scout_report()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.pool = 'scout' and new.room_id is not null then
    update public.members
       set hold_at = coalesce(hold_at, now()), hold_report_id = new.id
     where id = new.reported_id;
  end if;
  return new;
end $$;
drop trigger if exists reports_hold_on_insert on public.reports;
create trigger reports_hold_on_insert after insert on public.reports
  for each row execute function public.hold_on_scout_report();

-- Review finished (resolve or strike+resolve) -> hold ends, unless a
-- newer open report still holds them.
create or replace function public.release_hold_on_report_resolve()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if old.resolved_at is null and new.resolved_at is not null then
    update public.members m
       set hold_at = null, hold_report_id = null
     where m.id = new.reported_id and m.hold_report_id = new.id
       and not exists (select 1 from public.reports r
                        where r.reported_id = new.reported_id
                          and r.pool = 'scout' and r.resolved_at is null
                          and r.id <> new.id);
  end if;
  return new;
end $$;
drop trigger if exists reports_release_hold_on_resolve on public.reports;
create trigger reports_release_hold_on_resolve
  after update of resolved_at on public.reports
  for each row execute function public.release_hold_on_report_resolve();

-- Admin releases hold after review but keeps the report open.
create or replace function public.admin_release_hold(p_report_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_report public.reports;
begin
  if not public.is_service_role() then
    raise exception 'Service role only.' using errcode = '42501';
  end if;
  select * into v_report from public.reports where id = p_report_id;
  if not found then
    raise exception 'Report not found.' using errcode = 'P0002';
  end if;
  update public.members set hold_at = null, hold_report_id = null
   where id = v_report.reported_id;
  return jsonb_build_object('ok', true, 'report_id', v_report.id,
    'reported_id', v_report.reported_id, 'on_hold', false);
end $$;
revoke all on function public.admin_release_hold(uuid) from public, anon, authenticated;
grant execute on function public.admin_release_hold(uuid) to service_role;

-- Capacity 8 -> 10 stranger Scouts (one roster leader not counted),
-- held members cannot join; roster leader may report (pool='scout').
create or replace function public.guard_scout_room_member()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_member public.members; v_room public.scout_rooms; v_count integer;
begin
  if new.left_at is not null then return new; end if; -- leaving / history row
  if tg_op = 'UPDATE' and old.left_at is null
     and old.room_id = new.room_id and old.member_id = new.member_id then
    return new; -- already in; not a new join
  end if;
  -- Lock the room row so concurrent joins cannot overfill past capacity.
  select * into v_room from public.scout_rooms where id = new.room_id for update;
  if not found then raise exception 'Room not found.' using errcode = '42501'; end if;
  select * into v_member from public.members where id = new.member_id;
  if not found then raise exception 'Unknown member.' using errcode = '42501'; end if;
  if v_member.banned_at is not null then
    raise exception 'You have been banned.' using errcode = '42501';
  end if;
  if v_member.hold_at is not null then
    raise exception 'You are on hold after a report. You cannot chat until moderator/admin review.'
      using errcode = '42501';
  end if;
  if v_member.pool = 'rover' then
    if not (v_member.is_moderator and v_room.moderator_id = v_member.id) then
      raise exception 'Rovers cannot join scout rooms except as that room''s moderator.'
        using errcode = '42501';
    end if;
    return new; -- the moderator themselves
  end if;
  -- Scout joining:
  if not v_room.active then
    raise exception 'This room is closed.' using errcode = 'P0001';
  end if;
  if v_room.moderator_connected_at is null
     or v_room.moderator_connected_at <= now() - interval '90 seconds' then
    raise exception 'No moderator is connected to this room right now.'
      using errcode = 'P0001';
  end if;
  select count(*) into v_count
    from public.scout_room_members srm
    join public.members m on m.id = srm.member_id
   where srm.room_id = new.room_id and srm.left_at is null and m.pool = 'scout'
     and srm.member_id <> new.member_id;
  if v_count >= 10 then
    raise exception 'This group is full (10 scouts).' using errcode = 'P0001';
  end if;
  return new;
end $$;

create or replace function public.guard_report()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_reporter public.members; v_match public.matches; v_room public.scout_rooms;
begin
  select * into v_reporter from public.members where id = new.reporter_id for update;
  if not found then raise exception 'Unknown reporter.' using errcode = '42501'; end if;
  -- Scout room reports are pool='scout'; the reporter may be a Scout in
  -- the room or the one roster leader (adult rover moderator).
  if new.room_id is not null then
    if new.pool <> 'scout' then
      raise exception 'Scout room reports use the scout pool.' using errcode = '42501';
    end if;
  elsif new.pool <> v_reporter.pool then
    raise exception 'You can only report within your own pool.' using errcode = '42501';
  end if;
  if new.match_id is not null then
    if new.pool <> 'rover' then
      raise exception 'Scouts report from inside their moderated room.'
        using errcode = '42501';
    end if;
    select * into v_match from public.matches where id = new.match_id;
    if not found
       or new.reporter_id not in (v_match.member_a, v_match.member_b)
       or new.reported_id not in (v_match.member_a, v_match.member_b) then
      raise exception 'You can only report your own match.' using errcode = '42501';
    end if;
  else
    select * into v_room from public.scout_rooms where id = new.room_id;
    if not found then raise exception 'Room not found.' using errcode = '42501'; end if;
    if new.reporter_id <> v_room.moderator_id and not exists (
         select 1 from public.scout_room_members
          where room_id = new.room_id and member_id = new.reporter_id
            and left_at is null) then
      raise exception 'You can only report from a room you are in.'
        using errcode = '42501';
    end if;
    if new.reported_id <> v_room.moderator_id and not exists (
         select 1 from public.scout_room_members
          where room_id = new.room_id and member_id = new.reported_id
            and left_at is null) then
      raise exception 'The reported member is not in this room.'
        using errcode = '42501';
    end if;
  end if;
  if (select count(*) from public.reports
       where reporter_id = new.reporter_id
         and created_at >= date_trunc('day', now() at time zone 'UTC')
                             at time zone 'UTC') >= 10 then
    raise exception 'Report limit reached: at most 10 reports per day. Please try again tomorrow.'
      using errcode = 'P0001';
  end if;
  return new;
end $$;

create or replace function public.join_scout_room()
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_me public.members := public.require_member();
  v_room public.scout_rooms;
  v_moderator public.members;
  v_count integer;
  v_today date := (now() at time zone 'UTC')::date;
begin
  if v_me.pool <> 'scout' then
    raise exception 'Scout rooms are for the Scout pool. Rovers enter only as the room moderator.'
      using errcode = '42501';
  end if;
  if v_me.banned_at is not null then
    raise exception 'You have been banned.' using errcode = '42501';
  end if;
  if v_me.hold_at is not null then
    raise exception 'You are on hold after a report. You cannot chat until moderator/admin review.'
      using errcode = '42501';
  end if;
  update public.members set last_seen_at = now() where id = v_me.id;

  select r.* into v_room
    from public.scout_room_members srm
    join public.scout_rooms r on r.id = srm.room_id
   where srm.member_id = v_me.id and srm.left_at is null
   limit 1;
  if not found then
    select r.* into v_room
      from public.scout_rooms r
      join public.members mod on mod.id = r.moderator_id
     where r.active
       and mod.pool = 'rover' and mod.is_moderator and mod.banned_at is null
       and r.moderator_connected_at > now() - interval '90 seconds'
       and (select count(*) from public.scout_room_members srm
             join public.members m on m.id = srm.member_id
            where srm.room_id = r.id and srm.left_at is null
              and m.pool = 'scout') < 10
     order by (r.unit_code is not distinct from v_me.unit_code) desc,
              (select count(*) from public.scout_room_members srm
                join public.members m on m.id = srm.member_id
               where srm.room_id = r.id and srm.left_at is null
                 and m.pool = 'scout') asc,
              r.created_at asc
     for update of r skip locked
     limit 1;
    if not found then return null; end if;
    insert into public.scout_room_members (room_id, member_id)
    values (v_room.id, v_me.id)
    on conflict (room_id, member_id) do update
      set left_at = null, joined_at = now();
    -- Daily scout streak, once per day.
    insert into public.streak_counters (member_id, pool)
    values (v_me.id, 'scout') on conflict (member_id) do nothing;
    update public.streak_counters sc set
      current_streak = case
        when sc.last_active_date = v_today then greatest(sc.current_streak, 1)
        when sc.last_active_date = v_today - 1 then sc.current_streak + 1
        else 1 end,
      total_credited_days = sc.total_credited_days
        + case when sc.last_active_date = v_today then 0 else 1 end,
      last_active_date = v_today, updated_at = now()
    where sc.member_id = v_me.id;
    update public.streak_counters
       set longest_streak = greatest(longest_streak, current_streak)
     where member_id = v_me.id;
  end if;

  select * into v_moderator from public.members where id = v_room.moderator_id;
  select count(*) into v_count
    from public.scout_room_members srm
    join public.members m on m.id = srm.member_id
   where srm.room_id = v_room.id and srm.left_at is null and m.pool = 'scout';
  return jsonb_build_object(
    'room_id', v_room.id, 'title', v_room.title,
    'unit_code', v_room.unit_code, 'member_count', v_count,
    'group_min', 5, 'group_max', 10, 'on_hold', false,
    'moderator_present',
      v_room.moderator_connected_at > now() - interval '90 seconds',
    'moderator_connected_at', v_room.moderator_connected_at,
    'moderator', jsonb_build_object('id', v_moderator.id,
      'pseudonym', v_moderator.pseudonym, 'country', v_moderator.country));
end $$;

create or replace function public.admin_list_reports(p_pool text default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_service_role() then
    raise exception 'Service role only.' using errcode = '42501';
  end if;
  if p_pool is not null and p_pool not in ('scout', 'rover') then
    raise exception 'Unknown pool.' using errcode = '22023';
  end if;
  return coalesce((
    select jsonb_agg(row order by row_created_at)
      from (
        select r.created_at as row_created_at, jsonb_build_object(
          'report_id', r.id, 'pool', r.pool,
          'match_id', r.match_id, 'room_id', r.room_id,
          'category', r.category, 'note', r.note,
          'created_at', r.created_at, 'resolved_at', r.resolved_at,
          'reporter_id', r.reporter_id,
          'reporter_pseudonym', rep.pseudonym, 'reporter_country', rep.country,
          'reported_id', r.reported_id,
          'reported_pseudonym', m.pseudonym, 'reported_country', m.country,
          'reported_pool', m.pool, 'reported_unit_code', m.unit_code,
          'reported_strikes', m.strikes, 'reported_banned_at', m.banned_at,
          'reported_on_hold', m.hold_at is not null, 'reported_hold_at', m.hold_at,
          'strike_applied', r.strike_applied_at is not null) as row
          from public.reports r
          join public.members rep on rep.id = r.reporter_id
          join public.members m on m.id = r.reported_id
         where r.resolved_at is null
           and (p_pool is null or r.pool = p_pool)
         order by r.created_at
         limit 200) s), '[]'::jsonb);
end $$;
