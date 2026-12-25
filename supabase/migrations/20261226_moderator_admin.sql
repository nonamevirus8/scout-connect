-- Scout Connect moderator + admin completion (2026-12-26).
-- Safe to re-run. Run in Supabase SQL Editor for project scout-connect.
-- Moderator flagging/room creation by admin is service_role ONLY (Worker
-- /api/admin/* behind x-admin-key). A flagged adult Rover moderator can
-- open/heartbeat/close ONLY their own room. Scout room status is
-- server-authoritative (heartbeat freshness), never presence-claimed.

create or replace function public.moderator_open_room(
  p_title text default null, p_unit_code text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_me public.members := public.require_member();
  v_room public.scout_rooms;
  v_count integer;
begin
  if v_me.pool <> 'rover' or not v_me.is_moderator then
    raise exception 'Only flagged adult moderators can open a Scout room.'
      using errcode = '42501';
  end if;
  if v_me.banned_at is not null then
    raise exception 'You have been banned.' using errcode = '42501';
  end if;
  if p_title is not null and char_length(trim(p_title)) not between 1 and 80 then
    raise exception 'Room title must be 1-80 characters.' using errcode = '22023';
  end if;
  if p_unit_code is not null and char_length(trim(p_unit_code)) not between 1 and 64 then
    raise exception 'Unit code must be 1-64 characters.' using errcode = '22023';
  end if;

  select * into v_room from public.scout_rooms
   where moderator_id = v_me.id and active
   for update;
  if found then
    update public.scout_rooms
       set title = coalesce(nullif(trim(coalesce(p_title,'')),''), title),
           unit_code = coalesce(nullif(trim(coalesce(p_unit_code,'')),''), unit_code),
           moderator_connected_at = now()
     where id = v_room.id returning * into v_room;
  else
    insert into public.scout_rooms (moderator_id, title, unit_code, active, moderator_connected_at)
    values (v_me.id,
            coalesce(nullif(trim(coalesce(p_title,'')),''), 'Icebreaker Room'),
            nullif(trim(coalesce(p_unit_code,'')),''),
            true, now())
    returning * into v_room;
  end if;

  insert into public.scout_room_members (room_id, member_id)
  values (v_room.id, v_me.id)
  on conflict (room_id, member_id) do update
    set left_at = null, joined_at = now();
  update public.members set last_seen_at = now() where id = v_me.id;
  select count(*) into v_count
    from public.scout_room_members srm
    join public.members m on m.id = srm.member_id
   where srm.room_id = v_room.id and srm.left_at is null and m.pool = 'scout';
  return jsonb_build_object(
    'room_id', v_room.id, 'title', v_room.title,
    'unit_code', v_room.unit_code, 'member_count', v_count,
    'moderator_present', true,
    'moderator_connected_at', v_room.moderator_connected_at,
    'moderator', jsonb_build_object('id', v_me.id,
      'pseudonym', v_me.pseudonym, 'country', v_me.country));
end $$;

create or replace function public.moderator_close_room(p_room_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_me public.members := public.require_member();
  v_room public.scout_rooms;
begin
  if v_me.pool <> 'rover' or not v_me.is_moderator then
    raise exception 'Only flagged adult moderators can close a Scout room.'
      using errcode = '42501';
  end if;
  update public.scout_rooms set active = false
   where id = p_room_id and moderator_id = v_me.id and active
   returning * into v_room;
  if not found then
    raise exception 'Active room not found for this moderator.'
      using errcode = '42501';
  end if;
  update public.scout_room_members set left_at = now()
   where room_id = p_room_id and left_at is null;
  return jsonb_build_object('ok', true, 'room_id', v_room.id, 'active', false);
end $$;

-- Server-authoritative room status for participants/moderator only.
-- Clients poll this; presence role claims are display-only and untrusted.
create or replace function public.scout_room_status(p_room_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_me public.members := public.require_member();
  v_room public.scout_rooms;
  v_count integer;
begin
  select * into v_room from public.scout_rooms where id = p_room_id;
  if not found then
    raise exception 'Room not found.' using errcode = 'P0002';
  end if;
  if v_me.id <> v_room.moderator_id and not exists (
       select 1 from public.scout_room_members
        where room_id = p_room_id and member_id = v_me.id and left_at is null) then
    raise exception 'You are not in this room.' using errcode = '42501';
  end if;
  select count(*) into v_count
    from public.scout_room_members srm
    join public.members m on m.id = srm.member_id
   where srm.room_id = v_room.id and srm.left_at is null and m.pool = 'scout';
  return jsonb_build_object(
    'room_id', v_room.id, 'title', v_room.title,
    'unit_code', v_room.unit_code, 'active', v_room.active,
    'member_count', v_count,
    'moderator_present', v_room.active
      and v_room.moderator_connected_at > now() - interval '90 seconds',
    'moderator_connected_at', v_room.moderator_connected_at,
    'moderator_id', v_room.moderator_id);
end $$;

-- Admin (service_role only): flag/unflag a Rover as moderator.
-- Unflagging closes any active room they moderate immediately.
create or replace function public.admin_set_moderator(
  p_member_id uuid, p_is_moderator boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_member public.members;
begin
  if not public.is_service_role() then
    raise exception 'Service role only.' using errcode = '42501';
  end if;
  select * into v_member from public.members where id = p_member_id for update;
  if not found then
    raise exception 'Member not found.' using errcode = 'P0002';
  end if;
  if coalesce(p_is_moderator, false) then
    if v_member.pool <> 'rover' then
      raise exception 'Only Rover (adult) members can be moderators.'
        using errcode = '42501';
    end if;
    if v_member.banned_at is not null then
      raise exception 'A banned member cannot be a moderator.'
        using errcode = '42501';
    end if;
  end if;
  update public.members set is_moderator = coalesce(p_is_moderator, false)
   where id = v_member.id returning * into v_member;
  if not v_member.is_moderator then
    update public.scout_room_members set left_at = now()
     where left_at is null and room_id in (
       select id from public.scout_rooms
        where moderator_id = v_member.id and active);
    update public.scout_rooms set active = false
     where moderator_id = v_member.id and active;
  end if;
  return jsonb_build_object(
    'ok', true, 'member_id', v_member.id,
    'pseudonym', v_member.pseudonym, 'pool', v_member.pool,
    'is_moderator', v_member.is_moderator);
end $$;

create or replace function public.admin_list_moderators()
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_service_role() then
    raise exception 'Service role only.' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'member_id', m.id, 'pseudonym', m.pseudonym,
             'country', m.country, 'unit_code', m.unit_code,
             'banned_at', m.banned_at, 'last_seen_at', m.last_seen_at,
             'active_room_id', r.id, 'active_room_title', r.title,
             'moderator_connected_at', r.moderator_connected_at,
             'moderator_present', r.id is not null
               and r.moderator_connected_at > now() - interval '90 seconds')
           order by m.pseudonym)
      from public.members m
      left join public.scout_rooms r
        on r.moderator_id = m.id and r.active
     where m.is_moderator), '[]'::jsonb);
end $$;

-- Admin (service_role only): pre-create a room for a flagged moderator.
-- The room accepts Scouts only after the moderator opens it in the app
-- (heartbeat fresh); creating it here never fakes moderator presence.
create or replace function public.admin_create_scout_room(
  p_moderator_id uuid, p_title text default null, p_unit_code text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_mod public.members;
  v_room public.scout_rooms;
begin
  if not public.is_service_role() then
    raise exception 'Service role only.' using errcode = '42501';
  end if;
  select * into v_mod from public.members where id = p_moderator_id;
  if not found or v_mod.pool <> 'rover' or not v_mod.is_moderator
     or v_mod.banned_at is not null then
    raise exception 'Moderator must be a flagged, unbanned adult Rover.'
      using errcode = '42501';
  end if;
  select * into v_room from public.scout_rooms
   where moderator_id = v_mod.id and active;
  if found then
    return jsonb_build_object('ok', true, 'room_id', v_room.id,
      'title', v_room.title, 'unit_code', v_room.unit_code,
      'moderator_id', v_mod.id, 'already_active', true);
  end if;
  insert into public.scout_rooms (moderator_id, title, unit_code, active)
  values (v_mod.id,
          coalesce(nullif(trim(coalesce(p_title,'')),''), 'Icebreaker Room'),
          nullif(trim(coalesce(p_unit_code,'')),''),
          true)
  returning * into v_room;
  return jsonb_build_object('ok', true, 'room_id', v_room.id,
    'title', v_room.title, 'unit_code', v_room.unit_code,
    'moderator_id', v_mod.id, 'already_active', false);
end $$;

create or replace function public.admin_close_scout_room(p_room_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_room public.scout_rooms;
begin
  if not public.is_service_role() then
    raise exception 'Service role only.' using errcode = '42501';
  end if;
  update public.scout_rooms set active = false
   where id = p_room_id and active returning * into v_room;
  if not found then
    raise exception 'Active room not found.' using errcode = 'P0002';
  end if;
  update public.scout_room_members set left_at = now()
   where room_id = p_room_id and left_at is null;
  return jsonb_build_object('ok', true, 'room_id', v_room.id, 'active', false);
end $$;

revoke all on function public.moderator_open_room(text, text) from public;
revoke all on function public.moderator_close_room(uuid) from public;
revoke all on function public.scout_room_status(uuid) from public;
revoke all on function public.admin_set_moderator(uuid, boolean)
  from public, anon, authenticated;
revoke all on function public.admin_list_moderators()
  from public, anon, authenticated;
revoke all on function public.admin_create_scout_room(uuid, text, text)
  from public, anon, authenticated;
revoke all on function public.admin_close_scout_room(uuid)
  from public, anon, authenticated;
grant execute on function public.moderator_open_room(text, text)
  to anon, authenticated;
grant execute on function public.moderator_close_room(uuid)
  to anon, authenticated;
grant execute on function public.scout_room_status(uuid)
  to anon, authenticated;
grant execute on function public.admin_set_moderator(uuid, boolean)
  to service_role;
grant execute on function public.admin_list_moderators() to service_role;
grant execute on function public.admin_create_scout_room(uuid, text, text)
  to service_role;
grant execute on function public.admin_close_scout_room(uuid) to service_role;
