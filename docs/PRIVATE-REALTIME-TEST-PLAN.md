# Private realtime + service secret plan (2026-12-31)
Health: service_role_key:false, report_admin_ready:false, turnstile/admin/ai true.
Anonymous sign-ins ON, migrations A-D done, E corrected running.
Build VITE_REALTIME_PRIVATE=true PASS (index-CYCB9u8r.js 89.97kB).
## Secret (browser/dashboard only, never chat/git)
Supabase Settings>API service_role -> Cloudflare Worker scout-connect-api-staging secret SUPABASE_SERVICE_ROLE_KEY (+circle if needed) -> health service_role_key:true, report_admin_ready:true.
## Test after E+secret
Deploy preview with flag true (check-missing, verify bundle size). Two sessions match, anonymous sign-in + link_auth_user, private channel match:<id>: participant send/receive PASS; third non-participant denied; banned/held denied. Only then keep flag on staging. No production.

## Result 2026-12-31 22:33 Dhaka (no service secret needed)
- Build VITE_REALTIME_PRIVATE=true PASS, bundle index-CYCB9u8r.js 89.97kB; unit tests ALL PASS.
- Live 3-session: entry+anonymous sign-in+link_auth_user linked x3; A/B matched.
- Private channel match:<id>: A SUBSCRIBED, B SUBSCRIBED, A send ok, B RECEIVED.
- Non-participant C: CHANNEL_ERROR Unauthorized (denied) PASS.
- Banned/held denied: NOT TESTED (needs admin/secret to set banned/hold).
- Preview build ready in dist/; staging branch NOT flipped to flag-on yet pending banned/held test + owner ok. Production untouched.

## Banned/held test prepared 2026-12-31 22:42 Dhaka
- Health now: service_role_key:true, report_admin_ready:true (secret set on staging Worker).
- Script: tests/banned-held-realtime.mjs — creates 2 throwaway members, matches,
  baseline private subscribe SUBSCRIBED, sets banned_at -> subscribe must be
  denied, clears ban + sets hold_at -> denied, clears both -> SUBSCRIBED again;
  cleanup always restores banned_at/hold_at=null. Key from env only, never printed.
- Verified: node --check PASS; --check reports url/anon present, env secret absent;
  run without secret exits 2 with BLOCKER (no writes made).
- BLOCKER to run: secret value is on the Worker (write-only) but not in this
  agent's environment. Run with SUPABASE_SERVICE_ROLE_KEY injected securely
  (not chat/git), or toggle banned_at/hold_at via Supabase SQL Editor while
  the script's subscribe steps run. Do not flip staging flag-on until PASS.

## Coordinated client-denied run prepared 2026-12-31 23:13 Dhaka
- Health service_role_key:true, report_admin_ready:true; env secret still absent (--check ready_to_run:false).
- No client-only route to set DB banned_at/hold_at: /api/report needs Turnstile, admin reports list empty (0), Circle hold is DO state not DB hold_at.
- Script now supports --coordinated: baseline subscribe, prints READY_BANNED/HELD/RESTORED member_id, waits for /tmp/scout-rt-<stage>.signal while operator toggles SQL, then subscribe-checks each stage.
- Fresh coordinated smoke (3s signal timeout): A/B linked+matched, baseline_participant SUBSCRIBED, READY_BANNED printed, timeout ERROR as expected; no ban/hold was set.
- To finish: run --coordinated in background; at each READY stage run SQL update on that member_id (banned_at=now(),hold_at=null / banned_at=null,hold_at=now() / both null), then touch the stage signal file. Verdict PASS only if banned+held != SUBSCRIBED and restored == SUBSCRIBED.

## Worker-admin route 2026-12-31 23:20 Dhaka
- Found root cause: legacy service_role JWT was sent apikey-only; PostgREST
  treated admin RPCs as anon (admin/reports 500 permission denied). Worker
  now sends Bearer for eyJ keys, apikey-only for sb_secret_. Staging redeployed
  (secrets preserved via keep_bindings); health all true; admin/reports 200 [].
- Added admin-only POST /api/admin/member-restriction {member_id,banned,held}
  (x-admin-key; unauthenticated 401 verified) calling new RPC
  admin_set_member_restriction. Direct members PATCH is denied by design
  (RPC-only pattern).
- Migration supabase/migrations/20261231_admin_member_restriction.sql must be
  run once in Supabase SQL Editor (browser). Until then endpoint returns
  "Could not find function public.admin_set_member_restriction".
- After SQL: node tests/banned-held-realtime.mjs --worker-admin
  (baseline SUBSCRIBED -> banned denied -> held denied -> restored SUBSCRIBED,
  cleanup restores null). Two pre-migration runs: baseline SUBSCRIBED, then
  ERROR at set-banned; no ban/hold was set, nothing to clean.
- Production Worker untouched.
