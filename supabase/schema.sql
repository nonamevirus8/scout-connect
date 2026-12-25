-- ============================================================================
-- Scout Connect -- Supabase (PostgreSQL) schema
-- Evolved from Rover Connect: same device_token identity, matching, friend
-- rooms, streaks/badges, icebreakers, blocks, Jamboree event mode, admin
-- RPCs and weekly leaderboard -- with age-separated pools added on top.
--
-- Pools (DB-enforced, not just UI):
--   * 'scout' : younger members, verified by a unit leader. Their invite
--               code must carry leader_id, which becomes verified_by.
--               Scouts only enter moderated scout rooms (max 8 scouts,
--               adult moderator heartbeat fresh within 90s). Scouts can
--               NEVER queue, 1:1 match, or send friend requests.
--   * 'rover' : adults, 18+ confirmed at entry (p_age_confirmed) + invite
--               code. Rovers 1:1 match / friend as in Rover Connect, and
--               may be flagged is_moderator to run scout rooms. A rover
--               may enter a scout room ONLY as that room's moderator.
--
-- Privacy rule (unchanged): NO real name, NO birthdate anywhere. Identity
-- is a pseudonym + country bound to a client-generated device_token UUID
-- (localStorage), sent as the `x-device-token` header on every request.
-- The token is a bearer secret: column grants never expose device_token.
-- Clearing localStorage = brand-new member (accepted anonymous tradeoff).
--
-- Chat messages are NEVER stored: there is no messages table. Realtime is
-- published for matches, scout_room_members and friend_requests (state
-- changes only); message transport uses ephemeral broadcast channels.
--
-- Invite codes: only the SHA-256 hex digest is stored. Codes are
-- normalised trim + upper-case before hashing, so mint codes (service
-- role / SQL only) with:
--   encode(digest(upper(trim('THE-CODE')), 'sha256'), 'hex')
-- A scout code MUST have leader_id set (an existing rover member, ideally
-- the unit leader/moderator); a rover code may optionally carry one.
-- Returning members are recognised by device_token and their invite code
-- is NOT re-validated, so an expired/used-up code never locks them out.
-- NOTE: this is a fresh-project schema evolved from Rover Connect (same
-- identity/feature model). Pointing it at a populated Rover Connect
-- database would need a data migration for the changed friend_requests /
-- reports shapes, which is not included.
--
-- Apply in Supabase Dashboard -> SQL Editor (free tier is enough).
-- Written to be re-runnable (IF NOT EXISTS / CREATE OR REPLACE / drop
-- policy|trigger IF EXISTS / ON CONFLICT DO NOTHING seeds). Assumes the
-- standard Supabase roles anon/authenticated/service_role and the
-- supabase_realtime publication.
-- ============================================================================

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- members
create table if not exists public.members (
  id                  uuid primary key default gen_random_uuid(),
  pseudonym           text not null
                        check (pseudonym = trim(pseudonym))
                        check (char_length(pseudonym) between 2 and 40),
  country             text not null check (country ~ '^[A-Z]{2}$'), -- ISO 3166-1 alpha-2
  unit_code           text check (unit_code is null
                                  or char_length(trim(unit_code)) between 1 and 64),
  pool                text not null default 'rover' check (pool in ('scout', 'rover')),
  verification_method text check (
                        verification_method is null
                        or verification_method in ('invite_code', 'unit_leader',
                          'national_org', 'manual_review', 'leader_invite',
                          'invite_age_confirmed', 'service_created')),
  verified_by         uuid references public.members (id) on delete restrict,
  verified_at         timestamptz,
  strikes             integer not null default 0 check (strikes >= 0),
  banned_at           timestamptz,
  is_moderator        boolean not null default false,
  device_token        uuid not null unique default gen_random_uuid(),
  last_seen_at        timestamptz not null default now(),
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint members_verified_consistency
    check ((verified_at is null) = (verification_method is null)),
  -- A scout must have been verified by a leader. No exceptions.
  constraint members_scout_verified_by
    check (pool <> 'scout' or (verified_by is not null and verified_at is not null)),
  -- Only adult rovers may moderate scout rooms.
  constraint members_moderator_is_rover check (not is_moderator or pool = 'rover'),
  constraint members_not_own_verifier
    check (verified_by is null or verified_by <> id)
);
-- Upgrade path for an existing Rover Connect database.
alter table public.members add column if not exists pool text not null default 'rover';
alter table public.members add column if not exists verified_by uuid
  references public.members (id) on delete restrict;
alter table public.members add column if not exists is_moderator boolean not null default false;
alter table public.members add column if not exists last_seen_at timestamptz not null default now();
alter table public.members add column if not exists updated_at timestamptz not null default now();
create index if not exists members_country_idx on public.members (country);
create index if not exists members_pool_unit_idx on public.members (pool, unit_code);
create index if not exists members_verified_idx
  on public.members (verified_at) where verified_at is not null;
create index if not exists members_last_seen_idx
  on public.members (last_seen_at) where banned_at is null;

-- ------------------------------------------------------------ invite codes
create table if not exists public.invite_codes (
  id         uuid primary key default gen_random_uuid(),
  code_hash  text not null unique check (code_hash ~ '^[0-9a-f]{64}$'),
  pool       text not null check (pool in ('scout', 'rover')),
  unit_code  text check (unit_code is null
                         or char_length(trim(unit_code)) between 1 and 64),
  leader_id  uuid references public.members (id) on delete restrict,
  max_uses   integer not null default 1 check (max_uses > 0),
  uses       integer not null default 0 check (uses >= 0 and uses <= max_uses),
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  constraint invite_scout_needs_leader check (pool <> 'scout' or leader_id is not null)
);

-- ------------------------------------------------------------------ queue
-- Rover-only (trigger-enforced). One entry per member (PK = rate limit 1).
-- heartbeat_at refreshes on every find_match() poll; joined_at is preserved
-- for fairness. event_tag is the Jamboree-mode filter (Rover Connect).
create table if not exists public.queue (
  member_id      uuid primary key references public.members (id) on delete cascade,
  country_filter text check (country_filter is null or country_filter ~ '^[A-Z]{2}$'),
  event_tag      text check (event_tag is null or char_length(event_tag) between 1 and 64),
  joined_at      timestamptz not null default now(),
  heartbeat_at   timestamptz not null default now()
);
alter table public.queue add column if not exists event_tag text;
alter table public.queue add column if not exists heartbeat_at timestamptz not null default now();
create index if not exists queue_joined_idx on public.queue (joined_at);
create index if not exists queue_heartbeat_idx on public.queue (heartbeat_at);
create index if not exists queue_country_filter_idx on public.queue (country_filter, joined_at);

-- ---------------------------------------------------------------- matches
-- Rover 1:1 chats. status 'friended' = persistent friend room (ended_at
-- stays null, reopenable via device_token), as in Rover Connect.
create table if not exists public.matches (
  id          uuid primary key default gen_random_uuid(),
  member_a    uuid not null references public.members (id) on delete cascade,
  member_b    uuid not null references public.members (id) on delete cascade,
  started_at  timestamptz not null default now(),
  ended_at    timestamptz,
  friended_at timestamptz,
  status      text not null default 'active' check (status in ('active', 'ended', 'friended')),
  event_tag   text check (event_tag is null or char_length(event_tag) between 1 and 64),
  constraint matches_distinct_members check (member_a <> member_b),
  constraint matches_ended_consistency check (
    (status in ('active', 'friended') and ended_at is null)
    or (status = 'ended' and ended_at is not null and ended_at >= started_at))
);
alter table public.matches add column if not exists event_tag text;
alter table public.matches add column if not exists friended_at timestamptz;
create index if not exists matches_member_a_idx on public.matches (member_a, started_at desc);
create index if not exists matches_member_b_idx on public.matches (member_b, started_at desc);
create index if not exists matches_active_idx on public.matches (started_at) where status = 'active';
-- A member can be in at most one active match (per column here; the
-- matches guard trigger covers the member_a/member_b cross case).
create unique index if not exists matches_one_active_a_idx
  on public.matches (member_a) where status = 'active';
create unique index if not exists matches_one_active_b_idx
  on public.matches (member_b) where status = 'active';

-- ------------------------------------------------------------ scout rooms
-- moderator_id is NOT NULL: a room without a named adult moderator cannot
-- exist. moderator_connected_at is the moderator heartbeat; scouts are
-- only placed while it is fresh (< 90 seconds). Rooms are created by a
-- flagged moderator (RLS insert) or service_role -- join_scout_room()
-- itself never creates one.
create table if not exists public.scout_rooms (
  id                     uuid primary key default gen_random_uuid(),
  moderator_id           uuid not null references public.members (id) on delete restrict,
  unit_code              text check (unit_code is null
                                    or char_length(trim(unit_code)) between 1 and 64),
  title                  text check (title is null or char_length(trim(title)) between 1 and 80),
  created_at             timestamptz not null default now(),
  active                 boolean not null default true,
  moderator_connected_at timestamptz
);
create unique index if not exists scout_rooms_one_active_per_moderator_idx
  on public.scout_rooms (moderator_id) where active;
create index if not exists scout_rooms_active_unit_idx
  on public.scout_rooms (unit_code, moderator_connected_at) where active;

-- left_at IS NULL = currently in the room. Capacity: 8 active SCOUTS
-- (the moderator is not counted against the 8).
create table if not exists public.scout_room_members (
  room_id   uuid not null references public.scout_rooms (id) on delete cascade,
  member_id uuid not null references public.members (id) on delete cascade,
  joined_at timestamptz not null default now(),
  left_at   timestamptz,
  primary key (room_id, member_id),
  check (left_at is null or left_at >= joined_at)
);
create unique index if not exists scout_room_members_one_active_idx
  on public.scout_room_members (member_id) where left_at is null;
create index if not exists scout_room_members_room_active_idx
  on public.scout_room_members (room_id) where left_at is null;

-- ---------------------------------------------------------- friend_requests
-- Rover-only. One request per match, ever: a decline is final for that
-- match. Accepted = friend room (matches.status becomes 'friended').
-- Rover Connect's both-send flow is preserved as wrappers
-- (send_friend_request/friend_status) over this model: sending a request
-- when the partner already sent one accepts it.
create table if not exists public.friend_requests (
  id           uuid primary key default gen_random_uuid(),
  match_id     uuid not null unique references public.matches (id) on delete cascade,
  requester_id uuid not null references public.members (id) on delete cascade,
  recipient_id uuid not null references public.members (id) on delete cascade,
  status       text not null default 'pending'
                 check (status in ('pending', 'accepted', 'declined')),
  created_at   timestamptz not null default now(),
  responded_at timestamptz,
  check (requester_id <> recipient_id),
  check ((status = 'pending') = (responded_at is null))
);
create index if not exists friend_requests_recipient_idx
  on public.friend_requests (recipient_id, status);
create index if not exists friend_requests_requester_idx
  on public.friend_requests (requester_id, status);

-- ---------------------------------------------------------------- reports
-- Exactly one context: a rover match OR a scout room. reported_id is who
-- the report is about (needed for strikes). Clients may INSERT reports
-- for their own pool only and can never SELECT them (admin/service only).
create table if not exists public.reports (
  id                uuid primary key default gen_random_uuid(),
  pool              text not null check (pool in ('scout', 'rover')),
  match_id          uuid references public.matches (id) on delete set null,
  room_id           uuid references public.scout_rooms (id) on delete set null,
  reporter_id       uuid not null references public.members (id) on delete cascade,
  reported_id       uuid not null references public.members (id) on delete cascade,
  category          text not null check (category in
                      ('abuse', 'harassment', 'spam', 'nsfw', 'sexual_content',
                       'hate', 'impersonation', 'unsafe', 'other')),
  note              text check (note is null or char_length(note) <= 1000),
  created_at        timestamptz not null default now(),
  resolved_at       timestamptz,
  strike_applied_at timestamptz,
  check ((match_id is null) <> (room_id is null)),
  check (reporter_id <> reported_id),
  check (resolved_at is null or resolved_at >= created_at)
);
create index if not exists reports_open_idx
  on public.reports (pool, created_at) where resolved_at is null;
create index if not exists reports_match_idx on public.reports (match_id);
create index if not exists reports_room_idx on public.reports (room_id);
create index if not exists reports_reporter_day_idx
  on public.reports (reporter_id, created_at desc);
create index if not exists reports_reported_idx on public.reports (reported_id);
create unique index if not exists reports_one_open_per_reporter_match_idx
  on public.reports (match_id, reporter_id) where resolved_at is null and match_id is not null;
create unique index if not exists reports_one_open_per_reporter_room_idx
  on public.reports (room_id, reporter_id, reported_id)
  where resolved_at is null and room_id is not null;

-- ----------------------------------------------------------------- blocks
create table if not exists public.blocks (
  blocker_id uuid not null references public.members (id) on delete cascade,
  blocked_id uuid not null references public.members (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (blocker_id, blocked_id),
  check (blocker_id <> blocked_id)
);
create index if not exists blocks_blocked_idx on public.blocks (blocked_id);

-- ---------------------------------------------------------- streak_counters
-- Pool-tagged so scout/rover streaks can never mix. Rover streaks credit
-- once per ended/friended match (match_streak_credits = idempotency);
-- scout streaks credit once per day they join a moderated room.
create table if not exists public.streak_counters (
  member_id         uuid primary key references public.members (id) on delete cascade,
  pool              text not null default 'rover' check (pool in ('scout', 'rover')),
  current_streak    integer not null default 0 check (current_streak >= 0),
  longest_streak    integer not null default 0 check (longest_streak >= 0),
  total_credited_days integer not null default 0 check (total_credited_days >= 0),
  countries_matched text[] not null default '{}',
  last_active_date  date,
  updated_at        timestamptz not null default now()
);
alter table public.streak_counters add column if not exists pool text not null default 'rover';
alter table public.streak_counters add column if not exists longest_streak integer not null default 0;
alter table public.streak_counters add column if not exists total_credited_days integer not null default 0;
alter table public.streak_counters add column if not exists updated_at timestamptz not null default now();

create table if not exists public.match_streak_credits (
  match_id    uuid not null references public.matches (id) on delete cascade,
  member_id   uuid not null references public.members (id) on delete cascade,
  credited_at timestamptz not null default now(),
  primary key (match_id, member_id)
);

-- -------------------------------------------------------------- icebreakers
-- Pool-tagged; scout prompts are age-appropriate. active_from/active_to
-- window retained from Rover Connect.
create table if not exists public.icebreakers (
  id          uuid primary key default gen_random_uuid(),
  pool        text not null default 'rover' check (pool in ('scout', 'rover')),
  text        text not null check (char_length(text) between 1 and 280),
  active      boolean not null default true,
  active_from date not null default current_date,
  active_to   date not null default (current_date + 365),
  constraint icebreakers_window check (active_to >= active_from),
  unique (pool, text)
);
alter table public.icebreakers add column if not exists pool text not null default 'rover';
alter table public.icebreakers add column if not exists active boolean not null default true;
create index if not exists icebreakers_pool_active_idx
  on public.icebreakers (pool, active_from, active_to) where active;

-- ------------------------------------------------------ unit leaderboard
-- Weekly snapshot per pool+unit, rebuilt by refresh_unit_leaderboard()
-- (Worker cron), never computed per page load. chats = activity count
-- (rover matches started / scout room joins by unit members that week).
create table if not exists public.unit_leaderboard_weekly (
  pool           text not null default 'rover' check (pool in ('scout', 'rover')),
  week_start     date not null,
  unit_code      text not null,
  active_members integer not null default 0,
  chats          integer not null default 0,
  rank           integer not null default 1 check (rank > 0),
  refreshed_at   timestamptz not null default now(),
  primary key (pool, week_start, unit_code)
);
alter table public.unit_leaderboard_weekly
  add column if not exists pool text not null default 'rover';
alter table public.unit_leaderboard_weekly
  add column if not exists rank integer not null default 1;
create index if not exists unit_leaderboard_week_idx
  on public.unit_leaderboard_weekly (pool, week_start, rank);

-- ------------------------------------------------------------- event mode
-- Singleton Jamboree config (Rover Connect). Publicly readable so the
-- client can show the banner; only admin_set_event_mode() can change it.
create table if not exists public.app_config (
  id            boolean primary key default true check (id),
  jamboree_mode boolean not null default false,
  event_tag     text check (event_tag is null or char_length(event_tag) between 1 and 64),
  updated_at    timestamptz not null default now()
);
insert into public.app_config (id) values (true) on conflict (id) do nothing;

-- ============================================================================
-- Identity helpers (x-device-token header -> member)
-- ============================================================================
-- Malformed/absent header resolves to null instead of erroring every query.
create or replace function public.current_device_token()
returns uuid language sql stable as $$
  select case
    when h ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then h::uuid
  end
  from (select nullif(
          nullif(current_setting('request.headers', true), '')::json
            ->> 'x-device-token', '') as h) s
$$;

-- SECURITY DEFINER so policy checks can resolve token->member without
-- granting clients any direct read on other members' rows/tokens.
create or replace function public.current_member_id()
returns uuid language sql stable security definer set search_path = public as $$
  select id from public.members where device_token = public.current_device_token()
$$;

create or replace function public.current_pool()
returns text language sql stable security definer set search_path = public as $$
  select pool from public.members where device_token = public.current_device_token()
$$;

-- True only for service_role calls (Worker admin/cron path). Belt-and-braces
-- on top of EXECUTE grants for admin RPCs.
create or replace function public.is_service_role()
returns boolean language sql stable as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role'
  ) = 'service_role'
$$;

-- Room membership checks for RLS without policy recursion.
create or replace function public.is_room_member(p_room_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.scout_room_members
                  where room_id = p_room_id
                    and member_id = public.current_member_id()
                    and left_at is null)
$$;

create or replace function public.is_room_moderator(p_room_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.scout_rooms
                  where id = p_room_id
                    and moderator_id = public.current_member_id())
$$;

revoke all on function public.current_device_token() from public;
revoke all on function public.current_member_id() from public;
revoke all on function public.current_pool() from public;
revoke all on function public.is_service_role() from public, anon, authenticated;
revoke all on function public.is_room_member(uuid) from public;
revoke all on function public.is_room_moderator(uuid) from public;
grant execute on function public.current_device_token() to anon, authenticated;
grant execute on function public.current_member_id() to anon, authenticated;
grant execute on function public.current_pool() to anon, authenticated;
grant execute on function public.is_room_member(uuid) to anon, authenticated;
grant execute on function public.is_room_moderator(uuid) to anon, authenticated;

-- Internal: caller row or raise. Not client-executable; SECURITY DEFINER
-- RPCs (same owner) can still call it.
create or replace function public.require_member()
returns public.members language plpgsql stable security definer
set search_path = public as $$
declare v public.members;
begin
  select * into v from public.members where id = public.current_member_id();
  if not found then
    raise exception 'Unknown member. Please enter your invite code again.'
      using errcode = '42501';
  end if;
  return v;
end $$;
revoke all on function public.require_member() from public, anon, authenticated;

-- Internal: public JSON shape of a member (never includes device_token).
create or replace function public.member_json(m public.members)
returns jsonb language sql stable as $$
  select jsonb_build_object(
    'id', m.id, 'pseudonym', m.pseudonym, 'country', m.country,
    'unit_code', m.unit_code, 'pool', m.pool,
    'verification_method', m.verification_method,
    'verified_by', m.verified_by, 'verified_at', m.verified_at,
    'strikes', m.strikes, 'banned_at', m.banned_at,
    'banned', m.banned_at is not null, 'is_moderator', m.is_moderator,
    'created_at', m.created_at)
$$;
revoke all on function public.member_json(public.members) from public, anon, authenticated;

-- ============================================================================
-- Guard triggers: pool isolation + safety rules enforced in the DB itself,
-- so direct PostgREST writes (bypassing RPCs/UI) fail too. service_role
-- bypasses RLS but NOT triggers -- these rules bind admin inserts as well,
-- except where noted (leaving/ending/deactivating always stays possible).
-- ============================================================================

create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;

drop trigger if exists members_touch_updated on public.members;
create trigger members_touch_updated before update on public.members
  for each row execute function public.touch_updated_at();

-- Invite leader must be an adult rover (and the scout's unit leader).
create or replace function public.guard_invite_code()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_leader public.members;
begin
  if new.leader_id is not null then
    select * into v_leader from public.members where id = new.leader_id;
    if not found or v_leader.pool <> 'rover' or v_leader.banned_at is not null then
      raise exception 'Invite leader must be an unbanned rover member.'
        using errcode = '42501';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists invite_codes_guard on public.invite_codes;
create trigger invite_codes_guard before insert or update of leader_id, pool
  on public.invite_codes
  for each row execute function public.guard_invite_code();

-- Queue: rover-only, verified, unbanned. (PK already caps at 1 entry.)
create or replace function public.guard_queue()
returns trigger language plpgsql security definer set search_path = public as $$
declare v public.members;
begin
  select * into v from public.members where id = new.member_id;
  if not found then raise exception 'Unknown member.' using errcode = '42501'; end if;
  if v.pool <> 'rover' then
    raise exception 'Scouts cannot join the matching queue. Scouts use moderated rooms.'
      using errcode = '42501';
  end if;
  if v.verified_at is null then
    raise exception 'Only verified members can join the queue.' using errcode = '42501';
  end if;
  if v.banned_at is not null then
    raise exception 'You have been banned.' using errcode = '42501';
  end if;
  return new;
end $$;
drop trigger if exists queue_guard on public.queue;
create trigger queue_guard before insert or update of member_id, country_filter, event_tag
  on public.queue
  for each row execute function public.guard_queue();

-- Matches: both sides rover + verified + unbanned, nobody double-matched.
-- Fires on insert / participant change only, so ending a match (including
-- the admin ban sweep) is never blocked by the ban itself.
create or replace function public.guard_match()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_a public.members; v_b public.members;
begin
  -- Lock both member rows in id order to serialise concurrent match inserts.
  perform 1 from public.members
   where id in (new.member_a, new.member_b) order by id for update;
  select * into v_a from public.members where id = new.member_a;
  select * into v_b from public.members where id = new.member_b;
  if v_a.id is null or v_b.id is null then
    raise exception 'Unknown member.' using errcode = '42501';
  end if;
  if v_a.pool <> 'rover' or v_b.pool <> 'rover' then
    raise exception '1:1 matches are for the Rover pool only.' using errcode = '42501';
  end if;
  if v_a.verified_at is null or v_b.verified_at is null then
    raise exception 'Only verified members can match.' using errcode = '42501';
  end if;
  if v_a.banned_at is not null or v_b.banned_at is not null then
    raise exception 'A banned member cannot match.' using errcode = '42501';
  end if;
  if new.status = 'active' and exists (
       select 1 from public.matches mt
        where mt.status = 'active' and mt.id <> new.id
          and (new.member_a in (mt.member_a, mt.member_b)
               or new.member_b in (mt.member_a, mt.member_b))) then
    raise exception 'A member already has an active chat.' using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists matches_guard on public.matches;
create trigger matches_guard before insert or update of member_a, member_b
  on public.matches
  for each row execute function public.guard_match();

-- Scout rooms: moderator must be a flagged, unbanned adult rover.
-- Deactivating a room is always allowed (admin ban sweep relies on it).
create or replace function public.guard_scout_room()
returns trigger language plpgsql security definer set search_path = public as $$
declare v public.members;
begin
  if tg_op = 'UPDATE' and new.moderator_id = old.moderator_id
     and not (old.active = false and new.active = true) then
    return new;
  end if;
  if new.active then
    select * into v from public.members where id = new.moderator_id;
    if not found or v.pool <> 'rover' or not v.is_moderator then
      raise exception 'A scout room moderator must be a flagged adult rover (is_moderator).'
        using errcode = '42501';
    end if;
    if v.banned_at is not null then
      raise exception 'A banned member cannot moderate a scout room.'
        using errcode = '42501';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists scout_rooms_guard on public.scout_rooms;
create trigger scout_rooms_guard before insert or update of moderator_id, active
  on public.scout_rooms
  for each row execute function public.guard_scout_room();

-- Room membership: scouts only, plus the room's own moderator. Banned
-- members are rejected; the room must be active with a fresh moderator
-- heartbeat (< 90s) for scouts; capacity 8 active scouts. Leaving
-- (left_at set) is never blocked.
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
  if v_count >= 8 then
    raise exception 'This room is full (8 scouts).' using errcode = 'P0001';
  end if;
  return new;
end $$;
drop trigger if exists scout_room_members_guard on public.scout_room_members;
create trigger scout_room_members_guard
  before insert or update of room_id, member_id, left_at
  on public.scout_room_members
  for each row execute function public.guard_scout_room_member();

-- Friend requests: rover participants of the match only.
create or replace function public.guard_friend_request()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_match public.matches; v_req public.members; v_rec public.members;
begin
  select * into v_match from public.matches where id = new.match_id;
  select * into v_req from public.members where id = new.requester_id;
  select * into v_rec from public.members where id = new.recipient_id;
  if v_match.id is null or v_req.id is null or v_rec.id is null then
    raise exception 'Chat not found.' using errcode = '42501';
  end if;
  if v_req.pool <> 'rover' or v_rec.pool <> 'rover' then
    raise exception 'Friend requests are for the Rover pool only.' using errcode = '42501';
  end if;
  if new.requester_id not in (v_match.member_a, v_match.member_b)
     or new.recipient_id not in (v_match.member_a, v_match.member_b) then
    raise exception 'Friend requests are only between the two members of a chat.'
      using errcode = '42501';
  end if;
  if v_req.banned_at is not null then
    raise exception 'You have been banned.' using errcode = '42501';
  end if;
  return new;
end $$;
drop trigger if exists friend_requests_guard on public.friend_requests;
create trigger friend_requests_guard before insert on public.friend_requests
  for each row execute function public.guard_friend_request();

-- Reports: own pool only, reporter must belong to the context (match
-- participant / active room member / room moderator), reported must be
-- the other side of that context. Max 10 reports per reporter per day
-- (UTC calendar day), serialised on the reporter row.
create or replace function public.guard_report()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_reporter public.members; v_match public.matches; v_room public.scout_rooms;
begin
  select * into v_reporter from public.members where id = new.reporter_id for update;
  if not found then raise exception 'Unknown reporter.' using errcode = '42501'; end if;
  if new.pool <> v_reporter.pool then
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
drop trigger if exists reports_guard on public.reports;
create trigger reports_guard before insert on public.reports
  for each row execute function public.guard_report();

-- Blocks: rover-to-rover only (they exist for matchmaking).
create or replace function public.guard_block()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from public.members
              where id in (new.blocker_id, new.blocked_id) and pool <> 'rover') then
    raise exception 'Blocks are for the Rover pool only.' using errcode = '42501';
  end if;
  return new;
end $$;
drop trigger if exists blocks_guard on public.blocks;
create trigger blocks_guard before insert on public.blocks
  for each row execute function public.guard_block();

-- Streak pool tag must match the member's pool.
create or replace function public.guard_streak_pool()
returns trigger language plpgsql security definer set search_path = public as $$
declare v_pool text;
begin
  select pool into v_pool from public.members where id = new.member_id;
  if v_pool is null then raise exception 'Unknown member.' using errcode = '42501'; end if;
  if new.pool <> v_pool then
    raise exception 'Streak pool does not match member pool.' using errcode = '42501';
  end if;
  return new;
end $$;
drop trigger if exists streak_counters_guard on public.streak_counters;
create trigger streak_counters_guard before insert or update of member_id, pool
  on public.streak_counters
  for each row execute function public.guard_streak_pool();

-- ============================================================================
-- Row Level Security -- enabled on EVERY table.
-- Identity: anon key + x-device-token header (see helpers above).
-- ADMIN: service_role bypasses RLS; it lives ONLY in the Worker secret,
-- never in frontend code, VITE_* vars, or git.
-- ============================================================================
alter table public.members                 enable row level security;
alter table public.invite_codes            enable row level security;
alter table public.queue                   enable row level security;
alter table public.matches                 enable row level security;
alter table public.scout_rooms             enable row level security;
alter table public.scout_room_members      enable row level security;
alter table public.friend_requests         enable row level security;
alter table public.reports                 enable row level security;
alter table public.blocks                  enable row level security;
alter table public.streak_counters         enable row level security;
alter table public.match_streak_credits    enable row level security;
alter table public.icebreakers             enable row level security;
alter table public.unit_leaderboard_weekly enable row level security;
alter table public.app_config              enable row level security;

-- members: read/update ONLY own row; device_token, pool, verification,
-- strikes, ban and moderator flag are never client-readable/writable.
-- Creation is via ensure_member() only.
drop policy if exists members_select_own on public.members;
create policy members_select_own on public.members
  for select to anon, authenticated
  using (id = (select public.current_member_id()));
drop policy if exists members_update_own on public.members;
create policy members_update_own on public.members
  for update to anon, authenticated
  using (id = (select public.current_member_id()))
  with check (id = (select public.current_member_id()));
revoke all on public.members from anon, authenticated;
grant select (id, pseudonym, country, unit_code, pool, verification_method,
              verified_by, verified_at, strikes, banned_at, is_moderator,
              last_seen_at, created_at)
  on public.members to anon, authenticated;
grant update (pseudonym, country, unit_code, last_seen_at)
  on public.members to anon, authenticated;

-- invite_codes: no client access at all (hashes stay server-side).
revoke all on public.invite_codes from anon, authenticated;

-- queue: own entry only; insert gate mirrors the trigger (rover, verified,
-- unbanned) so scouts/banned members are rejected at the policy layer too.
drop policy if exists queue_select_own on public.queue;
create policy queue_select_own on public.queue
  for select to anon, authenticated
  using (member_id = (select public.current_member_id()));
drop policy if exists queue_insert_rover on public.queue;
create policy queue_insert_rover on public.queue
  for insert to anon, authenticated
  with check (
    member_id = (select public.current_member_id())
    and exists (select 1 from public.members m
                 where m.id = member_id and m.pool = 'rover'
                   and m.verified_at is not null and m.banned_at is null));
drop policy if exists queue_delete_own on public.queue;
create policy queue_delete_own on public.queue
  for delete to anon, authenticated
  using (member_id = (select public.current_member_id()));
revoke all on public.queue from anon, authenticated;
grant select, insert, delete on public.queue to anon, authenticated;

-- matches: participants read; all writes via RPCs.
drop policy if exists matches_select_participant on public.matches;
create policy matches_select_participant on public.matches
  for select to anon, authenticated
  using ((select public.current_member_id()) in (member_a, member_b));
revoke all on public.matches from anon, authenticated;
grant select on public.matches to anon, authenticated;

-- scout_rooms: visible to its moderator and current room members.
-- A flagged moderator may create/close their own room; heartbeat and
-- placement go through RPCs. One active room per moderator (unique index).
drop policy if exists scout_rooms_select_involved on public.scout_rooms;
create policy scout_rooms_select_involved on public.scout_rooms
  for select to anon, authenticated
  using (moderator_id = (select public.current_member_id())
         or public.is_room_member(id));
drop policy if exists scout_rooms_insert_moderator on public.scout_rooms;
create policy scout_rooms_insert_moderator on public.scout_rooms
  for insert to anon, authenticated
  with check (moderator_id = (select public.current_member_id())
    and exists (select 1 from public.members m
                 where m.id = moderator_id and m.pool = 'rover'
                   and m.is_moderator and m.banned_at is null));
drop policy if exists scout_rooms_update_moderator on public.scout_rooms;
create policy scout_rooms_update_moderator on public.scout_rooms
  for update to anon, authenticated
  using (moderator_id = (select public.current_member_id()))
  with check (moderator_id = (select public.current_member_id()));
revoke all on public.scout_rooms from anon, authenticated;
grant select, insert on public.scout_rooms to anon, authenticated;
grant update (active, moderator_connected_at, unit_code, title)
  on public.scout_rooms to anon, authenticated;

-- scout_room_members: room roster visible inside the room (and to its
-- moderator); join/leave own row only (guard trigger enforces pool,
-- capacity, fresh moderator, ban). join_scout_room() is the normal path.
drop policy if exists scout_room_members_select_room on public.scout_room_members;
create policy scout_room_members_select_room on public.scout_room_members
  for select to anon, authenticated
  using (member_id = (select public.current_member_id())
         or public.is_room_member(room_id)
         or public.is_room_moderator(room_id));
drop policy if exists scout_room_members_insert_own on public.scout_room_members;
create policy scout_room_members_insert_own on public.scout_room_members
  for insert to anon, authenticated
  with check (member_id = (select public.current_member_id()));
drop policy if exists scout_room_members_update_own on public.scout_room_members;
create policy scout_room_members_update_own on public.scout_room_members
  for update to anon, authenticated
  using (member_id = (select public.current_member_id()))
  with check (member_id = (select public.current_member_id()));
revoke all on public.scout_room_members from anon, authenticated;
grant select, insert on public.scout_room_members to anon, authenticated;
grant update (left_at) on public.scout_room_members to anon, authenticated;

-- friend_requests: participants read; writes via RPCs (5-minute rule,
-- accept/decline) so direct inserts cannot bypass them.
drop policy if exists friend_requests_select_participant on public.friend_requests;
create policy friend_requests_select_participant on public.friend_requests
  for select to anon, authenticated
  using ((select public.current_member_id()) in (requester_id, recipient_id));
revoke all on public.friend_requests from anon, authenticated;
grant select on public.friend_requests to anon, authenticated;

-- reports: INSERT own-pool reports only (guard trigger validates context
-- and the 10/day cap). NO select policy at all -- not even own reports.
-- The normal path is the Worker (Turnstile first); a direct insert must
-- omit RETURNING, since there is no select policy to read the row back.
drop policy if exists reports_insert_own_pool on public.reports;
create policy reports_insert_own_pool on public.reports
  for insert to anon, authenticated
  with check (reporter_id = (select public.current_member_id())
              and pool = (select public.current_pool()));
revoke all on public.reports from anon, authenticated;
grant insert on public.reports to anon, authenticated;

-- blocks: own list only.
drop policy if exists blocks_select_own on public.blocks;
create policy blocks_select_own on public.blocks
  for select to anon, authenticated
  using (blocker_id = (select public.current_member_id()));
drop policy if exists blocks_insert_own on public.blocks;
create policy blocks_insert_own on public.blocks
  for insert to anon, authenticated
  with check (blocker_id = (select public.current_member_id()));
drop policy if exists blocks_delete_own on public.blocks;
create policy blocks_delete_own on public.blocks
  for delete to anon, authenticated
  using (blocker_id = (select public.current_member_id()));
revoke all on public.blocks from anon, authenticated;
grant select, insert, delete on public.blocks to anon, authenticated;

-- streak_counters: read own row; credits only via RPCs (no client writes,
-- so streaks cannot be self-inflated).
drop policy if exists streak_counters_select_own on public.streak_counters;
create policy streak_counters_select_own on public.streak_counters
  for select to anon, authenticated
  using (member_id = (select public.current_member_id()));
revoke all on public.streak_counters from anon, authenticated;
grant select on public.streak_counters to anon, authenticated;

-- match_streak_credits: server-side idempotency ledger, no client access.
revoke all on public.match_streak_credits from anon, authenticated;

-- icebreakers: own pool only, active window only.
drop policy if exists icebreakers_select_own_pool on public.icebreakers;
create policy icebreakers_select_own_pool on public.icebreakers
  for select to anon, authenticated
  using (active and pool = (select public.current_pool())
         and current_date between active_from and active_to);
revoke all on public.icebreakers from anon, authenticated;
grant select on public.icebreakers to anon, authenticated;

-- unit_leaderboard_weekly: own pool rows (unit_leaderboard() RPC is the
-- normal read; before entry, when pool is unknown, the RPC serves all).
drop policy if exists leaderboard_select_own_pool on public.unit_leaderboard_weekly;
create policy leaderboard_select_own_pool on public.unit_leaderboard_weekly
  for select to anon, authenticated
  using (pool = (select public.current_pool()));
revoke all on public.unit_leaderboard_weekly from anon, authenticated;
grant select on public.unit_leaderboard_weekly to anon, authenticated;

-- app_config: Jamboree banner state is public; writes admin-only.
drop policy if exists app_config_select_public on public.app_config;
create policy app_config_select_public on public.app_config
  for select to anon, authenticated using (true);
revoke all on public.app_config from anon, authenticated;
grant select on public.app_config to anon, authenticated;

-- ============================================================================
-- Client RPCs (SECURITY DEFINER, participant/pool checked inside).
-- All return jsonb with flat fields (plus nested partner/moderator objects)
-- unless noted; "no match / no room" is SQL NULL, not an error.
-- ============================================================================

-- Entry. Existing device_token -> return that member (invite NOT
-- re-validated, so returning Rover Connect members are never locked out;
-- pool cannot be switched on the same device; banned members get their
-- row back including banned_at so the client can show the banned screen).
-- New device -> invite code is validated against invite_codes by SHA-256
-- hash, must match the requested pool, be unexpired with uses left;
-- scout codes must carry leader_id (-> verified_by, verification_method
-- 'unit_leader'); rovers must pass p_age_confirmed = true (18+).
-- The invite's unit_code, when set, wins over p_unit_code.
create or replace function public.ensure_member(
  p_pseudonym text, p_country text, p_unit_code text,
  p_pool text, p_invite_code text, p_age_confirmed boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_token uuid := public.current_device_token();
  v_member public.members;
  v_invite public.invite_codes;
  v_hash text;
  v_unit text := nullif(trim(coalesce(p_unit_code, '')), '');
begin
  if v_token is null then
    raise exception 'Missing device token.' using errcode = '42501';
  end if;
  if p_pool not in ('scout', 'rover') then
    raise exception 'Choose the Scout or Rover pool.' using errcode = '22023';
  end if;
  if char_length(trim(coalesce(p_pseudonym, ''))) not between 2 and 40 then
    raise exception 'Choose a pseudonym between 2 and 40 characters.'
      using errcode = '22023';
  end if;
  if upper(coalesce(p_country, '')) !~ '^[A-Z]{2}$' then
    raise exception 'Choose your country.' using errcode = '22023';
  end if;
  -- Serialise concurrent first-entries from the same device.
  perform pg_advisory_xact_lock(hashtextextended(v_token::text, 0));

  select * into v_member from public.members where device_token = v_token;
  if found then
    if v_member.pool <> p_pool then
      raise exception 'This device is already registered in the % pool. '
        'Pools cannot be switched on the same device.', v_member.pool
        using errcode = '42501';
    end if;
    if v_member.banned_at is null then
      update public.members set
        pseudonym = trim(p_pseudonym),
        country = upper(p_country),
        unit_code = coalesce(v_unit, members.unit_code),
        last_seen_at = now()
      where id = v_member.id
      returning * into v_member;
    end if;
    insert into public.streak_counters (member_id, pool)
    values (v_member.id, v_member.pool) on conflict (member_id) do nothing;
    return public.member_json(v_member);
  end if;

  if char_length(trim(coalesce(p_invite_code, ''))) < 4 then
    raise exception 'Enter the invite code you were given.' using errcode = '42501';
  end if;
  if p_pool = 'rover' and coalesce(p_age_confirmed, false) is not true then
    raise exception 'Rovers must confirm they are 18 or older.' using errcode = '42501';
  end if;
  v_hash := encode(digest(upper(trim(p_invite_code)), 'sha256'), 'hex');
  select * into v_invite from public.invite_codes
   where code_hash = v_hash for update;
  if not found then
    raise exception 'That invite code is not recognised.' using errcode = '42501';
  end if;
  if v_invite.pool <> p_pool then
    raise exception 'That code is for the % pool, not the % pool.',
      v_invite.pool, p_pool using errcode = '42501';
  end if;
  if v_invite.expires_at is not null and v_invite.expires_at <= now() then
    raise exception 'That invite code has expired. Ask your leader for a new one.'
      using errcode = '42501';
  end if;
  if v_invite.uses >= v_invite.max_uses then
    raise exception 'That invite code has already been used up. Ask your leader for a new one.'
      using errcode = '42501';
  end if;
  if p_pool = 'scout' and v_invite.leader_id is null then
    raise exception 'Scout codes must be issued by a unit leader.'
      using errcode = '42501';
  end if;

  insert into public.members (
    pseudonym, country, unit_code, pool, verification_method,
    verified_by, verified_at, device_token)
  values (
    trim(p_pseudonym), upper(p_country),
    coalesce(v_invite.unit_code, v_unit), p_pool,
    case when p_pool = 'scout' then 'unit_leader' else 'invite_code' end,
    case when p_pool = 'scout' then v_invite.leader_id end,
    now(), v_token)
  returning * into v_member;
  update public.invite_codes set uses = uses + 1 where id = v_invite.id;
  insert into public.streak_counters (member_id, pool)
  values (v_member.id, v_member.pool) on conflict (member_id) do nothing;
  return public.member_json(v_member);
end $$;

-- Honest public counters for the home screen. online = seen in the last
-- 5 minutes (last_seen_at is touched by entry/match/room/heartbeat RPCs).
create or replace function public.public_stats()
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'friends_today', (select count(*) from public.friend_requests
                       where status = 'accepted'
                         and responded_at >= date_trunc('day', now() at time zone 'UTC')
                                             at time zone 'UTC'),
    'friends_made_today', (select count(*) from public.friend_requests
                       where status = 'accepted'
                         and responded_at >= date_trunc('day', now() at time zone 'UTC')
                                             at time zone 'UTC'),
    'online', (select count(*) from public.members
                where banned_at is null
                  and last_seen_at > now() - interval '5 minutes'),
    'scouts_online', (select count(*) from public.members
                where pool = 'scout' and banned_at is null
                  and last_seen_at > now() - interval '5 minutes'),
    'rovers_online', (select count(*) from public.members
                where pool = 'rover' and banned_at is null
                  and last_seen_at > now() - interval '5 minutes'),
    'jamboree_mode', (select jamboree_mode from public.app_config where id),
    'event_tag', (select event_tag from public.app_config where id),
    'generated_at', now())
$$;

-- Atomic rover matchmaking (Rover Connect, pool-gated): joins/refreshes
-- the queue, then picks the longest-waiting compatible rover with
-- FOR UPDATE SKIP LOCKED -- concurrent callers skip locked rows, so
-- nobody is matched twice. Respects blocks (both directions), country
-- filters (both sides) and the Jamboree event tag (if either side chose
-- a tag, both must share it; when Jamboree mode is on and the caller
-- passed no tag, the configured event tag is applied). Returns the match
-- json, the caller's already-active match, or NULL (stay queued, poll).
create or replace function public.find_match(
  p_country_filter text default null, p_event_tag text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_me public.members := public.require_member();
  v_filter text := nullif(upper(trim(coalesce(p_country_filter, ''))), '');
  v_tag text := nullif(trim(coalesce(p_event_tag, '')), '');
  v_partner uuid;
  v_match public.matches;
  v_partner_row public.members;
begin
  if v_me.pool <> 'rover' then
    raise exception 'Scouts cannot use 1:1 matching. Scouts join moderated rooms.'
      using errcode = '42501';
  end if;
  if v_me.banned_at is not null then
    raise exception 'You have been banned.' using errcode = '42501';
  end if;
  if v_me.verified_at is null then
    raise exception 'Only verified members can connect.' using errcode = '42501';
  end if;
  if v_filter is not null and v_filter !~ '^[A-Z]{2}$' then
    raise exception 'Country filter must be a 2-letter country code.'
      using errcode = '22023';
  end if;
  if v_tag is null then
    select case when jamboree_mode then event_tag end into v_tag
      from public.app_config where id;
  end if;
  update public.members set last_seen_at = now() where id = v_me.id;

  -- Already in an active chat: return it (idempotent polling/reconnect).
  select * into v_match from public.matches
   where status = 'active' and v_me.id in (member_a, member_b)
   order by started_at desc limit 1;
  if found then
    select * into v_partner_row from public.members
     where id = case when v_match.member_a = v_me.id
                     then v_match.member_b else v_match.member_a end;
    return jsonb_build_object(
      'match_id', v_match.id, 'status', v_match.status,
      'started_at', v_match.started_at, 'event_tag', v_match.event_tag,
      'partner_pseudonym', v_partner_row.pseudonym,
      'partner_country', v_partner_row.country,
      'partner', jsonb_build_object('id', v_partner_row.id,
        'pseudonym', v_partner_row.pseudonym, 'country', v_partner_row.country,
        'unit_code', v_partner_row.unit_code));
  end if;

  -- Housekeeping: drop long-dead queue rows (not mine).
  delete from public.queue
   where member_id <> v_me.id and heartbeat_at <= now() - interval '10 minutes';

  insert into public.queue (member_id, country_filter, event_tag)
  values (v_me.id, v_filter, v_tag)
  on conflict (member_id) do update
    set country_filter = excluded.country_filter,
        event_tag = excluded.event_tag,
        heartbeat_at = now();
  -- Lock my own queue row to serialise my own concurrent calls.
  perform 1 from public.queue where member_id = v_me.id for update;

  select q.member_id into v_partner
    from public.queue q
    join public.members m on m.id = q.member_id
   where q.member_id <> v_me.id
     and m.pool = 'rover' and m.verified_at is not null and m.banned_at is null
     and q.heartbeat_at > now() - interval '90 seconds'
     and (v_filter is null or m.country = v_filter)
     and (q.country_filter is null or q.country_filter = v_me.country)
     and (v_tag is null or q.event_tag = v_tag)
     and (q.event_tag is null or q.event_tag = v_tag)
     and not exists (select 1 from public.blocks b
                      where (b.blocker_id = v_me.id and b.blocked_id = q.member_id)
                         or (b.blocker_id = q.member_id and b.blocked_id = v_me.id))
     and not exists (select 1 from public.matches mt
                      where mt.status = 'active'
                        and q.member_id in (mt.member_a, mt.member_b))
   order by q.joined_at
   for update of q skip locked
   limit 1;

  if v_partner is null then return null; end if; -- stay queued

  delete from public.queue where member_id in (v_me.id, v_partner);
  insert into public.matches (member_a, member_b, event_tag)
  values (least(v_me.id, v_partner), greatest(v_me.id, v_partner), v_tag)
  returning * into v_match;
  select * into v_partner_row from public.members where id = v_partner;
  return jsonb_build_object(
    'match_id', v_match.id, 'status', v_match.status,
    'started_at', v_match.started_at, 'event_tag', v_match.event_tag,
    'partner_pseudonym', v_partner_row.pseudonym,
    'partner_country', v_partner_row.country,
    'partner', jsonb_build_object('id', v_partner_row.id,
      'pseudonym', v_partner_row.pseudonym, 'country', v_partner_row.country,
      'unit_code', v_partner_row.unit_code));
end $$;

create or replace function public.leave_queue()
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_me public.members := public.require_member(); v_n integer;
begin
  delete from public.queue where member_id = v_me.id;
  get diagnostics v_n = row_count;
  return jsonb_build_object('ok', true, 'left', v_n > 0);
end $$;

-- Partner info for a match I belong to (pseudonym + country only).
create or replace function public.match_partner(p_match_id uuid)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_me public.members := public.require_member();
  v_match public.matches;
  v_partner public.members;
  v_friend public.friend_requests;
begin
  if v_me.banned_at is not null then
    raise exception 'You have been banned.' using errcode = '42501';
  end if;
  select * into v_match from public.matches
   where id = p_match_id and v_me.id in (member_a, member_b);
  if not found then
    raise exception 'Chat not found.' using errcode = '42501';
  end if;
  select * into v_partner from public.members
   where id = case when v_match.member_a = v_me.id
                   then v_match.member_b else v_match.member_a end;
  select * into v_friend from public.friend_requests where match_id = v_match.id;
  return jsonb_build_object(
    'match_id', v_match.id, 'status', v_match.status,
    'started_at', v_match.started_at, 'ended_at', v_match.ended_at,
    'event_tag', v_match.event_tag,
    'partner_pseudonym', v_partner.pseudonym,
    'partner_country', v_partner.country,
    'partner', jsonb_build_object('id', v_partner.id,
      'pseudonym', v_partner.pseudonym, 'country', v_partner.country,
      'unit_code', v_partner.unit_code),
    'friend_status', v_friend.status,
    'friended', v_match.status = 'friended',
    'incoming_friend_request',
      coalesce(v_friend.status = 'pending' and v_friend.recipient_id = v_me.id, false),
    'outgoing_friend_request',
      coalesce(v_friend.status = 'pending' and v_friend.requester_id = v_me.id, false));
end $$;

-- End / block (Rover Connect semantics): a normal end of an active chat
-- credits streaks; blocking ends even a friended room and never rematches;
-- ending a friended room without blocking just leaves it reopenable.
create or replace function public.end_match(
  p_match_id uuid, p_block boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_me public.members := public.require_member();
  v_match public.matches;
  v_other uuid;
begin
  select * into v_match from public.matches
   where id = p_match_id and v_me.id in (member_a, member_b) for update;
  if not found then
    raise exception 'Chat not found.' using errcode = '42501';
  end if;
  v_other := case when v_match.member_a = v_me.id
                  then v_match.member_b else v_match.member_a end;
  if coalesce(p_block, false) then
    insert into public.blocks (blocker_id, blocked_id)
    values (v_me.id, v_other) on conflict do nothing;
    update public.matches set status = 'ended', ended_at = now()
     where id = p_match_id and status in ('active', 'friended');
  elsif v_match.status = 'active' then
    update public.matches set status = 'ended', ended_at = now()
     where id = p_match_id;
    perform public.credit_streaks(p_match_id);
  end if;
  select * into v_match from public.matches where id = p_match_id;
  return jsonb_build_object('ok', true, 'match_id', p_match_id,
    'status', v_match.status, 'ended_at', v_match.ended_at,
    'blocked', coalesce(p_block, false));
end $$;

-- ------------------------------------------------------------ friend flow
-- Internal shared logic for request_friend() and the Rover Connect
-- send_friend_request() wrapper. Rules retained from Rover Connect:
-- requests open after 5 minutes of chatting; both sides asking (or an
-- explicit accept) makes the room 'friended' and credits streaks.
create or replace function public._request_friend(p_match_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_me public.members := public.require_member();
  v_match public.matches;
  v_friend public.friend_requests;
  v_other uuid;
begin
  if v_me.pool <> 'rover' then
    raise exception 'Friend requests are for the Rover pool only.'
      using errcode = '42501';
  end if;
  if v_me.banned_at is not null then
    raise exception 'You have been banned.' using errcode = '42501';
  end if;
  select * into v_match from public.matches
   where id = p_match_id and v_me.id in (member_a, member_b) for update;
  if not found then
    raise exception 'Chat not found.' using errcode = '42501';
  end if;
  if v_match.status = 'ended' then
    raise exception 'This chat has ended.' using errcode = 'P0001';
  end if;
  v_other := case when v_match.member_a = v_me.id
                  then v_match.member_b else v_match.member_a end;
  select * into v_friend from public.friend_requests where match_id = p_match_id;
  if found then
    if v_friend.status = 'pending' and v_friend.recipient_id = v_me.id then
      -- Partner already asked: asking back accepts (both-send semantics).
      if v_match.status = 'active'
         and now() < v_match.started_at + interval '5 minutes' then
        raise exception 'Friend requests open after 5 minutes of chatting.'
          using errcode = 'P0001';
      end if;
      update public.friend_requests
         set status = 'accepted', responded_at = now()
       where id = v_friend.id returning * into v_friend;
      update public.matches
         set status = 'friended', ended_at = null,
             friended_at = coalesce(friended_at, now())
       where id = p_match_id;
      perform public.credit_streaks(p_match_id);
    end if;
    -- pending-by-me / accepted / declined: idempotent, return as-is.
  else
    if v_match.status = 'active'
       and now() < v_match.started_at + interval '5 minutes' then
      raise exception 'Friend requests open after 5 minutes of chatting.'
        using errcode = 'P0001';
    end if;
    insert into public.friend_requests (match_id, requester_id, recipient_id)
    values (p_match_id, v_me.id, v_other) returning * into v_friend;
  end if;
  select status into v_match.status from public.matches where id = p_match_id;
  return jsonb_build_object(
    'ok', true, 'friend_request_id', v_friend.id, 'match_id', p_match_id,
    'status', v_friend.status, 'match_status', v_match.status,
    'friended', v_friend.status = 'accepted',
    'requested_by_me', v_friend.requester_id = v_me.id,
    'requested_by_other', v_friend.requester_id <> v_me.id);
end $$;
revoke all on function public._request_friend(uuid) from public, anon, authenticated;

create or replace function public.request_friend(p_match_id uuid)
returns jsonb language sql security definer set search_path = public as $$
  select public._request_friend(p_match_id)
$$;

create or replace function public.respond_friend(
  p_match_id uuid, p_accept boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_me public.members := public.require_member();
  v_match public.matches;
  v_friend public.friend_requests;
begin
  if v_me.pool <> 'rover' then
    raise exception 'Friend requests are for the Rover pool only.'
      using errcode = '42501';
  end if;
  if v_me.banned_at is not null then
    raise exception 'You have been banned.' using errcode = '42501';
  end if;
  select * into v_match from public.matches
   where id = p_match_id and v_me.id in (member_a, member_b) for update;
  if not found then
    raise exception 'Chat not found.' using errcode = '42501';
  end if;
  select * into v_friend from public.friend_requests where match_id = p_match_id;
  if not found then
    raise exception 'No friend request for this chat.' using errcode = 'P0001';
  end if;
  if v_friend.recipient_id <> v_me.id then
    raise exception 'Only the member who received the request can respond to it.'
      using errcode = '42501';
  end if;
  if v_friend.status = 'pending' then
    if coalesce(p_accept, false) then
      if v_match.status = 'ended' then
        raise exception 'This chat has ended.' using errcode = 'P0001';
      end if;
      update public.friend_requests
         set status = 'accepted', responded_at = now()
       where id = v_friend.id returning * into v_friend;
      update public.matches
         set status = 'friended', ended_at = null,
             friended_at = coalesce(friended_at, now())
       where id = p_match_id;
      perform public.credit_streaks(p_match_id);
    else
      update public.friend_requests
         set status = 'declined', responded_at = now()
       where id = v_friend.id returning * into v_friend;
    end if;
  end if;
  select status into v_match.status from public.matches where id = p_match_id;
  return jsonb_build_object(
    'ok', true, 'friend_request_id', v_friend.id, 'match_id', p_match_id,
    'status', v_friend.status, 'match_status', v_match.status,
    'friended', v_friend.status = 'accepted',
    'requested_by_me', v_friend.requester_id = v_me.id,
    'requested_by_other', v_friend.requester_id <> v_me.id);
end $$;

-- Rover Connect compatibility wrappers (same names/shapes as before).
create or replace function public.send_friend_request(p_match uuid)
returns table (status text, requested_by_me boolean, requested_by_other boolean)
language plpgsql security definer set search_path = public as $$
declare v jsonb := public._request_friend(p_match);
begin
  return query select v ->> 'match_status',
    (v ->> 'requested_by_me')::boolean, (v ->> 'requested_by_other')::boolean;
end $$;

create or replace function public.friend_status(p_match uuid)
returns table (status text, requested_by_me boolean, requested_by_other boolean)
language sql stable security definer set search_path = public as $$
  select mt.status,
    exists (select 1 from public.friend_requests fr
             where fr.match_id = mt.id
               and fr.requester_id = public.current_member_id()
               and fr.status in ('pending', 'accepted')),
    exists (select 1 from public.friend_requests fr
             where fr.match_id = mt.id
               and fr.requester_id <> public.current_member_id()
               and fr.status in ('pending', 'accepted'))
    from public.matches mt
   where mt.id = p_match
     and public.current_member_id() in (mt.member_a, mt.member_b)
$$;

create or replace function public.list_friends()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_me public.members := public.require_member();
begin
  if v_me.pool <> 'rover' then return '[]'::jsonb; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'friend_request_id', fr.id, 'match_id', mt.id,
             'partner_id', m.id, 'partner_pseudonym', m.pseudonym,
             'partner_country', m.country, 'partner_unit_code', m.unit_code,
             'started_at', mt.started_at, 'friended_at', fr.responded_at,
             'status', mt.status) order by fr.responded_at desc)
      from public.friend_requests fr
      join public.matches mt on mt.id = fr.match_id
      join public.members m on m.id = case
        when mt.member_a = v_me.id then mt.member_b else mt.member_a end
     where fr.status = 'accepted'
       and v_me.id in (fr.requester_id, fr.recipient_id)), '[]'::jsonb);
end $$;

-- Accepted friends as reopenable rooms; room_id is the stable friend
-- request id, match_id is the chat to reopen.
create or replace function public.list_friend_rooms()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_me public.members := public.require_member();
begin
  if v_me.pool <> 'rover' then return '[]'::jsonb; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'room_id', fr.id, 'friend_request_id', fr.id, 'match_id', mt.id,
             'partner_id', m.id, 'partner_pseudonym', m.pseudonym,
             'partner_country', m.country, 'partner_unit_code', m.unit_code,
             'started_at', mt.started_at, 'friended_at', fr.responded_at,
             'status', mt.status) order by fr.responded_at desc)
      from public.friend_requests fr
      join public.matches mt on mt.id = fr.match_id
      join public.members m on m.id = case
        when mt.member_a = v_me.id then mt.member_b else mt.member_a end
     where fr.status = 'accepted' and mt.status = 'friended'
       and v_me.id in (mt.member_a, mt.member_b)), '[]'::jsonb);
end $$;

-- ------------------------------------------------------------- scout rooms
-- Scout-only placement: an active room with a moderator heartbeat fresh
-- within 90s and fewer than 8 scouts, same unit preferred, then emptiest.
-- NEVER creates a room; returns NULL when no moderated room is available
-- (client shows "waiting for a moderator"). Idempotent if already in one.
-- Joining credits the scout's daily streak (once per day).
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
              and m.pool = 'scout') < 8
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
    'moderator_present',
      v_room.moderator_connected_at > now() - interval '90 seconds',
    'moderator_connected_at', v_room.moderator_connected_at,
    'moderator', jsonb_build_object('id', v_moderator.id,
      'pseudonym', v_moderator.pseudonym, 'country', v_moderator.country));
end $$;

create or replace function public.leave_scout_room(p_room_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_me public.members := public.require_member(); v_n integer;
begin
  update public.scout_room_members set left_at = now()
   where room_id = p_room_id and member_id = v_me.id and left_at is null;
  get diagnostics v_n = row_count;
  return jsonb_build_object('ok', true, 'room_id', p_room_id, 'left', v_n > 0);
end $$;

-- Moderator presence: only that room's flagged adult moderator, room
-- active. Clients should call every ~30s while moderating.
create or replace function public.moderator_heartbeat(p_room_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_me public.members := public.require_member();
  v_room public.scout_rooms;
begin
  if v_me.pool <> 'rover' or not v_me.is_moderator then
    raise exception 'Only flagged adult moderators can send a moderator heartbeat.'
      using errcode = '42501';
  end if;
  if v_me.banned_at is not null then
    raise exception 'You have been banned.' using errcode = '42501';
  end if;
  update public.scout_rooms set moderator_connected_at = now()
   where id = p_room_id and moderator_id = v_me.id and active
   returning * into v_room;
  if not found then
    raise exception 'Active room not found for this moderator.'
      using errcode = '42501';
  end if;
  update public.members set last_seen_at = now() where id = v_me.id;
  return jsonb_build_object('ok', true, 'room_id', v_room.id,
    'moderator_connected_at', v_room.moderator_connected_at);
end $$;

-- ------------------------------------------------------- streaks & badges
-- Credit BOTH rover members once per ended/friended chat (idempotent via
-- match_streak_credits): streak increments if last active today/yesterday,
-- resets to 1 after a missed day; partner country joins countries_matched.
-- Participant-checked for clients; service_role may call it directly.
create or replace function public.credit_streaks(p_match_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_match public.matches;
  v_today date := (now() at time zone 'UTC')::date;
  r record;
  v_credited integer := 0;
begin
  select * into v_match from public.matches where id = p_match_id;
  if not found then
    raise exception 'Chat not found.' using errcode = '42501';
  end if;
  if not public.is_service_role()
     and public.current_member_id() not in (v_match.member_a, v_match.member_b) then
    raise exception 'Chat not found.' using errcode = '42501';
  end if;
  if v_match.status not in ('ended', 'friended') then
    return jsonb_build_object('ok', true, 'match_id', p_match_id,
      'credited', 0, 'reason', 'chat_not_finished');
  end if;
  for r in
    select mt.member_a as member_id, mb.country as partner_country
      from public.matches mt join public.members mb on mb.id = mt.member_b
     where mt.id = p_match_id
    union all
    select mt.member_b, ma.country
      from public.matches mt join public.members ma on ma.id = mt.member_a
     where mt.id = p_match_id
  loop
    insert into public.match_streak_credits (match_id, member_id)
    values (p_match_id, r.member_id) on conflict do nothing;
    if found then
      v_credited := v_credited + 1;
      insert into public.streak_counters (member_id, pool)
      values (r.member_id, 'rover') on conflict (member_id) do nothing;
      update public.streak_counters sc set
        current_streak = case
          when sc.last_active_date = v_today then greatest(sc.current_streak, 1)
          when sc.last_active_date = v_today - 1 then sc.current_streak + 1
          else 1 end,
        total_credited_days = sc.total_credited_days
          + case when sc.last_active_date = v_today then 0 else 1 end,
        countries_matched = case
          when r.partner_country = any (sc.countries_matched)
            then sc.countries_matched
          else array_append(sc.countries_matched, r.partner_country) end,
        last_active_date = v_today, updated_at = now()
      where sc.member_id = r.member_id;
      update public.streak_counters
         set longest_streak = greatest(longest_streak, current_streak)
       where member_id = r.member_id;
    end if;
  end loop;
  return jsonb_build_object('ok', true, 'match_id', p_match_id,
    'credited', v_credited);
end $$;

create or replace function public.my_streak()
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_me public.members := public.require_member(); v_sc public.streak_counters;
begin
  update public.members set last_seen_at = now() where id = v_me.id;
  insert into public.streak_counters (member_id, pool)
  values (v_me.id, v_me.pool) on conflict (member_id) do nothing;
  select * into v_sc from public.streak_counters where member_id = v_me.id;
  return jsonb_build_object(
    'pool', v_sc.pool, 'current_streak', v_sc.current_streak,
    'longest_streak', v_sc.longest_streak,
    'total_credited_days', v_sc.total_credited_days,
    'countries_matched', coalesce(to_jsonb(v_sc.countries_matched), '[]'::jsonb),
    'last_active_date', v_sc.last_active_date);
end $$;

-- -------------------------------------------------------- daily icebreaker
-- One deterministic prompt per pool per day, so everyone in a pool sees
-- the same one. Caller must belong to the requested pool.
create or replace function public.daily_icebreaker(p_pool text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare v_me public.members := public.require_member(); v_row public.icebreakers;
begin
  if p_pool not in ('scout', 'rover') then
    raise exception 'Unknown pool.' using errcode = '22023';
  end if;
  if v_me.pool <> p_pool then
    raise exception 'Icebreakers are pool-specific.' using errcode = '42501';
  end if;
  select * into v_row from public.icebreakers i
   where i.pool = p_pool and i.active
     and current_date between i.active_from and i.active_to
   order by md5(i.id::text || current_date::text) limit 1;
  if not found then return null; end if;
  return jsonb_build_object('id', v_row.id, 'pool', v_row.pool,
    'text', v_row.text, 'date', current_date);
end $$;

-- Rover Connect compatibility: no-arg version serves the caller's pool
-- (rover for legacy clients) in the old table shape.
create or replace function public.daily_icebreaker()
returns table (id uuid, text text)
language sql stable security definer set search_path = public as $$
  select i.id, i.text from public.icebreakers i
   where i.pool = coalesce(public.current_pool(), 'rover') and i.active
     and current_date between i.active_from and i.active_to
   order by md5(i.id::text || current_date::text) limit 1
$$;

-- ------------------------------------------------------ unit leaderboard
-- Latest weekly snapshot. Signed-in members see their own pool; before
-- entry (pool unknown) all pools are returned for the home screen.
create or replace function public.unit_leaderboard()
returns jsonb language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'pool', pool, 'week_start', week_start, 'unit_code', unit_code,
           'active_members', active_members, 'chats', chats,
           'activity_count', chats, 'score', chats, 'rank', rank,
           'refreshed_at', refreshed_at)
         order by pool, rank), '[]'::jsonb)
    from public.unit_leaderboard_weekly
   where week_start = (select max(week_start) from public.unit_leaderboard_weekly)
     and (public.current_pool() is null or pool = public.current_pool())
$$;

-- Rebuild the current week's snapshot for both pools. service_role ONLY
-- (Worker cron Mondays 00:05 UTC; optional pg_cron equivalent below).
-- chats = rover matches started / scout room joins by unit members.
create or replace function public.refresh_unit_leaderboard()
returns integer language plpgsql security definer set search_path = public as $$
declare
  v_week date := date_trunc('week', now() at time zone 'UTC')::date;
  v_from timestamptz := (date_trunc('week', now() at time zone 'UTC')
                         at time zone 'UTC');
  v_rows integer;
begin
  if not public.is_service_role() then
    raise exception 'Service role only.' using errcode = '42501';
  end if;
  delete from public.unit_leaderboard_weekly where week_start = v_week;
  insert into public.unit_leaderboard_weekly
    (pool, week_start, unit_code, active_members, chats, rank, refreshed_at)
  select pool, v_week, unit_code, active_members, chats,
         rank() over (partition by pool order by chats desc, active_members desc),
         now()
    from (
      select 'rover' as pool, m.unit_code,
             count(distinct m.id) as active_members,
             count(distinct mt.id) as chats
        from public.matches mt
        join public.members m on m.id in (mt.member_a, mt.member_b)
       where mt.started_at >= v_from and mt.started_at < v_from + interval '7 days'
         and m.pool = 'rover'
         and m.unit_code is not null and trim(m.unit_code) <> ''
       group by m.unit_code
      union all
      select 'scout', m.unit_code,
             count(distinct m.id), count(*)
        from public.scout_room_members srm
        join public.members m on m.id = srm.member_id
       where srm.joined_at >= v_from and srm.joined_at < v_from + interval '7 days'
         and m.pool = 'scout'
         and m.unit_code is not null and trim(m.unit_code) <> ''
       group by m.unit_code
    ) agg;
  get diagnostics v_rows = row_count;
  return v_rows;
end $$;
-- Optional pg_cron alternative (if enabled in Supabase): weekly Mon 00:05 UTC
-- select cron.schedule('scout-leaderboard', '5 0 * * 1',
--   $$select public.refresh_unit_leaderboard()$$);
-- NOTE: pg_cron runs as postgres, not service_role, so drop the
-- is_service_role() guard above if you use pg_cron instead of the Worker.

-- Client RPC grants.
revoke all on function public.ensure_member(text, text, text, text, text, boolean) from public;
revoke all on function public.public_stats() from public;
revoke all on function public.find_match(text, text) from public;
revoke all on function public.leave_queue() from public;
revoke all on function public.match_partner(uuid) from public;
revoke all on function public.end_match(uuid, boolean) from public;
revoke all on function public.request_friend(uuid) from public;
revoke all on function public.respond_friend(uuid, boolean) from public;
revoke all on function public.send_friend_request(uuid) from public;
revoke all on function public.friend_status(uuid) from public;
revoke all on function public.list_friends() from public;
revoke all on function public.list_friend_rooms() from public;
revoke all on function public.join_scout_room() from public;
revoke all on function public.leave_scout_room(uuid) from public;
revoke all on function public.moderator_heartbeat(uuid) from public;
revoke all on function public.credit_streaks(uuid) from public;
revoke all on function public.my_streak() from public;
revoke all on function public.daily_icebreaker(text) from public;
revoke all on function public.daily_icebreaker() from public;
revoke all on function public.unit_leaderboard() from public;
grant execute on function public.ensure_member(text, text, text, text, text, boolean) to anon, authenticated;
grant execute on function public.public_stats() to anon, authenticated;
grant execute on function public.find_match(text, text) to anon, authenticated;
grant execute on function public.leave_queue() to anon, authenticated;
grant execute on function public.match_partner(uuid) to anon, authenticated;
grant execute on function public.end_match(uuid, boolean) to anon, authenticated;
grant execute on function public.request_friend(uuid) to anon, authenticated;
grant execute on function public.respond_friend(uuid, boolean) to anon, authenticated;
grant execute on function public.send_friend_request(uuid) to anon, authenticated;
grant execute on function public.friend_status(uuid) to anon, authenticated;
grant execute on function public.list_friends() to anon, authenticated;
grant execute on function public.list_friend_rooms() to anon, authenticated;
grant execute on function public.join_scout_room() to anon, authenticated;
grant execute on function public.leave_scout_room(uuid) to anon, authenticated;
grant execute on function public.moderator_heartbeat(uuid) to anon, authenticated;
grant execute on function public.credit_streaks(uuid) to anon, authenticated;
grant execute on function public.my_streak() to anon, authenticated;
grant execute on function public.daily_icebreaker(text) to anon, authenticated;
grant execute on function public.daily_icebreaker() to anon, authenticated;
grant execute on function public.unit_leaderboard() to anon, authenticated;

-- ============================================================================
-- Admin RPCs: service_role ONLY (revoked from anon/authenticated AND
-- guarded by is_service_role()). Reached via the Worker /api/admin/*
-- routes behind the x-admin-key check; never call with the anon key.
-- ============================================================================

-- Open reports, oldest first, optionally filtered by pool (null = both).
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
          'strike_applied', r.strike_applied_at is not null) as row
          from public.reports r
          join public.members rep on rep.id = r.reporter_id
          join public.members m on m.id = r.reported_id
         where r.resolved_at is null
           and (p_pool is null or r.pool = p_pool)
         order by r.created_at
         limit 200) s), '[]'::jsonb);
end $$;

-- Daily report counts by pool + category for the last p_days days (UTC).
create or replace function public.admin_daily_report_counts(p_days integer default 7)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_service_role() then
    raise exception 'Service role only.' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'day', day, 'pool', pool, 'category', category, 'total', total)
           order by day desc, pool, category)
      from (
        select (r.created_at at time zone 'UTC')::date as day,
               r.pool, r.category, count(*) as total
          from public.reports r
         where r.created_at >= (date_trunc('day', now() at time zone 'UTC')
                                - make_interval(days => greatest(coalesce(p_days, 7), 1) - 1))
                               at time zone 'UTC'
         group by 1, 2, 3) s), '[]'::jsonb);
end $$;

-- Add a strike to the reported member. Idempotent per report
-- (strike_applied_at): re-calling never double-strikes. At 3 strikes the
-- member is banned immediately: banned_at set, queue row removed, active
-- matches ended, removed from scout rooms, and any rooms they moderate
-- are deactivated. Pool/queue/room guards then reject them server-side.
create or replace function public.admin_add_strike(
  p_report_id uuid, p_resolve boolean default true)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_report public.reports;
  v_member public.members;
begin
  if not public.is_service_role() then
    raise exception 'Service role only.' using errcode = '42501';
  end if;
  select * into v_report from public.reports where id = p_report_id for update;
  if not found then
    raise exception 'Report not found.' using errcode = 'P0002';
  end if;
  select * into v_member from public.members
   where id = v_report.reported_id for update;
  if v_report.strike_applied_at is null then
    update public.members set
      strikes = strikes + 1,
      banned_at = case when strikes + 1 >= 3
                       then coalesce(banned_at, now()) else banned_at end
     where id = v_member.id
     returning * into v_member;
    update public.reports set strike_applied_at = now()
     where id = p_report_id returning * into v_report;
    if v_member.banned_at is not null then
      delete from public.queue where member_id = v_member.id;
      update public.matches set status = 'ended', ended_at = now()
       where status = 'active' and v_member.id in (member_a, member_b);
      update public.scout_room_members set left_at = now()
       where member_id = v_member.id and left_at is null;
      update public.scout_rooms set active = false
       where moderator_id = v_member.id and active;
    end if;
  end if;
  if coalesce(p_resolve, true) and v_report.resolved_at is null then
    update public.reports set resolved_at = now()
     where id = p_report_id returning * into v_report;
  end if;
  return jsonb_build_object(
    'ok', true, 'report_id', v_report.id, 'reported_id', v_member.id,
    'reported_pseudonym', v_member.pseudonym, 'pool', v_member.pool,
    'strikes', v_member.strikes, 'banned_at', v_member.banned_at,
    'resolved_at', v_report.resolved_at);
end $$;

create or replace function public.admin_resolve_report(p_report_id uuid)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_report public.reports;
begin
  if not public.is_service_role() then
    raise exception 'Service role only.' using errcode = '42501';
  end if;
  update public.reports set resolved_at = coalesce(resolved_at, now())
   where id = p_report_id returning * into v_report;
  if not found then
    raise exception 'Report not found.' using errcode = 'P0002';
  end if;
  return jsonb_build_object('ok', true, 'report_id', v_report.id,
    'resolved_at', v_report.resolved_at);
end $$;

-- Active scout rooms whose moderator heartbeat is stale (> 90s) or never
-- arrived: scouts cannot be placed there until the moderator returns.
create or replace function public.admin_rooms_without_moderator()
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_service_role() then
    raise exception 'Service role only.' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'room_id', r.id, 'title', r.title, 'unit_code', r.unit_code,
             'pool', 'scout', 'created_at', r.created_at,
             'moderator_id', r.moderator_id,
             'moderator_pseudonym', mod.pseudonym,
             'moderator_connected_at', r.moderator_connected_at,
             'member_count', (select count(*)
                                from public.scout_room_members srm
                                join public.members m on m.id = srm.member_id
                               where srm.room_id = r.id and srm.left_at is null
                                 and m.pool = 'scout'))
           order by r.created_at)
      from public.scout_rooms r
      join public.members mod on mod.id = r.moderator_id
     where r.active
       and (r.moderator_connected_at is null
            or r.moderator_connected_at <= now() - interval '90 seconds')),
    '[]'::jsonb);
end $$;

-- Jamboree mode toggle (Rover Connect, retained).
create or replace function public.admin_set_event_mode(
  p_enabled boolean, p_event_tag text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_cfg public.app_config;
begin
  if not public.is_service_role() then
    raise exception 'Service role only.' using errcode = '42501';
  end if;
  update public.app_config set
    jamboree_mode = coalesce(p_enabled, false),
    event_tag = nullif(trim(coalesce(p_event_tag, '')), ''),
    updated_at = now()
   where id
   returning * into v_cfg;
  return jsonb_build_object('jamboree_mode', v_cfg.jamboree_mode,
    'event_tag', v_cfg.event_tag, 'updated_at', v_cfg.updated_at);
end $$;

revoke all on function public.admin_list_reports(text) from public, anon, authenticated;
revoke all on function public.admin_daily_report_counts(integer) from public, anon, authenticated;
revoke all on function public.admin_add_strike(uuid, boolean) from public, anon, authenticated;
revoke all on function public.admin_resolve_report(uuid) from public, anon, authenticated;
revoke all on function public.admin_rooms_without_moderator() from public, anon, authenticated;
revoke all on function public.admin_set_event_mode(boolean, text) from public, anon, authenticated;
revoke all on function public.refresh_unit_leaderboard() from public, anon, authenticated;
grant execute on function public.admin_list_reports(text) to service_role;
grant execute on function public.admin_daily_report_counts(integer) to service_role;
grant execute on function public.admin_add_strike(uuid, boolean) to service_role;
grant execute on function public.admin_resolve_report(uuid) to service_role;
grant execute on function public.admin_rooms_without_moderator() to service_role;
grant execute on function public.admin_set_event_mode(boolean, text) to service_role;
grant execute on function public.refresh_unit_leaderboard() to service_role;

-- ============================================================================
-- Seed icebreakers (both pools; admins can replace via SQL/service_role).
-- ============================================================================
insert into public.icebreakers (pool, text, active_from, active_to)
select v.pool, v.text, current_date - 30, current_date + 365
from (values
  ('rover', 'What was your best campfire moment?'),
  ('rover', 'Mountains, forest, or sea — where would you camp next?'),
  ('rover', 'One item you never hike without?'),
  ('rover', 'Best night-sky memory from a Scout trip?'),
  ('rover', 'What skill did Scouting teach you that you use every week?'),
  ('rover', 'Describe your unit''s favourite tradition.'),
  ('rover', 'If you could visit any Jamboree in the world, where and why?'),
  ('rover', 'What is the strangest food you have cooked outdoors?'),
  ('rover', 'Sunrise hike or midnight campfire — which wins?'),
  ('rover', 'What badge are you proudest of, and why?'),
  ('rover', 'Tell me about a leader who inspired you.'),
  ('rover', 'What does service mean in your unit?'),
  ('scout', 'What is your favourite camp game?'),
  ('scout', 'If you could build any treehouse, what would be inside?'),
  ('scout', 'What is the coolest animal you have seen outdoors?'),
  ('scout', 'Which knot do you use the most?'),
  ('scout', 'What snack would you take on every hike?'),
  ('scout', 'Mountains, forest, or beach — where is your dream camp?'),
  ('scout', 'What is the funniest thing that happened at camp?'),
  ('scout', 'If your patrol had a mascot, what would it be?'),
  ('scout', 'What song does your unit sing around the campfire?'),
  ('scout', 'What is one thing you learned at Scouts that helps at school?'),
  ('scout', 'Stars or sunrise — which do you like watching more?'),
  ('scout', 'What badge do you want to earn next?')
) as v(pool, text)
on conflict (pool, text) do nothing;

-- ============================================================================
-- Realtime: state changes only (matches, scout room roster, friend
-- requests), RLS-filtered per member. No messages table exists to publish.
-- ============================================================================
alter table public.matches replica identity full;
alter table public.scout_room_members replica identity full;
alter table public.friend_requests replica identity full;
do $$ begin
  alter publication supabase_realtime add table public.matches;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.scout_room_members;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.friend_requests;
exception when duplicate_object then null; end $$;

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

-- ===== Moderator/admin completion migration (20261226_moderator_admin.sql) =====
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
