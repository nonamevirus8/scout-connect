# Scout Connect

**Two Strangers. One Scout Connection.**

Verified-community anonymous chat with two completely separate, age-separated
pools — evolved from the previous **Rover Connect** project (all Rover features
kept: device-token identity, atomic matching, timed chat, friend rooms,
streaks/country badges, unit leaderboard, Jamboree Mode, reports/admin/ban,
Turnstile). Design replicates the approved mockup (`Scout_Connect.pdf`):
header counters/FAQ/Dark mode, hero, Scout/Rover/Any matching card, AI Standby
+ Become Friends cards, footer; chat screen with timer pill, icebreaker pill,
bubbles, reactions, Next Stranger/End Chat/Report/Block.

> **Honest status: NOT live.** No Supabase project, Cloudflare Pages deployment,
> Worker, or Turnstile keys are connected yet. The frontend builds and shows an
> honest "backend not connected" notice (counters `—`, entry/chat disabled)
> until the env vars below are set. SQL was written and reviewed but not yet
> executed against a live Supabase project — run the RLS test pass after applying.

## Age-separated architecture (non-negotiable)

| | Rover pool (18–25) | Scout pool (under 18) |
|---|---|---|
| Entry | Invite code + 18+ confirmation + terms | Troop-leader roster code only, guardian/leader notice, no open signup |
| Chat | 1:1 anonymous random, 12-min timer | Supervised group icebreaker room (4–8 Scouts) |
| Moderator | — | Verified adult leader required in every room, always |
| Friends/DM | Friend request after 5 min, persistent room | None in v1, no 1:1 side-channel |

"Any" in the UI means *anywhere within my own pool* — never across pools.
Pool isolation is enforced in Postgres RLS + RPC checks, not just the UI:
a Scout member cannot queue/match/friend; a Rover cannot join a Scout room
(except the flagged adult moderator of that room). `scout_rooms.moderator_id`
is `NOT NULL`, a trigger requires the moderator to be `is_moderator` and in the
Rover (adult) pool, room capacity is capped at 8, and `join_scout_room()` only
assigns rooms whose moderator heartbeat is fresh — it never creates a room.

## Stack ($0 budget, no paid APIs)

React + Vite + TypeScript · Supabase (Postgres, RLS, Realtime broadcast —
chat messages are **never stored**) · Cloudflare Pages (frontend) +
Cloudflare Workers (Turnstile verification, report intake, admin API,
weekly leaderboard cron) · Cloudflare Turnstile (free).

Identity: random `device_token` UUID in localStorage, sent as `x-device-token`
header; RLS resolves it to the member. No login, no real name, no birthdate,
no contact details anywhere — pseudonym + country + unit code only.

## Layout

```
src/App.tsx                  homepage (mockup), entry flows, lobbies, friends, leaderboard
src/components/RoverChat.tsx 1:1 timed chat, friend request, report/block
src/components/ScoutRoom.tsx moderated group room
src/components/Admin.tsx     /admin — reports by pool, strikes, rooms w/o moderator, Jamboree
src/components/Turnstile.tsx
src/lib/                     device token, Supabase client
supabase/schema.sql          full schema: tables, RLS, RPCs, triggers, seeds
worker/src/index.ts          API Worker (secrets server-side only)
worker/wrangler.toml         cron: weekly leaderboard refresh
```

## Deploy

1. **Supabase** (free tier): create project → SQL Editor → run
   `supabase/schema.sql`. Create invite/roster codes by inserting hashed codes
   into `invite_codes` (sha256 hex of the code; Scout codes must carry the
   troop leader's member id as `leader_id`). Flag adult leaders:
   `update members set is_moderator = true where id = '…';` and create their
   `scout_rooms` rows.
2. **Turnstile**: create a free widget; note site key + secret key.
3. **Worker**: set `SUPABASE_URL` + `ALLOWED_ORIGIN` in `worker/wrangler.toml`,
   then secrets (never in git/frontend):
   `wrangler secret put SUPABASE_SERVICE_ROLE_KEY`, `TURNSTILE_SECRET_KEY`,
   `ADMIN_KEY`. Deploy: `cd worker && wrangler deploy`.
4. **Pages**: build `npm run build`, output `dist`, SPA fallback for `/admin`.
   Env: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` (anon only),
   `VITE_TURNSTILE_SITE_KEY`, `VITE_API_URL` (Worker URL). Redeploy after
   setting env — Vite bakes them in at build time.
5. Replace `[support email placeholder]` in the terms/banned screens.

## Safety systems

- Turnstile before queue/room join and before report submission (verified
  server-side in the Worker; failure = clear retry message).
- Reports: insert-only for members (never readable back), max 10/day per
  device token, category + note; Scout-room reports visible to the moderator.
- 3 strikes → `banned_at` set server-side; banned tokens rejected by RLS/RPC
  for queue, rooms, and chat. Banned screen shows member id for appeal.
- Admin panel (separate `/admin`, `ADMIN_KEY` checked in the Worker,
  service-role RPCs revoked from anon): unresolved reports by pool, strike /
  resolve actions, daily counts by category, live list of Scout rooms with no
  moderator connected (must always be empty), Jamboree Mode toggle.

## Local dev

```sh
npm install
npm run dev     # backend notice shows until .env is filled (see .env.example)
npm run build   # tsc + vite
```
