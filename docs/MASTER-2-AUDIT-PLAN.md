# Scout Connect 2.0 — Repository Audit + Implementation Plan (2026-12-30)
Rules honoured: no reset/overwrite/rebuild; existing code/DB/config preserved;
branch scout-connect-2.0-phase-1; production untouched; staging last.
## Audit (actual repo)
- React 19 + Vite 6 + TS; Supabase (14 tables, RLS, RPC matching/invite/
  reports/blocks/friends/streaks), Cloudflare Pages + Worker (admin/report API).
- Working/preserved: invite ensure_member, Rover 1:1 queue/match/chat,
  friends, report/block, admin reports/strike/resolve/release-hold, jamboree.
- Gaps vs master prompt: home differed from reference; Circle was 5-10 +
  roster/moderator (superseded: exactly 5, no roster/moderator, AI controller);
  no AI moderation integration; no Circle queue/atomic allocation; no
  replacement consent; admin lacked Users/AI/Groups/Matching/Invites sections
  and role/audit backend; realtime uses public broadcast channels (critical).
- Reference image numbers (248 online, 12,480) are mock — never shown as real.
## Sequence (user order) and status
1 Repository Audit — PASS (this file).
2 Home + Design System — PASS (reference cards/trust row, Premium Minimal
  tokens, light/dark, 44px; online count only from backend).
3 Scout Strangers — PARTIAL (existing real matching/chat preserved, renamed,
  tips/starters; private realtime + two-session test BLOCKED/NOT TESTED).
4 Scout Circle — PARTIAL/BLOCKED (exactly-5 queue UI + replacement popup +
  configurable consent; gated: AI not integrated + safeguarding not passed;
  additive queue migration written, not run).
5 AI Moderation — BLOCKED (no real integration; honest disconnected state,
  events table in migration; temporary hold preserved, Circle-scoped).
6 Admin Panel — PARTIAL (all sections present, real pending-report count,
  other metrics honestly unavailable; roles/audit tables in migration,
  backend enforcement pending staging).
7 Backend Security + Testing — PARTIAL (additive migration, deny-by-default
  RLS, atomic allocation; private realtime BLOCKED on Auth identity;
  build + static tests pass; DB/RLS/realtime/concurrent tests NOT TESTED).
8 Staging Deployment — NOT TESTED here (last step; preview branch only,
  never production without explicit approval).
## Safeguarding gate
AI alone is not safeguarding. Youth Circle stays gated until age rules,
responsible-adult oversight, reporting/escalation, incident response,
retention/deletion and legal review are established. Existing supervised
code is preserved, not deleted, during transition.
