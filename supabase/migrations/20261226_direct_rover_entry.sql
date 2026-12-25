-- Direct Rover entry (user requested no entry form). Scout pool intentionally excluded:
-- under-18 entry still requires leader verification + live moderator safeguards.
alter table public.members drop constraint if exists members_verification_method_check;
alter table public.members add constraint members_verification_method_check check (
  verification_method is null or verification_method in (
    'invite_code','unit_leader','national_org','manual_review','leader_invite',
    'invite_age_confirmed','service_created','age_confirmed'));

create or replace function public.ensure_direct_member(
  p_pseudonym text, p_country text, p_age_confirmed boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_token uuid := public.current_device_token();
  v_member public.members;
begin
  if v_token is null then raise exception 'Missing device token.' using errcode='42501'; end if;
  if coalesce(p_age_confirmed,false) is not true then
    raise exception 'Rovers must confirm they are 18 or older.' using errcode='42501'; end if;
  if char_length(trim(coalesce(p_pseudonym,''))) not between 2 and 40 then
    raise exception 'Choose a pseudonym between 2 and 40 characters.' using errcode='22023'; end if;
  if upper(coalesce(p_country,'')) !~ '^[A-Z]{2}$' then
    raise exception 'Choose your country.' using errcode='22023'; end if;
  perform pg_advisory_xact_lock(hashtextextended(v_token::text, 0));
  select * into v_member from public.members where device_token = v_token;
  if found then
    if v_member.pool <> 'rover' then
      raise exception 'This device is already registered in the % pool. Pools cannot be switched on the same device.', v_member.pool using errcode='42501'; end if;
    if v_member.banned_at is null then
      update public.members set pseudonym=trim(p_pseudonym), country=upper(p_country),
        verified_at=coalesce(verified_at, now()),
        verification_method=coalesce(verification_method,'age_confirmed'),
        last_seen_at=now() where id=v_member.id returning * into v_member;
    end if;
  else
    insert into public.members (pseudonym,country,unit_code,pool,verification_method,verified_at,device_token)
    values (trim(p_pseudonym),upper(p_country),'DIRECT','rover','age_confirmed',now(),v_token)
    returning * into v_member;
  end if;
  insert into public.streak_counters(member_id,pool) values(v_member.id,'rover')
    on conflict(member_id) do nothing;
  return public.member_json(v_member);
end $$;
revoke all on function public.ensure_direct_member(text,text,boolean) from public;
grant execute on function public.ensure_direct_member(text,text,boolean) to anon, authenticated;
