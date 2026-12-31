# Staging (Phase 1) — production is NOT replaced
Production: https://scout-connect.pages.dev (unchanged by Phase 1).
Staging = Cloudflare Pages *preview* deployment on branch
`scout-connect-2.0-phase-1`, which gets its own *.scout-connect.pages.dev URL.
Deploy (needs Cloudflare auth/approval):
  npm run build   # with staging public env only (see .env.example)
  npx wrangler pages deploy dist --project-name scout-connect --branch scout-connect-2.0-phase-1
Isolation rules:
- Never copy production secrets into VITE_* vars. Frontend gets public values only.
- Staging should use a separate Supabase project; until one exists, build staging
  WITHOUT VITE_SUPABASE_* so invite verification honestly shows "not connected"
  instead of touching the production database.
- Scout Circle ON in staging (user override); production unchanged until approved.
Missing for full staging: separate Supabase project + schema, staging Worker +
Turnstile widget, Cloudflare deploy approval. Documented, not faked.
