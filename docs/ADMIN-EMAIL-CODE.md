# Super Admin email CODE (not link) — setup runbook

Goal: Gmail receives a 6-digit code for Super Admin setup/login/reset.
The Worker + Admin UI already support typed codes end to end
(`POST /api/admin/super-otp/send|verify`, Supabase `/auth/v1/verify`
with `type=email`). The only missing piece is the email itself:
Supabase's default template contains only a sign-in link, and on this
Free-plan project (created after 2026-06-03) templates are locked
while using Supabase's built-in mailer. Unlock = custom SMTP (or the
Send Email hook, which still needs a mail provider to actually send).

There is NO mail-sending binding/secret in the Worker today
(bindings: CONFIG_KV, AI; secrets: Supabase service role, Turnstile,
admin key). Cloudflare `send_email` is not usable here: it needs a
domain onboarded to Email Routing, and `*.pages.dev` is not ours.
So a free SMTP account is required. Do not paste its API key in chat;
enter it only in the Supabase dashboard SMTP form (or secure vault).

## Option A0 — Gmail SMTP (owner's choice)

Use a Gmail account as sender via Google App Password:
1. On that Google account enable 2-Step Verification (required;
   normal Google password will NOT work for SMTP).
2. Google Account → Security → App passwords → create one named
   `Scout Connect Supabase`. Copy the 16-character password once.
   Never paste it in chat; enter only in Supabase dashboard.
3. Supabase → Authentication → Emails → SMTP Settings → enable:
   - Host `smtp.gmail.com`, Port `465` (SSL) or `587` (STARTTLS)
   - Username = full sender Gmail address
   - Password = the App Password
   - Sender email = same Gmail address, Sender name `Scout Connect`
4. Save, then set code-only template below. Supabase limit becomes
   30/hour; personal Gmail sending limit ~500/day rolling (plenty
   for one Super Admin). App Password can be revoked anytime in
   Google Account security; revoking stops code emails until replaced.
   Note: sender Gmail = recipient inbox is fine (mail to self).

Connected Gmail connector (Muse) must NOT be used to send OTP codes:
it needs per-send user approval, exposes code to agent/chat flow,
and is not a server mailer for the Worker/Supabase. Gmail SMTP in
Supabase keeps code generation+delivery inside Supabase Auth.

## Option A — Resend (free, simplest for one inbox)

1. Sign up at resend.com **with the Super Admin email itself**.
   (Free test sender `onboarding@resend.dev` can only deliver to the
   Resend account owner's own address — which is exactly the Super
   Admin inbox, so this works without owning a domain.)
2. Create an API key (sending access).
3. Supabase dashboard → project `scout-connect` → Authentication →
   Emails → SMTP Settings → enable custom SMTP:
   - Host: `smtp.resend.com`, Port: `465`
   - Username: `resend`
   - Password: the Resend API key
   - Sender email: `onboarding@resend.dev`
   - Sender name: `Scout Connect`
4. Save. Template editing unlocks; email rate limit becomes 30/hour.

## Option B — Brevo (free, sender = own Gmail)

1. Sign up at brevo.com, verify the Super Admin Gmail as a single
   sender (no domain needed), create an SMTP key.
2. Supabase SMTP Settings: host `smtp-relay.brevo.com`, port `587`,
   username = Brevo login email, password = SMTP key,
   sender email = the verified Gmail.

## Then: code-only template

Supabase → Authentication → Emails → Templates → "Magic link or OTP":
- Subject: `Your Scout Connect sign-in code`
- Body (code only, no link — a link carries the same token and mail
  scanners can burn it):

```html
<h2>Scout Connect Super Admin</h2>
<p>Your sign-in code is:</p>
<p style="font-size:32px;letter-spacing:6px"><strong>{{ .Token }}</strong></p>
<p>Enter it on the admin page. It expires soon and works once.
If you did not request it, ignore this email.</p>
```

## Test (once, respect rate limits)

1. https://scoutconnect.pages.dev/admin → First time? Set your
   password → Super Admin email → Send email code (once).
2. Gmail shows the 6-digit code; type it, set 12+ char password.
3. Sign out/in: password + fresh code (2-step) must work.

After this is live, update the Admin UI note text from link-first to
code-first (`src/components/Admin.tsx`, `sendSuperOtp` note) and
redeploy Pages + Worker. Until SMTP is configured, keep the current
link flow — it is verified working and must not be broken.
