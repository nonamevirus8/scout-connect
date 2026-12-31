# Scout Connect 2.0 Phase 1 — Report (2026-12-30)
Percent: ~85% of Phase 1 (code/tests/screenshots done; staging deploy + GitHub
push blocked on auth/approval; backend integrations documented, not faked).
Backup: local git init (workspace had no .git), baseline d59e2cf,
tag pre-scout-connect-2.0, branch scout-connect-2.0-phase-1.
Baseline build PASS; final build PASS; npm test ALL PASS (51 checks).
Screens: home, how-it-works, safety, guidelines, privacy, terms, contact,
status (no fake uptime), /rover invite entry, /scout blocked, /moderator
(unlinked, rooms disabled), /restricted, Rover lobby/chat/friends preserved,
Admin login/overview/reports/restrictions/flags/security/audit/settings
(security/audit/restrictions-list honestly not connected).
Invite: ensure_member() only; invalid/expired/used rejected server-side;
no hardcoded country/unit; Scout Circle flag OFF; support placeholder kept.
Responsive screenshots docs/screenshots/ 360/390/430/768/1024/1440 + dark.
Contrast: charcoal/ivory 14.0, white/forest 12.1, ivory/dark 14.0.
Staging: docs/STAGING.md — preview-branch deploy, prod untouched.
Known gaps: staging Supabase/Worker/Turnstile, support email, admin audit/
security feed, realtime auth (Phase 2+), invite codes must be issued in DB.
Phase 2: public site polish, staging backend, private realtime, test suite.

## Override 2026-12-30: Scout Circle ON (staging only)
User superseded prompt OFF. Flag true on this branch; production unchanged.
UI: home Scout Circle card, /scout leader-roster entry (ensure_member pool=scout,
leader-issued code enforced in DB), guardian/leader confirmation, guidelines,
then ScoutRoom supervised group (5-10, moderator heartbeat required by RPC,
join never creates a room), /moderator for flagged adult moderators only,
admin room-create re-enabled by flag.
Backend gaps (honest): moderator/admin activation still needs migration
20261226_moderator_admin.sql + Worker secrets (service-role, ADMIN_KEY) +
redeploy per README; until then report/admin fail closed and no moderator
can be flagged/room opened operationally — joining fails safely, no unsafe
chat. Invite/roster codes must be issued in DB by leaders. Realtime channel
auth hardening still Phase 2+. Do NOT deploy to production without approval.

## Scout Circle update 2026-12-30 (user model)
- One roster leader supervises a group adda of **5–10 stranger Scouts**
  (`SCOUT_GROUP_MIN/MAX`, `SCOUT_ROSTER_LEADERS_PER_GROUP=1` in
  `src/lib/flags.ts`). Adda chat opens at 5 Scouts; leader may guide
  while forming; group full at 10.
- Bad comment / rules break reported -> reported member **on hold**:
  composer disabled, new messages dropped in-room, participant labelled
  "on hold (cannot chat, under review)". Roster leader can release
  after review in-room; admin can resolve/strike or Release hold.
- Server enforcement migration (staging first, NOT run on production):
  `supabase/migrations/20261230_scout_circle_hold.sql` — hold columns,
  report-insert hold trigger, resolve releases hold,
  `admin_release_hold`, capacity 10, held members cannot join, roster
  leader (rover moderator) may file scout-pool reports. Worker:
  scout-room reports use pool=scout, response `hold_applied`, new
  `POST /api/admin/release-hold`.
- Honest gap: messages are broadcast/not stored, so message-level
  server enforcement still needs private realtime channel auth
  (Phase 2). Until migration runs on staging, hold is in-room client
  enforcement only and a held member could rejoin a new session.
