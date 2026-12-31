# Supabase staging runbook (prepared 2026-12-31)

Verified live: staging Worker health `service_role_key:false`,
`report_admin_ready:false`, `turnstile_secret:true`, `admin_key:true`.
Supabase Auth settings: `anonymous_users:false`.
No Supabase connector/CLI token on VM; dashboard work needs live browser
signed in as getnextflow@gmail.com. Production DB: no destructive SQL.

## Browser steps (in order)
1. Supabase dashboard → project `scout-connect` (ref uoslsgcjnagelyshhkaa)
   OR create separate staging project if free quota allows; if created,
   schema must be cloned before pointing staging at it — do not switch
   staging URL to an empty project.
2. Authentication → Providers/Settings → enable Anonymous sign-ins.
3. SQL Editor: run additive migrations in order, one at a time, stop on error:
   - supabase/migrations/20261230_ai_moderation_rules_source.sql
   - supabase/migrations/20261230_circle_ai_admin.sql
   - supabase/migrations/20261231_circle_on.sql
   - supabase/migrations/20261231_link_auth_user.sql
   - supabase/migrations/20261231_realtime_private.sql
   (20261230_scout_circle_hold.sql superseded by exactly-5 AI Circle — skip
   unless audit says otherwise.)
4. Project Settings → API → copy service_role key (never in chat/git) →
   set as secret `SUPABASE_SERVICE_ROLE_KEY` on staging Workers
   scout-connect-api-staging (+ scout-circle-staging if it needs it).
5. Verify: GET https://scout-connect-api-staging.rubo.workers.dev/api/health
   → service_role_key:true, report_admin_ready:true.
6. Private realtime test: build staging with VITE_REALTIME_PRIVATE=true,
   deploy preview, test participant allowed / non-participant denied /
   banned-held denied. Only then keep flag on.
