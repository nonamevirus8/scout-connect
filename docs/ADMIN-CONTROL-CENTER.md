# Production Admin Control Center (2027-01-01)

Roles: System Admin = exclusive owner (email + own PBKDF2 password +
email link/code 2-step; Argon2id not available natively in Workers
without WASM dependency — PBKDF2-HMAC-SHA256 100k kept, honest).
Super Admin / Admin / Moderator = staff accounts (KV), invite code
shown once (email invite sending needs custom SMTP, not configured),
accept sets own PBKDF2 password, suspend/remove immediate (checked
every request, no long-lived session). Server RBAC matrix in Worker.

Routes: /admin, /system-admin/login, /super-admin/login,
/admin/login, /moderator/login (same lazy admin chunk, noindex).

Real data: overview counts (members/banned/held/pending reports/
active matches via service-role counts, null if unavailable),
members search (anonymous only), reports, Circle groups/queue/held,
AI moderation events, audit log (KV, last 500 mutations).
Chat controls KV: live_chat / new_conversation / ai_bot /
maintenance + message; public-config poll 30s gates entry, Circle
join server-gated, AI toggle = rules-only fallback. AI never chats
as a stranger; bot = Circle moderation (Workers AI binding live).
Events KV create/activate/end syncs jamboree banner/filter.

Gaps: owner password not yet set (email limit), custom SMTP for
invite/OTP code template, Argon2id, DB migration for staff/audit
tables (KV used, $0), 1:1 matching RPC not DB-gated (frontend +
Circle server gate), friendship requests stat not exposed (friends
today shown), login history = audit mutations only.
