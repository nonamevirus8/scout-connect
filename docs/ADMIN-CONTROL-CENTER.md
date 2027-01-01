# Production Admin Control Center — A–Z checklist (2027-01-01)

Owner rule: simple login, security never weakened. No auth/RBAC/
rate-limit/2-step was relaxed for simplicity.

## PASS
- Inspect existing repo/frontend/backend/DB/auth/API/deployment;
  preserve public site, accounts, data, exact logo colours.
- No fake dashboard: real DB/KV counts, honest `—`/null when a
  source is unavailable.
- Four roles: System Admin (exclusive owner), Super Admin, Admin,
  Moderator. Separate routes `/system-admin/login`,
  `/super-admin/login`, `/admin/login`, `/moderator/login`, `/admin`.
- Unique staff ID, verified staff email (2-step link), Argon2id
  password hashes (hash-wasm, m=19MiB t=2; legacy PBKDF2 records
  still verify), owner + staff 2FA, secure signed session
  (30-min expiry, refresh to 8-hour absolute cap, 30-min idle
  sign-out, memory-only), server RBAC matrix, login/OTP rate
  limits + lockout, owner/staff password reset, login history with
  coarse device + hashed IP, privilege-escalation blocks
  (only System Admin creates Super Admin; nobody manages peers/
  superiors; owner account immutable via staff endpoints).
- Invitations: expiry, revoke, resend by re-invite, suspend,
  remove; suspend/remove/password-change revoke sessions
  immediately (account state re-checked every request).
- Realtime dashboard (15s refresh): online, pending reports,
  members, banned/held, active matches, friends today, friend
  requests pending/today/total, Circle groups/queue/held, staff,
  chat-control state, events, AI status.
- Live Chat controls: Global / New conversations / AI Bot /
  Maintenance + message, persisted server-side (KV), applied to
  open sessions within 30s; 1:1 matching gated server-side in the
  API Worker (`/api/match/find`), Circle join/message/react gated
  server-side in the Circle Worker.
- AI bot = Circle moderation only (rules + Workers AI llama-guard,
  warn→block→hold, never permanent-ban alone, never chats as a
  stranger). AI toggle OFF = rules-only in both Workers; diagnosis
  + recent events shown in Admin → AI Moderation.
- User management: anonymous member search, strikes, last seen,
  warn, ban/restore, hold/release (confirm on ban).
- Scout Circle management: live groups + member pseudonyms,
  queue, held, reports, resolve/release, close group (Admin+).
- Events: create (name/tag/starts-at), activate, end, delete;
  active event syncs Jamboree banner/filter.
- Audit log: every admin mutation + login success/failure +
  logout, actor/role/action/target/result/device/IP-hash;
  login-history filter.
- Staff invite email: invite sends a Supabase email link to the
  invited address landing on `/staff-invite` (custom password-set
  page: role + expiry shown, one-time, expired/used rejected);
  copyable invite-link fallback shown in Admin, and the UI reports
  honestly whether the email actually sent (built-in email limit
  can block it until custom SMTP). Invite-only: no self-signup,
  no staff login without an active invited account + password +
  verified email link; System Admin is the owner alone, one ever.
- Friendly errors: raw API/database/stack text is never shown;
  errors are small inline text near the field/button (no big
  banner), with an error-boundary fallback page.
- Unauthorized tests (live, 2027-01-01): no-auth admin/staff/
  audit/members/chat-controls 401, fake staff login 401, fake
  invite info/accept 403, fake session 401, wrong-email owner
  setup 403, match without device 401, Circle admin without key
  401.
- Brand PNG backup: `assets/brand/*.png.b64` text + build decode
  step with SHA-256 verification (byte-identical).

## PARTIAL
- Staff/audit/chat-controls/events live in Cloudflare KV ($0),
  not Postgres tables. Migration prepared, NOT applied:
  `supabase/migrations/20270101_admin_control_center_tables.sql`
  (needs owner Supabase SQL Editor run + Worker switch-over).
- 1:1 matching is Worker-gated for the app; a direct Supabase RPC
  call with a valid device token is not DB-gated (needs a DB
  config column + `find_match` change applied in Supabase).
- Admin design keeps owner-approved Scout purple/green theme and
  exact logo colours instead of the prompt's navy palette
  (owner brand rule wins).

## BLOCKED (owner only)
- Owner System Admin password set: email-link step by owner
  (built-in Supabase email limit ~2/hour until custom SMTP).
- Custom SMTP credentials for invite email + OTP-code template:
  owner must enter them in Supabase dashboard; never in chat.
  Runbook: `docs/ADMIN-EMAIL-CODE.md`.
- Real-phone retest: login, matching verification, reactions,
  admin layout on the owner's phone.
