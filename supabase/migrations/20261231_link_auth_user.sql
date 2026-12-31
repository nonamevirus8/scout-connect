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
