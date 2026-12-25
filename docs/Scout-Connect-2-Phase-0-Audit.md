# Scout Connect 2.0 — Phase 0 Audit Report

**Date:** 26 December 2026 (Asia/Dhaka)  
**Scope:** Phase 0 only — repository, schema, Worker, environment, deployment audit. **No application code was rewritten in this phase.**  
**Repository:** https://github.com/nonamevirus8/scout-connect  
**Live frontend checked:** https://scout-connect.pages.dev (HTTP 200; `/admin` HTTP 200 via SPA fallback)  
**Design direction for 2.0:** A — Premium Minimal  
**Overall verdict:** Strong safety-minded foundation in the database design, but **not production-ready and not yet a working end-to-end chat product**. The single most important finding is a break between the current direct-to-chat frontend and the invite-verified backend: the UI no longer calls `ensure_member()`, so a new visitor is never created as a verified member, and queue/room RPCs that require a member will fail. Scout Circle (under-18) must stay disabled until safeguarding controls are operational and reviewed.

---

## 1. Executive summary

### What exists today (verified by inspection)

- React 19 + Vite 6 + TypeScript single-page app (no router library; view state in `App.tsx`, `/admin` switched in `main.tsx` by pathname).
- Supabase JS client with anon key + `x-device-token` header identity; no Supabase Auth accounts.
- A large, re-runnable Postgres schema (`supabase/schema.sql`, 2,019 lines): 14 tables, RLS on every table, guard triggers, SECURITY DEFINER RPCs, admin RPCs restricted to `service_role`, seeded icebreakers, Realtime publication for `matches`, `scout_room_members`, `friend_requests`.
- A Cloudflare Worker (`worker/src/index.ts`, 455 lines) for Turnstile verification, report intake, admin API, and a weekly leaderboard cron.
- Cloudflare Pages deployment live; the live bundle contains the Supabase project URL (project ref `uoslsgcjnagelyshhkaa`) but **no Worker URL** (`workers.dev` absent) and still contains the support-email placeholder text.
- Schema was reported run successfully in Supabase on 25 Dec 2026 (14 tables / 48 functions / 21 policies verified in the SQL editor at that time). This audit did not re-query the live database; live DB state must be re-verified before Phase 6 migrations.
- Local build passes: `npm run build` (tsc + vite) succeeded during this audit.

### Critical blockers (must fix before any public pilot)

1. **Entry flow is disconnected from verification.** `App.tsx:startChatting()` creates a local profile (auto pseudonym, hardcoded country `BD`, unit `DIRECT`) and goes straight to the lobby without calling `ensure_member()`. The database requires a verified member row for `find_match()` / `join_scout_room()` (`require_member()`), so new users cannot actually match or join. The README/FAQ still promise invite/roster-only entry — the UI and the docs now contradict each other.
2. **Turnstile + Worker are not connected in production.** No `VITE_API_URL` / `VITE_TURNSTILE_SITE_KEY` in the live bundle; queue, room join, reports, and admin all hard-block without them (by design — the check is not skipped). `worker/wrangler.toml` still has empty `SUPABASE_URL` and `ALLOWED_ORIGIN`.
3. **Realtime broadcast channels are unauthenticated.** Chat uses public Supabase broadcast channels named `match:<id>` and `room:<id>` with no private-channel authorization. Anyone who learns/guesses a match or room UUID and has the public anon key can subscribe and inject messages, typing, nickname, reaction, and "ended" events. UUIDs are hard to guess, but IDs leak via reports/admin screens/URLs in future features, and there is no per-message sender authorization, rate limit, or payload schema enforcement server-side.
4. **No moderator experience exists.** The schema supports moderator heartbeat and room creation, but there is no moderator UI to create a room, send heartbeat, pause/mute/remove/close, or see reports in-room. Without a heartbeat sender, `join_scout_room()` can never place a Scout (it requires heartbeat < 90s), so Scout rooms are currently unusable even if entry worked.
5. **Admin is a single shared key, no roles/audit.** One `ADMIN_KEY` grants everything; no Super/Safety/Moderator/Support roles, no MFA/re-auth, no audit log table, no reason capture on strike/resolve.
6. **No tests, no CI.** Zero test files, no `.github/` workflows. Every safety claim is currently unverified by automated tests.
7. **Support contact is a placeholder** (`[support email placeholder]` in FAQ, contact, privacy, banned screen). There is no working appeal/deletion/incident contact path.
8. **README is stale** — it says "NOT live / no Supabase project / no Pages deployment", which is no longer true. Documentation drift is itself a risk for the next implementer.

### Recommendation

Proceed phase-by-phase as specified. Phase 1 (UX flows + design system) and Phase 2 (public website) are safe to start. **Do not enable Scout Circle for real under-18 users** until Phase 4 safeguarding gates pass. Rover pilot should wait until entry verification, Worker/Turnstile, private realtime authorization, and the Phase 7 test suite pass on staging.

---

## 2. Existing project audit

### 2.1 Stack and structure (actual, from code)

| Area | Actual state |
|---|---|
| Framework | React 19.1, Vite 6.3, TypeScript 5.8, `@supabase/supabase-js` 2.121. Only 3 runtime dependencies — good for $0 budget. |
| Routing | None. `main.tsx` renders `<Admin/>` if pathname is `/admin`, else `<App/>`. Inside App: view state `home / rover / scout / banned`; info pages are modals, not routes. |
| Files | `src/App.tsx` (464 lines), `components/RoverChat.tsx` (661), `ScoutRoom.tsx` (287), `Admin.tsx` (236), `Turnstile.tsx` (75), `lib/supabase.ts` (197), `lib/deviceToken.ts` (21), `styles.css` (413, single global stylesheet, two design generations layered). |
| Identity | Random UUID `device_token` in localStorage, sent as `x-device-token` header on Supabase requests. No accounts, passwords, email, real name, or birthdate anywhere. Clearing storage = new identity (ban evasion is trivial — see risks). |
| Backend | Supabase Postgres + RLS + RPCs; Realtime broadcast (messages never stored) + postgres_changes for match detection; Cloudflare Worker for privileged actions. |
| Deployment | Cloudflare Pages (direct upload, SPA `_redirects /* /index.html 200`), GitHub public repo `nonamevirus8/scout-connect`. No CI/CD pipeline; deploys are manual rebuild + upload. Vite env vars are baked at build time. |
| Env vars | Frontend: `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, `VITE_TURNSTILE_SITE_KEY`, `VITE_API_URL`. Worker vars: `SUPABASE_URL`, `ALLOWED_ORIGIN`; secrets: `SUPABASE_SERVICE_ROLE_KEY`, `TURNSTILE_SECRET_KEY`, `ADMIN_KEY`. `.env.example` correctly warns never to put secrets in `VITE_*`. No secrets found in frontend source. |
| Worker config | `wrangler.toml`: name `scout-connect-api`, compat date 2025-01-01, weekly cron Mon 00:05 UTC, observability on. `SUPABASE_URL`/`ALLOWED_ORIGIN` empty — Worker not production-configured. Empty `ALLOWED_ORIGIN` means CORS `*` (dev only). |

### 2.2 Database audit (`supabase/schema.sql`)

**Tables (14):** `members`, `invite_codes`, `queue`, `matches`, `scout_rooms`, `scout_room_members`, `friend_requests`, `reports`, `blocks`, `streak_counters`, `match_streak_credits`, `icebreakers`, `unit_leaderboard_weekly`, `app_config`.

**Strengths to preserve:**

- Pool separation enforced in DB, not just UI: Scout constraint requires `verified_by` leader; moderator must be Rover pool; queue/match/friend guard triggers reject Scouts; room-member guard rejects Rovers except the room moderator; capacity cap 8 Scouts; `scout_rooms.moderator_id NOT NULL`; `join_scout_room()` only assigns rooms with moderator heartbeat < 90s and never creates a room.
- Atomic matching: `find_match()` uses `FOR UPDATE SKIP LOCKED`, one-active-match unique indexes + guard trigger, block checks both directions, country/event filters both sides, stale queue cleanup, idempotent return of existing active match (safe reconnect/polling).
- RLS enabled on all 14 tables with column-level grants (e.g. members cannot read `device_token`; invite code hashes have zero client access; reports are insert-only, never readable back; streak credits server-only).
- Admin RPCs are `service_role`-only (revoked from anon/authenticated **and** guarded by `is_service_role()`), reached only via Worker behind admin key.
- Invite codes stored as SHA-256 hashes, pool-bound, expiry + max-uses, Scout codes must carry `leader_id`.
- Reports: exactly one context (match XOR room), reporter ≠ reported, 10/day cap in guard trigger, one open report per reporter/context unique indexes.
- 3-strike ban is server-side and cascading: queue removed, active matches ended, removed from rooms, moderated rooms deactivated.
- Friend flow: 5-minute rule enforced in RPC, decline is final per match, mutual consent converts match to persistent `friended` room.
- Messages are never stored — no messages table exists. Privacy-positive, but see safeguarding evidence trade-off in §5.

**Weaknesses / gaps:**

- **No server-authoritative session expiry.** The 12-minute timer is client-side (`CHAT_SECONDS` in RoverChat, computed from `started_at`). A modified client can keep broadcasting after expiry; `find_match()` returns an "active" match forever until someone calls `end_match()`. No `expires_at` column, no expiry job.
- **No audit log, security-event, rate-limit, feature-flag, admin-role, moderator-assignment, or deletion-request tables.** `app_config` only holds Jamboree mode.
- **No messages/metadata retention model** — by design nothing is stored, so there is no evidence trail for serious incidents beyond the report note. This needs an explicit safeguarding decision (see §5), not an accident.
- `ensure_member()` does not re-validate invite for returning devices (documented, prevents lockout) — but combined with localStorage identity, a banned user returns as a brand-new member with a fresh token; strikes/bans are per-device, not per-person.
- `public_stats()` exposes online counts to anon — honest counters, but small numbers can deanonymize ("1 Scout online" + known unit). Consider thresholds/rounding in 2.0.
- `unit_leaderboard()` before entry returns **all pools** (pool unknown) — minor cross-pool information leak of unit activity; also leaderboard gamification for under-18s needs safeguarding review.
- Schema is one 2,019-line re-runnable file, not versioned migrations. No migration history, no rollback scripts, drift risk between repo file and live DB (the live run reportedly included small compatibility wrappers — repo and live may already differ).
- Compatibility wrappers (`send_friend_request`, `friend_status`, no-arg `daily_icebreaker`) widen the API surface; each needs tests or removal.

### 2.3 Frontend audit

**Strengths:** honest "backend not connected" state, counters show `—` instead of fake numbers, AI Standby honestly labelled scripted prompts, semantic landmarks/labels, `aria-live` message regions, 44px touch targets, visible focus, reduced-motion handling for spinner, light/dark themes, mobile breakpoints.

**Weaknesses:**

- Entry bypass (critical, §1). Also hardcoded `country: 'BD'` and `unit_code: 'DIRECT'` for every direct entrant — country matching, leaderboard, and stats would be wrong.
- No routes/pages: About/Safety/FAQ/Contact/Privacy are modals (not linkable, not indexable, poor for trust/legal pages). No How It Works, Community Guidelines, Terms, or Status page. Terms content is not a standalone page.
- Design tokens are the old mockup palette (`#176B45` etc.), not Premium Minimal; `styles.css` layers a second "mockup replication" section overriding the first — duplicated/conflicting rules to consolidate.
- Chat payloads are trusted: incoming broadcast text/nickname/pseudonym rendered without length/schema validation on receipt (React escapes HTML, so XSS via text is mitigated, but oversized/spam payloads are not).
- No message rate limiting, no send-failure/reconnect UX beyond polling friend status every 5s; typing/reaction/nickname events unauthenticated.
- Scout block is device-local hide only (not persistent `blocks` table); Rover block persists via `end_match(p_block)` but there is no block list/unblock UI.
- Moderator presence in ScoutRoom is inferred from client-claimed presence `role` metadata — any client can claim `role: 'moderator'` in presence and the UI will show "🛡 Moderator present". This is a safeguarding-critical false-assurance bug pattern.
- Admin UI: key in memory only (good), but no session timeout, no role separation, strike/resolve without reason, no queue/session/room/member management beyond reports + Jamboree toggle.
- No PWA manifest/service worker, no offline state, no error boundary, no analytics/monitoring, no i18n (English only; hero says "across Bangladesh" while spec is broader — copy decision needed).

### 2.4 Worker audit

**Strengths:** secrets server-side only; constant-time admin-key comparison (SHA-256 digest compare); 16KB body cap; category allow-list; reporter identity derived from device token, never trusted from body; pool/context validation for reports; CORS echoes only exact allowed origin when configured; Turnstile verified server-side with remote IP.

**Weaknesses:** no rate limiting (report/turnstile/admin endpoints), no admin audit logging, no request IDs/security headers on responses, error messages pass through upstream RPC messages (information disclosure, low severity), single shared admin key, no MFA, cron only refreshes leaderboard (no expiry/retention jobs), `ALLOWED_ORIGIN` empty = wildcard CORS until configured.

### 2.5 Deployment audit

- Pages live (200), `/admin` 200, GitHub repo public (200). Live bundle has Supabase URL/anon key baked in; Worker/Turnstile absent; support placeholder present.
- Response headers observed: `referrer-policy: strict-origin-when-cross-origin`, `x-content-type-options: nosniff`. **Missing:** Content-Security-Policy, `X-Frame-Options`/`frame-ancestors`, `Strict-Transport-Security` (Cloudflare may add at edge in some configs — not observed), `Permissions-Policy`.
- No staging environment, no preview-per-PR, no CI checks, no backup/rollback procedure documented, no DB backup verification. Manual direct-upload deploys only.
- README deployment steps are broadly correct but status section is stale.

---

## 3. Current feature inventory

Status key: **Live** = deployed and usable · **Built** = code exists, not connected/tested end-to-end · **Partial** · **Missing**

| Feature | Status | Notes |
|---|---|---|
| Homepage hero + Scout/Rover/Any card | Live | "Any" = own pool only, explained in UI. |
| Honest counters (friends today / online) | Partial | RPC exists; shows real or `—`. Small-number privacy review needed. |
| Dark mode | Live | Persisted theme, pre-paint script. 2.0: light first, dark after. |
| FAQ / About / Safety / Contact / Privacy | Partial | Modals only; contact is placeholder; no Terms/Guidelines/How-It-Works pages. |
| Direct-to-lobby entry (no form) | Live but broken | Bypasses `ensure_member()`; new users never become verified members. |
| Invite/roster entry (backend) | Built | `ensure_member()` + hashed codes; no UI calls it now; no code-minting admin UI. |
| Rover queue + atomic matching | Built | Strong RPC; blocked by entry + Turnstile/Worker absence. |
| Rover 1:1 realtime chat | Built | Public broadcast channel; no auth/rate limit; client timer only. |
| 12-min timer / 5-min friend rule | Partial | Friend rule server-enforced; timer client-only. |
| Friend request + persistent room | Built | Mutual consent, decline final, friends list UI exists. |
| Report (Rover + Scout) | Built | Worker + DB guards; blocked without Worker/Turnstile. |
| Block | Partial | Rover persistent, no list UI; Scout local-hide only. |
| Scout moderated group room | Built (unusable) | Join RPC + room UI; no moderator UI/heartbeat sender; presence role spoofable. |
| Icebreakers (pool-tagged, daily) | Built | 24 seeded prompts. |
| Streaks / country badges / leaderboard | Built | Gamification; safeguarding review for Scout pool. |
| Jamboree event mode | Built | Admin toggle + Rover event filter. |
| Admin reports/strike/resolve | Built | Single key; no roles/audit/reason. |
| Rooms-without-moderator alert | Built | Admin list; no push/alerting, no auto-pause/close. |
| Turnstile bot check | Built, not connected | Widget + Worker verify; keys absent in prod. |
| Banned screen + appeal | Partial | Screen exists; appeal contact is placeholder. |
| Tests / CI / staging / monitoring | Missing | None. |

---

## 4. Missing-feature list (against 2.0 spec)

**Public website:** How It Works, Safety (page), Community Guidelines, Privacy (page), Terms, Contact (real), Service Status (only with real monitoring), linkable routes + SEO/meta per page.

**Rover Connect:** verified entry UX that reconciles "no hassle" with invite/age assurance; server-authoritative expiry (`expires_at` + enforcement); private realtime channels; connection-state/reconnect UX; persistent block list; report evidence options; abuse rate limits; session/device management; data deletion workflow.

**Scout Circle:** feature flag default-off; moderator console (create/open room, heartbeat, pause/mute/remove/close, in-room reports); server-verified moderator presence (never client-claimed); auto-pause on moderator disconnect + grace-period close; guardian/leader notice flow; age-assurance + moderator eligibility/training/escalation documentation; audit of moderator actions.

**Admin:** roles (Super/Safety/Moderator/Support) with least privilege, MFA/re-auth, overview/system health, active sessions, queue view, Scout rooms, moderator management, user restrictions, security events, feature flags, settings, audit logs with actor/action/target/timestamp/reason.

**Backend/security:** versioned migrations + rollback; rate-limit events; duplicate-request protection beyond current unique indexes; input schema validation on realtime payloads; security headers/CSP; retention/deletion jobs; incident-response runbook; backup/restore verification.

**Quality:** unit/integration/E2E/RLS/realtime/concurrency/timer/block-report/admin-role/responsive/accessibility/network/deployment tests; CI; staging.

---

## 5. Risk registers

### 5.1 Security risk register

| # | Risk | Severity | Evidence | Mitigation (phase) |
|---|---|---|---|---|
| S1 | Unauthenticated realtime broadcast: subscribe/inject into any match/room channel if UUID known | High | `channel('match:'+id)` / `channel('room:'+id)`, no private channel auth | Supabase private channels + Realtime Authorization RLS on `realtime.messages`; validate sender membership per message (6) |
| S2 | Entry bypass / unverified users reach lobby; docs promise invite-only | High | `startChatting()` never calls `ensure_member()` | Restore verified entry with low-friction UX; gate lobbies on member row (3) |
| S3 | Ban/strike evasion via clearing localStorage (new device token) | High | Identity = localStorage UUID only | Accept + document, or add stronger (privacy-preserving) signals; invite-code scarcity as control; rate limits (3/6) |
| S4 | Client-only 12-min timer; sessions never expire server-side | Medium | `CHAT_SECONDS` client; no `expires_at` | Server expiry column + RPC enforcement + cleanup job (6) |
| S5 | Single shared admin key, no roles/MFA/audit | High | Worker `ADMIN_KEY`; Admin UI | Role-based admin auth, MFA/re-auth, audit log (5) |
| S6 | No rate limiting on Worker/RPC/realtime (spam, queue flooding, report abuse beyond 10/day) | Medium | No limiter anywhere | Per-device/IP/action limits + `rate_limit_events` (6) |
| S7 | Presence role spoofing ("moderator present" false assurance) | High (safeguarding) | ScoutRoom trusts presence `role` | Server-verified moderator presence only (4) |
| S8 | Missing CSP/frame/HSTS headers | Medium | Observed headers only referrer + nosniff | Pages `_headers` with CSP etc. (6/7) |
| S9 | Wildcard CORS if `ALLOWED_ORIGIN` left empty | Medium | Worker corsHeaders | Set exact origin; fail closed in prod (6) |
| S10 | Small-number stats deanonymization; all-pool leaderboard pre-entry | Low | `public_stats`, `unit_leaderboard` | Thresholds/rounding; pool-scope always (2/6) |
| S11 | Schema drift: one big SQL file, live run had wrappers; no migrations/rollback | Medium | 2,019-line file; no migration dir | Baseline migration + versioned migrations (6) |
| S12 | Upstream error passthrough; no security-event logging | Low | Worker fail messages | Generic errors + structured logs (6) |
| S13 | Hardcoded country/unit for direct entrants corrupts matching/stats | Medium | `country:'BD'`, `unit_code:'DIRECT'` | Real entry data or explicit unknown handling (3) |

### 5.2 Child-safeguarding risk register (Scout Circle)

| # | Risk | Severity | Current state | Required before enablement |
|---|---|---|---|---|
| C1 | Under-18s in rooms without a real moderator | Critical | Join requires fresh heartbeat, but no moderator UI exists; presence badge spoofable | Moderator console + server-verified presence + auto-pause/close (4) |
| C2 | Adult impersonating Scout / Scout entering Rover pool | Critical | Pool bound to invite code; entry UI currently bypasses codes entirely | Leader-mediated roster entry restored; age assurance documented (4) |
| C3 | Private contact / grooming via chat, friend/DM, off-platform move | Critical | No Scout DM/friend by design (good); chat text unrestricted, no filtering/escalation | Guided topics, report/leave always visible, moderator tools, escalation path, guidelines (4) |
| C4 | No evidence trail for serious incidents (messages never stored) | High | Privacy design choice, not yet a safeguarding decision | Explicit policy: what is retained, for how long, who can access, legal review (4/6) |
| C5 | Moderator eligibility/training/vetting unknown | High | `is_moderator` flag only | Eligibility checks, training, code of conduct, removal process (4/5) |
| C6 | Guardian awareness/consent not implemented | High | Mentioned in copy only | Leader roster + guardian notice flow (4) |
| C7 | Gamification pressure (streaks/leaderboard) for minors | Medium | Streaks + unit leaderboard include Scout pool | Review/remove for Scout pool (1/4) |
| C8 | Incident response / legal compliance unclaimed and unreviewed | High | No runbook; placeholder contact | IR process, real contact, qualified legal review; no compliance claims until then (4/8) |
| C9 | Location/unit disclosure | Medium | Country + unit code shown; leaderboard by unit | Minimise display; unit codes pseudonymous (2/4) |

**Gate:** Scout Circle stays **disabled by default** (feature flag off, entry hidden) until C1–C6 controls are operational and reviewed. UI completeness alone never enables it.

---

## 6. Sitemap and page architecture (proposed 2.0)

```
/                     Homepage (hero, Rover entry, Scout Circle entry [flag-gated],
                      How It Works summary, values, safety promise, FAQ)
/how-it-works         How It Works (Rover + Scout Circle explained honestly)
/safety               Safety (pool separation, moderation, report/block, escalation)
/guidelines           Community Guidelines
/privacy              Privacy Policy
/terms                Terms
/contact              Contact (real support inbox; urgent-safety guidance)
/status               Service Status (only if real monitoring exists)
/rover                Rover Connect lobby → queue → chat (verified entry gate)
/rover/friends        Friends list / reopen rooms (Rover only)
/scout                Scout Circle lobby (disabled state until safeguarding gate)
/scout/room/:id       Supervised room (moderator + members only)
/moderator            Moderator console (server-verified role)
/admin                Admin (separate auth; sections below)
/admin/reports  /admin/rooms  /admin/moderators  /admin/restrictions
/admin/security /admin/flags  /admin/audit  /admin/settings
```

Rules: public pages are real routes (linkable/indexable); no public profiles anywhere; admin/moderator never linked from public UI; Scout routes return a clear disabled explanation while the flag is off.

## 7. User journeys (proposed)

**Rover:** Homepage → Rover entry → invite code + 18+ confirmation + guidelines acceptance (low-friction, one screen) → lobby → Turnstile → queue (cancel anytime, honest wait state, scripted standby prompts labelled) → match (server expiry shown) → chat (icebreaker, report/block/end always visible) → optional friend request after 5 min (mutual consent) → end/next → friends list reopen.

**Scout (only after gate):** Leader issues roster code + guardian notice → Scout entry with roster code → lobby shows next supervised session / waiting state → join only a room with server-verified moderator present → guided icebreaker group chat (report/leave always visible, no DM) → moderator pause/mute/remove/close as needed → room auto-pauses if moderator disconnects, closes after grace period.

**Moderator:** Verified login/role → console → create/open room → heartbeat presence → monitor, act on reports, pause/mute/remove/close → every action audited.

**Admin/Safety:** Role login + MFA/re-auth for sensitive actions → reports queue by pool/severity → strike/restrict/resolve with reason → audit log review → feature-flag control (incl. Scout Circle kill switch).

**Abuse/incident:** Report in-context → immediate block/leave → safety queue triage → restriction/ban → appeal via real contact → incident escalation per runbook.

## 8. Design token specification — Premium Minimal

| Token | Value | Use |
|---|---|---|
| `--color-primary` | `#173D2B` | Primary actions, brand |
| `--color-bg` | `#F6F7F2` | Warm ivory page background |
| `--color-surface` | `#FFFFFF` | Cards, sheets |
| `--color-sage` | `#DCE9DE` | Secondary surfaces, highlights |
| `--color-gold` | `#C69B54` | Muted accent (sparingly; check contrast — not for small text on white) |
| `--color-text` | `#1C2921` | Deep charcoal text |
| `--color-text-muted` | `#68756B` | Secondary text (verify ≥4.5:1 on bg/surface) |
| `--color-border` | `#E4E9E2` | Soft borders/dividers |

Typography: Inter (self-hosted or system stack to keep $0/no external dependency), clear scale (e.g. 32/24/20/16/14), 1.5 body line-height. Spacing: 8px base (4/8/12/16/24/32/48/64). Radius: cards 18px, controls 12px, pills full. Shadows: one subtle elevation token only. No excessive gradients/glow/glassmorphism/decorative animation; `prefers-reduced-motion` respected. Focus: visible 2–3px ring with offset. Touch targets ≥44px. Light mode first; dark mode only after light theme is complete and contrast-tested. Components to build once and reuse: Button, Card, Pill/segmented control, TextField, Checkbox, Notice (info/success/error), Modal/Sheet, ChatBubble, TimerPill, ParticipantRow, EmptyState, Skeleton/loading, Header, Footer.

## 9. File-by-file implementation plan

**Preserve:** schema safety model, Worker report validation, honest-counters principle, no-profile rule, $0 stack. **Backup first:** create Git tag/branch `pre-2.0` before Phase 1 edits (not done in Phase 0 — first step of implementation).

| File | Phase | Plan |
|---|---|---|
| `README.md` | 0/8 | Fix stale status now in docs; full rewrite at pilot (deploy, rollback, env). |
| `docs/*` (this audit) | 0 | Audit, risk registers, plans. Keep updated per phase. |
| `index.html` | 2 | Meta/OG per route strategy, theme-color to `#173D2B`, font loading decision. |
| `src/main.tsx` | 2 | Introduce lightweight routing (or router lib if justified); route guards for admin/moderator/scout-flag. |
| `src/App.tsx` | 2/3 | Split into pages/components; restore verified entry; remove hardcoded BD/DIRECT. |
| `src/styles.css` | 1/2 | Replace layered styles with token-based design system; delete mockup-override layer. |
| `src/components/RoverChat.tsx` | 3 | Private channel, server expiry display, reconnect states, payload validation, block list. |
| `src/components/ScoutRoom.tsx` | 4 | Flag-gated; server-verified moderator presence; report/leave prominence; no client role trust. |
| `src/components/Admin.tsx` | 5 | Role-based sections, audit, flags, restrictions, moderator management. |
| `src/components/Turnstile.tsx` | 3 | Keep; add error/retry states; ensure keys configured per environment. |
| `src/lib/supabase.ts` | 3/6 | Typed RPC contracts; remove tolerant-parsing guesswork as contracts firm up. |
| `src/lib/deviceToken.ts` | 3/6 | Keep with documented limits; consider rotation/revocation. |
| New: `src/pages/*`, `src/components/ui/*` | 1/2 | Public pages + reusable Premium Minimal components. |
| New: `src/components/ModeratorConsole.tsx` | 4 | Room lifecycle + heartbeat + moderation actions. |
| `supabase/schema.sql` | 6 | Freeze as baseline; move to `supabase/migrations/*` versioned files. |
| `worker/src/index.ts` | 5/6 | Admin roles/audit, rate limits, headers, generic errors, expiry/retention cron. |
| `worker/wrangler.toml` | 6/8 | Real vars per environment; secrets via wrangler; staging Worker. |
| `public/_redirects`, new `public/_headers` | 2/6 | SPA fallback per route strategy; CSP/security headers. |
| New: `tests/*`, `.github/workflows/*` | 7 | Test suites + CI (build, test, RLS checks). |
| `.env.example` | 6 | Add staging/prod guidance, feature-flag vars. |

## 10. Database migration plan

1. **Baseline:** snapshot live DB schema (dump) and reconcile with repo `schema.sql` (including live compatibility wrappers); commit as `migrations/0001_baseline.sql`. Verify RLS/policies/functions match the 25 Dec verification (14 tables etc.).
2. **Additive migrations only** (each with rollback note): `feature_flags` (scout_circle default off), `admin_users`/`admin_roles`, `audit_logs`, `security_events`, `rate_limit_events`, `moderator_assignments`, `deletion_requests`; `matches.expires_at`; room state (`paused_at`, `closed_at`, grace handling); report severity/assignee/resolution reason.
3. **Realtime authorization:** private channels + policies on `realtime.messages` tying channel topic to match/room membership.
4. **Expiry/retention jobs:** expire active matches, stale queue/room cleanup, report/audit retention per policy, deletion workflow execution.
5. **Backfill carefully:** existing members keep pool/verification; no pool switching; test on staging copy first.
6. **Rollback:** every migration ships with a down script or documented restore-from-backup step; verify backup restore before production migration.

## 11. Testing and acceptance plan

| Suite | Key acceptance tests |
|---|---|
| Unit | Token/design components, payload validators, timer formatting, category mapping. |
| Integration | Entry (invite valid/expired/used/wrong-pool), queue→match→end, friend flow, report→strike→ban. |
| E2E | Rover happy path on mobile+desktop; Scout disabled-state; admin report handling. |
| RLS | Scout cannot queue/match/friend/read Rover data; Rover cannot join Scout room (except moderator); reports unreadable by clients; invite hashes inaccessible. |
| Realtime auth | Non-participant cannot subscribe/inject to match/room channel; room-ID substitution fails; cross-origin rejected. |
| Matching concurrency | Parallel `find_match` — no double-match, no self-match, one active session, blocks respected. |
| Timer | Server expiry enforced against modified client; friend conversion cancels expiry correctly. |
| Block/report | Persistence across sessions; Scout block server-side; 10/day cap; duplicate protection. |
| Admin roles | Least privilege per role; MFA/re-auth on sensitive actions; audit rows written with reason. |
| Responsive/a11y | 360px–desktop, keyboard-only, screen reader labels, contrast, reduced motion. |
| Network | Disconnect/reconnect mid-queue/chat/room; moderator disconnect → pause → grace close. |
| Deployment | Staging deploy, migration up/down, rollback rehearsal, header checks. |

**Gate rule:** a feature is complete only when its acceptance tests pass; Scout Circle additionally requires the safeguarding gate (§5.2).

## 12. Implementation order and next step

Phase 0 (this audit) → Phase 1 UX/design system → Phase 2 public website → Phase 3 Rover → Phase 4 Scout Circle (gated) → Phase 5 admin → Phase 6 DB/RLS/Realtime/Worker hardening → Phase 7 security/a11y/QA → Phase 8 staging/pilot/production checklist. Do not skip phases; do not activate under-18 features because UI exists.

**Immediate next actions (before Phase 1 code):** (1) tag `pre-2.0` backup; (2) decide entry UX that reconciles low friction with invite/age assurance; (3) provide real support email; (4) confirm Scout Circle remains off until gate; (5) approve Premium Minimal tokens.

---

*Audit method: full read of frontend, Worker, schema, config, README; local production build; live HTTP checks of Pages/GitHub and bundle content checks (no secrets exposed). Live database was not re-queried in this phase; DB findings are from `schema.sql` plus the recorded 25 Dec 2026 verification. No application code was changed.*
