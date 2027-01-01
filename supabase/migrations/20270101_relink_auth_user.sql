-- Scout Connect — repair stale realtime Auth link (2027-01-01)
-- Problem: members.auth_user_id bound to an anonymous Auth user whose
-- session is gone (expired/cleaned). link_auth_user() then returns
-- conflict_member forever, every private Realtime channel is
-- CHANNEL_ERROR, and broadcast send() reports ok via REST fallback
-- while the message is never delivered — silent message loss.
--
-- Fix: relink_auth_user() rebinds auth_user_id to the caller's current
-- Auth user, requiring BOTH proofs the member already uses for every
-- other RPC: the x-device-token header (current_device_token()) and a
-- live Auth JWT (auth.uid()). Holding the device token already grants
-- full member actions (find_match, end_match, friend requests), so
-- rebinding the realtime identity with the same proof does not widen
-- access; banned/held members are still denied channels by
-- realtime_topic_allowed(). An Auth user bound to a DIFFERENT member
-- is first unbound from that member only if that member's device
-- token is the caller's — otherwise conflict_auth is returned.
-- Additive only; safe to re-run.

create or replace function public.relink_auth_user()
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

  perform pg_advisory_xact_lock(hashtextextended('link_auth_user:device:' || v_token::text, 0));
  perform pg_advisory_xact_lock(hashtextextended('link_auth_user:auth:' || v_uid::text, 0));

  select * into v_member from public.members where device_token = v_token;
  if not found then
    return jsonb_build_object('status', 'no_member');
  end if;

  if v_member.auth_user_id = v_uid then
    return jsonb_build_object('status', 'already_linked', 'member_id', v_member.id);
  end if;

  select id into v_other_id from public.members where auth_user_id = v_uid;
  if found and v_other_id <> v_member.id then
    return jsonb_build_object('status', 'conflict_auth', 'member_id', v_member.id);
  end if;

  update public.members set auth_user_id = v_uid where id = v_member.id;
  return jsonb_build_object('status', 'linked', 'member_id', v_member.id);
end $$;

revoke all on function public.relink_auth_user() from public, anon;
grant execute on function public.relink_auth_user() to authenticated;

-- Rollback: drop function public.relink_auth_user();
