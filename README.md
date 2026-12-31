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

> **Honest status (2026-12-26): Rover chat live, report/admin + Scout
> moderator activation pending secrets/migration.**
> Live: https://scout-connect.pages.dev (200), Supabase project
> `uoslsgcjnagelyshhkaa` with schema + direct Rover entry applied,
> two-client matching API test PASS, Turnstile widget + Worker
> https://scout-connect-api.rubo.workers.dev deployed (invalid token = 403).
> Code-complete but **not yet activated**: moderator room UI/heartbeat,
> admin moderator management, and report/admin — these need (1) migration
> `supabase/migrations/20261226_moderator_admin.sql` run in Supabase SQL
> Editor, (2) real `SUPABASE_SERVICE_ROLE_KEY` + fresh `ADMIN_KEY` set as
> Worker secrets (never in git/chat/frontend), (3) Worker redeploy, and
> (4) frontend rebuild/redeploy with the public env vars below. Until then
> `GET /api/health` on the Worker reports which secrets are missing
> (booleans only), and report/admin fail closed with 503. Scout (under-18)
> direct entry stays closed until leader verification + a live flagged
> moderator are in place.

## Age-separated architecture (non-negotiable)

| | Rover pool (18–25) | Scout pool (under 18) |
|---|---|---|
| Entry | Invite code + 18+ confirmation + terms | Troop-leader roster code only, guardian/leader notice, no open signup |
| Chat | 1:1 anonymous random, 12-min timer | Supervised group icebreaker room (5–10 Scouts) |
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
src/components/ScoutRoom.tsx moderated group room + moderator open/heartbeat/close
src/components/Admin.tsx     /admin — reports, strikes, moderators, rooms, Jamboree
src/components/Turnstile.tsx
src/lib/                     device token, Supabase client
supabase/schema.sql          full schema: tables, RLS, RPCs, triggers, seeds
worker/src/index.ts          API Worker (secrets server-side only)
worker/wrangler.toml         cron: weekly leaderboard refresh
```

## Deploy

1. **Supabase**: project `uoslsgcjnagelyshhkaa` exists; schema + direct
   entry applied. Run `supabase/migrations/20261226_moderator_admin.sql`
   in the SQL Editor (raw: https://raw.githubusercontent.com/nonamevirus8/scout-connect/main/supabase/migrations/20261226_moderator_admin.sql).
   Flag adult moderators from `/admin` (Moderators section) once secrets
   are set — never by hand-editing flags for unverified people.
2. **Turnstile**: create a free widget; note site key + secret key.
3. **Worker secrets** (dashboard or `wrangler secret put`, never in
   git/chat/frontend): `SUPABASE_SERVICE_ROLE_KEY` (Supabase Settings →
   API → service_role), a freshly generated `ADMIN_KEY` (store it in the
   secure vault; the earlier local copy was lost), `TURNSTILE_SECRET_KEY`
   (already set). Redeploy the Worker, then check
   `GET https://scout-connect-api.rubo.workers.dev/api/health` —
   `report_admin_ready` must be `true`.
4. **Pages rebuild** with public env only:
   `VITE_SUPABASE_URL=https://uoslsgcjnagelyshhkaa.supabase.co`,
   `VITE_SUPABASE_ANON_KEY=<anon/publishable key>`,
   `VITE_TURNSTILE_SITE_KEY=0x4AAAAAAHBemeMx0bAC_lcD`,
   `VITE_API_URL=https://scout-connect-api.rubo.workers.dev`,
   then redeploy `dist` to Pages project `scout-connect`.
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
