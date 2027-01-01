-- Fast matching: make Realtime match notifications actually arrive.
-- Problem (verified live 2027-01-01): current_member_id() resolves
-- identity only from the x-device-token request header. Realtime
-- postgres_changes runs over a websocket that does not carry that
-- header, so the matches SELECT policy filters every INSERT out and
-- the waiting user never gets notified (pairing fell back to polling).
-- Fix: also resolve the member from auth.uid() (anonymous Auth user
-- linked in members.auth_user_id). Device-token path unchanged, so
-- REST/RPC behaviour is identical; this only adds the websocket path.
create or replace function public.current_member_id()
returns uuid language sql stable security definer set search_path = public as $$
  select id from public.members
  where device_token = public.current_device_token()
     or (auth.uid() is not null and auth_user_id = auth.uid())
  limit 1
$$;

create or replace function public.current_pool()
returns text language sql stable security definer set search_path = public as $$
  select pool from public.members
  where device_token = public.current_device_token()
     or (auth.uid() is not null and auth_user_id = auth.uid())
  limit 1
$$;
-- Rollback: restore the device-token-only bodies from schema.sql.
