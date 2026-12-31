# Supabase staging pack — ready for dashboard (2026-12-31)

Verified live 2026-12-31 evening: **anonymous sign-ins are ON**
(`auth/v1/settings` → `anonymous_users: true`, anonymous signup returns a
token). Private realtime blocker is now only the migrations + flag.

## Owner/browser steps (getnextflow@gmail.com, supabase.com/dashboard)
1. New project `scout-connect-staging` (free tier) — OR decide to run the
   additive bundle on the existing shared project (staging currently uses
   it; bundle has no drops/deletes, verified by grep).
2. SQL Editor → paste `docs/staging-migrations-bundle.sql` → Run.
   (Excludes superseded roster-hold migration; exactly-5 AI Circle stands.)
3. Project Settings → API → copy `service_role` key → set as Worker secret
   `SUPABASE_SERVICE_ROLE_KEY` on `scout-connect-api-staging`
   (Cloudflare dashboard or connector; never chat/git). Then
   `/api/health` should show `service_role_key:true, report_admin_ready:true`.
4. Auth → Providers → Anonymous sign-ins: already ON on existing project;
   enable on the new staging project if created.
5. After migrations: set `VITE_REALTIME_PRIVATE=true` in staging build,
   redeploy Pages preview, run two-session private-channel test
   (participant allowed; non-participant/banned/held denied) before any
   production use.

## Not done by subagent
No Supabase connector and no live browser in subagent — dashboard steps
above need the parent browser agent / owner approval cards. No production
DB was touched.
