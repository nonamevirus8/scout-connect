-- Scout Connect — admin member restriction (ban/hold) RPC.
-- Service-role only; reached via Worker POST /api/admin/member-restriction
-- (x-admin-key). Direct table PATCH is denied for service_role by design
-- (RPC-only pattern), so this security-definer function is the admin path
-- to set/clear banned_at + hold_at (also used by the banned/held private
-- realtime denial test).
alter table public.members add column if not exists hold_at timestamptz;

create or replace function public.admin_set_member_restriction(
  p_member_id uuid, p_banned boolean, p_held boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_member public.members;
begin
  if not public.is_service_role() then
    raise exception 'Service role only.' using errcode = '42501';
  end if;
  update public.members set
    banned_at = case when p_banned then coalesce(banned_at, now()) else null end,
    hold_at = case when p_held then coalesce(hold_at, now()) else null end
   where id = p_member_id
   returning * into v_member;
  if not found then
    raise exception 'Member not found.' using errcode = 'P0002';
  end if;
  return jsonb_build_object(
    'ok', true,
    'member', jsonb_build_object(
      'id', v_member.id, 'pseudonym', v_member.pseudonym,
      'banned_at', v_member.banned_at, 'hold_at', v_member.hold_at));
end $$;

revoke all on function public.admin_set_member_restriction(uuid, boolean, boolean)
  from public, anon, authenticated;
grant execute on function public.admin_set_member_restriction(uuid, boolean, boolean)
  to service_role;
