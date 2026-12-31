# Scout Connect 2.0 Phase 1 — Audit, checklist, file plan (2026-12-30)
Baseline commit d59e2cf (local git init; workspace had no .git), tag pre-scout-connect-2.0,
branch scout-connect-2.0-phase-1. Baseline `npm run build` PASS.
GitHub main at audit: 8e07f3f (read-only check); local tree = same + public/_headers.

## Audit findings
- React19+Vite6+TS, no router: view state in App.tsx, /admin pathname in main.tsx.
- Theme: persisted, pre-paint in main.tsx, CSS vars — reuse, retoken to Premium Minimal.
- BROKEN vs 2.0 decisions: startChatting() used ensure_direct_member, hardcoded
  country=BD / unit=DIRECT, no invite. ensure_member(p_pseudonym,p_country,p_unit_code,
  p_pool,p_invite_code,p_age_confirmed) exists in schema with invalid/expired/used errors.
- Scout pill visible on home (blocked on click only) -> hide entry, block /scout route.
- RPCs preserved: public_stats, find_match, leave_queue, match_partner, end_match,
  request/respond_friend, list_friends/rooms, my_streak, unit_leaderboard, icebreaker,
  scout room + moderator + admin RPCs (Worker). No RPC contract changed, no DB touched.
- Env: VITE_SUPABASE_URL/ANON_KEY/TURNSTILE_SITE_KEY/API_URL (public only).
  Worker secrets server-side. Support email placeholder kept.
- Admin: key-in-memory, reports/moderators/config via Worker; fails closed w/o API_URL.
- No tests/CI. Reusable: RoverChat, ScoutRoom, Admin, Turnstile, lib parsers.

## Checklist / file plan
- [x] Backup branch+tag, baseline build
- [ ] src/lib/flags.ts SCOUT_CIRCLE_ENABLED=false
- [ ] src/components/ui.tsx Button Card Pill TextField Checkbox ThemeToggle Notice
      Modal/Sheet ChatBubble TimerPill ParticipantRow EmptyState Skeleton Header Footer
- [ ] styles.css Premium Minimal tokens, light/dark, 44px, focus, reduced-motion
- [ ] App.tsx routes: / how-it-works safety guidelines privacy terms contact status
      rover(invite) scout(disabled) moderator(unlinked); invite->ensure_member only
- [ ] Admin sections overview/reports/restrictions/flags/security/audit/settings (honest)
- [ ] tests/phase1-checks.mjs + npm test; responsive screenshot checks
- [ ] staging config (preview branch deploy), never replace production
