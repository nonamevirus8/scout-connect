// Scout Connect API Worker — evolved from the Rover Connect worker; the
// ONLY place secrets live. The frontend uses the Supabase anon key +
// x-device-token header; everything privileged goes through here.
//
// Secrets (wrangler secret put, never in git/frontend):
//   SUPABASE_SERVICE_ROLE_KEY, TURNSTILE_SECRET_KEY, ADMIN_KEY
// Vars (wrangler.toml / dashboard): SUPABASE_URL, ALLOWED_ORIGIN
//
// Routes:
//   POST /api/turnstile/verify   { token } -> { ok }
//   POST /api/report             Turnstile + device-token checked report
//                                (rover match OR scout room)
//   GET  /api/admin/reports?pool=scout|rover
//                                -> { reports, daily, rooms_without_moderator }
//   GET  /api/admin/daily        -> { daily }
//   GET  /api/admin/rooms        -> { rooms_without_moderator, rooms }
//   POST /api/admin/strike       { report_id } strike + resolve
//   POST /api/admin/strike-only  { report_id } strike, keep open
//   POST /api/admin/resolve      { report_id } (also ends Scout hold)
//   POST /api/admin/release-hold { report_id } end Scout hold, keep report open
//   GET  /api/admin/config       Jamboree mode state
//   POST /api/admin/config       { jamboree_mode, event_tag }
//   POST /api/admin/leaderboard/refresh   manual weekly-refresh trigger
//   GET  /api/admin/moderators            flagged moderators + room state
//   POST /api/admin/moderators/set        { member_id, is_moderator }
//   POST /api/admin/member-restriction    { member_id, banned, held }
//   POST /api/admin/rooms/create          { moderator_id, title, unit_code }
//   POST /api/admin/rooms/close           { room_id }
//   POST /api/moderate           device-token checked message check:
//                                rules first, then Workers AI llama-guard
//                                (free tier); quota/unavailable -> rules
//                                fallback with honest ai_status
//   GET  /api/admin/ai-moderation  AI status + recent moderation events
//   GET  /api/public-config        { live_support_enabled } (default false)
//   POST /api/admin/live-support   { enabled } admin on/off, KV-persisted
//   GET  /api/admin/me             role: super_admin | moderator
//   GET/POST /api/admin/moderator-accounts[/add|/remove]
//                                SUPER ADMIN ONLY: email moderators,
//                                one-time access code shown once, KV-hashed
//   /api/admin/circle/*          proxied Circle admin (key never shared);
//                                moderators: view/resolve/release only
// Roles: Super Admin = the one owner email + the password the owner
// set themselves via email OTP (PBKDF2 salted hash in CONFIG_KV) +
// email OTP token (2-step). Once that password is set, the legacy
// ADMIN_KEY no longer signs in as Super Admin (it remains only as the
// server-side Circle-proxy secret). Before setup, key + OTP is the
// legacy path so the owner is never locked out mid-transition.
// Moderators sign in with x-admin-email + their access code in
// x-admin-key and are limited to viewing reports/groups/AI status
// and resolve/release-hold.
//   GET  /api/admin/super-password/status  { password_set }
//   POST /api/admin/super-otp/send|verify  { email, purpose, code? }
//   POST /api/admin/super-password/set     { email, password } +
//        x-admin-otp-token (fresh, owner email) -> sets/resets hash
//   GET  /api/health                      configured booleans (no secrets)
// Admin routes require the x-admin-key header (constant-time compared).
// Cron (wrangler.toml): Mondays 00:05 UTC refresh_unit_leaderboard().

import { AI_MODEL, decide, parseGuard, ruleCheck } from './moderation'
import { argon2Verify } from 'hash-wasm/dist/index.esm.js'

interface AiBinding { run(model: string, input: unknown): Promise<unknown> }

interface KvBinding {
  get(key: string): Promise<string | null>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
  delete(key: string): Promise<void>
}

interface Env {
  AI?: AiBinding
  CONFIG_KV?: KvBinding
  SUPABASE_URL: string
  SUPABASE_SERVICE_ROLE_KEY: string
  TURNSTILE_SECRET_KEY: string
  ADMIN_KEY: string
  ALLOWED_ORIGIN?: string
  CIRCLE_API_URL?: string
  CIRCLE_WORKER?: { fetch(req: Request): Promise<Response> }
  SUPABASE_ANON_KEY?: string
  SUPER_ADMIN_EMAIL?: string
  SUPER_ADMIN_2STEP?: string
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void
}

type Pool = 'scout' | 'rover'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// DB category enum (reports.category) + the UI's display labels mapped in.
const CATEGORY_MAP: Record<string, string> = {
  abuse: 'abuse',
  harassment: 'harassment',
  spam: 'spam',
  nsfw: 'nsfw',
  sexual_content: 'sexual_content',
  hate: 'hate',
  impersonation: 'impersonation',
  unsafe: 'unsafe',
  other: 'other',
  'harassment or bullying': 'harassment',
  'sexual content or requests': 'sexual_content',
  'asking for personal contact details': 'unsafe',
  'hate speech': 'hate',
  'threats or safety concern': 'unsafe',
  'spam or scam': 'spam',
}

// ------------------------------------------------------------------ CORS
// ALLOWED_ORIGIN is a comma-separated list of exact origins, echoed
// only when the request Origin matches. An entry may use a single
// leading "*." host wildcard (e.g. "https://*.scout-connect.pages.dev"
// for Pages preview deployments, whose hash/branch subdomains change);
// it matches subdomains only, never the bare domain or a lookalike
// suffix. Unset = '*' (local dev only; set it in production).
function originAllowed(origin: string, allowed: string): boolean {
  return allowed.split(',').some((entryRaw) => {
    const entry = entryRaw.trim()
    if (!entry) return false
    if (origin === entry) return true
    const wild = entry.match(/^(https?):\/\/\*\.(.+)$/)
    if (!wild) return false
    try {
      const u = new URL(origin)
      return u.protocol === `${wild[1]}:` &&
        u.hostname.endsWith(`.${wild[2]}`) &&
        u.hostname.length > wild[2].length + 1
    } catch {
      return false
    }
  })
}

function corsHeaders(req: Request, env: Env): Record<string, string> {
  const origin = req.headers.get('origin')
  const allowed = env.ALLOWED_ORIGIN?.trim()
  const headers: Record<string, string> = {
    'access-control-allow-headers': 'content-type,x-device-token,x-admin-key,x-admin-email,x-admin-otp-token,x-admin-session',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    'access-control-max-age': '86400',
    vary: 'Origin',
  }
  if (!allowed) headers['access-control-allow-origin'] = '*'
  else if (origin && originAllowed(origin, allowed)) {
    headers['access-control-allow-origin'] = origin
  }
  return headers
}

function json(req: Request, env: Env, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    // API state (admin config, reports, stats) must never be cached by
    // a browser/CDN: an admin change has to reach every device fresh.
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      ...corsHeaders(req, env),
    },
  })
}

function fail(req: Request, env: Env, message: string, status: number, code?: string): Response {
  return json(req, env, { ok: false, error: message, ...(code ? { code } : {}) }, status)
}

// ------------------------------------------------------------- Supabase
function serviceHeaders(env: Env): Record<string, string> {
  // Legacy service_role JWTs must also be sent as Bearer or PostgREST
  // treats the request as anon (permission denied on service-only RPCs).
  // New sb_secret_ keys go in apikey only; Bearer can be rejected.
  const key = env.SUPABASE_SERVICE_ROLE_KEY
  return key.startsWith('eyJ')
    ? { apikey: key, authorization: `Bearer ${key}` }
    : { apikey: key }
}

async function rpc(env: Env, fn: string, args: Record<string, unknown>): Promise<unknown> {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: 'POST',
    headers: { ...serviceHeaders(env), 'content-type': 'application/json' },
    body: JSON.stringify(args),
  })
  const data = await r.json().catch(() => null)
  if (!r.ok) {
    throw new Error(
      (data as { message?: string } | null)?.message ?? `RPC ${fn} failed (HTTP ${r.status})`,
    )
  }
  return data
}

async function restGet<T>(env: Env, path: string): Promise<T[]> {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    headers: serviceHeaders(env),
  })
  const data = await r.json().catch(() => null)
  if (!r.ok) {
    throw new Error(
      (data as { message?: string } | null)?.message ?? `Query failed (HTTP ${r.status})`,
    )
  }
  return (Array.isArray(data) ? data : []) as T[]
}



async function restCount(env: Env, path: string): Promise<number | null> {
  try {
    const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
      headers: { ...serviceHeaders(env), prefer: 'count=exact', range: '0-0' },
    })
    const total = r.headers.get('content-range')?.split('/')[1]
    const n = total ? Number(total) : NaN
    return Number.isFinite(n) ? n : null
  } catch { return null }
}

// ------------------------------------------------------------- Turnstile
async function verifyTurnstile(env: Env, token: string, ip: string | null): Promise<boolean> {
  if (!token || !env.TURNSTILE_SECRET_KEY) return false
  const form = new FormData()
  form.append('secret', env.TURNSTILE_SECRET_KEY)
  form.append('response', token)
  if (ip) form.append('remoteip', ip)
  const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: form,
  })
  if (!r.ok) return false
  const data = (await r.json().catch(() => null)) as { success?: boolean } | null
  return data?.success === true
}

// Constant-time-ish admin key check: compare SHA-256 digests byte by byte
// so neither length nor prefix leaks through timing.
async function adminKeyOk(req: Request, env: Env): Promise<boolean> {
  const provided = req.headers.get('x-admin-key') ?? ''
  if (!env.ADMIN_KEY || !provided) return false
  const enc = new TextEncoder()
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(provided)),
    crypto.subtle.digest('SHA-256', enc.encode(env.ADMIN_KEY)),
  ])
  const av = new Uint8Array(a)
  const bv = new Uint8Array(b)
  let diff = 0
  for (let i = 0; i < av.length; i++) diff |= av[i] ^ bv[i]
  return diff === 0
}


// ------------------------------------------------------- admin roles
// Super Admin: the ADMIN_KEY itself — full control, sole owner of
// settings + moderator management. Moderators: email + access code
// (only its salted SHA-256 hash is stored in CONFIG_KV), limited to
// report/group review. Removing a moderator deletes the hash, so the
// code stops working immediately. No moderator can become super admin.
type AdminRole = 'system_admin' | 'super_admin' | 'admin' | 'moderator'
interface AdminIdentity { role: AdminRole; email: string | null; staff_id?: string; auth_time?: number; session_expires_at?: number }
interface ModeratorAccount { email: string; salt: string; code_hash: string; created_at: string }
const MODERATORS_KEY = 'admin_moderator_accounts_v1'
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const normEmail = (v: unknown): string | null => {
  const e = typeof v === 'string' ? v.trim().toLowerCase() : ''
  return EMAIL_RE.test(e) && e.length <= 254 ? e : null
}
async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
function randomCode(bytes = 18): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes))
  return [...raw].map((b) => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[b % 32]).join('')
}
async function loadModerators(env: Env): Promise<ModeratorAccount[]> {
  try {
    const raw = await env.CONFIG_KV?.get(MODERATORS_KEY)
    const list = raw ? JSON.parse(raw) : []
    return Array.isArray(list) ? list.filter((m) =>
      m && typeof m.email === 'string' && typeof m.salt === 'string' &&
      typeof m.code_hash === 'string') : []
  } catch { return [] }
}
async function saveModerators(env: Env, list: ModeratorAccount[]): Promise<void> {
  if (!env.CONFIG_KV) throw new Error('Moderator storage (CONFIG_KV) is not bound yet.')
  await env.CONFIG_KV.put(MODERATORS_KEY, JSON.stringify(list))
}

// ---- Production Admin Control Center (2027-01-01) ----
// Owner = System Admin (exclusive). Staff (Super/Admin/Moderator) in
// KV; legacy moderator accounts migrate in-memory as role=moderator.
// Credentials are checked on EVERY request (no long-lived session),
// so suspend/remove revokes access immediately.
interface StaffAccount { id:string; email:string; role:Exclude<AdminRole,'system_admin'>;
  status:'active'|'suspended'|'invited'; salt:string; code_hash:string;
  pw_salt?:string; pw_hash?:string; pw_iterations?:number; pw_algo?:string;
  invite_hash?:string; invite_expires?:string; created_at:string; updated_at?:string }
const STAFF_KEY='admin_staff_accounts_v2'
const AUDIT_KEY='admin_audit_log_v1'
const CHAT_CONTROLS_KEY='chat_controls_v1'
const EVENTS_KEY='admin_events_v1'
async function loadStaff(env:Env):Promise<StaffAccount[]>{
  try{const raw=await env.CONFIG_KV?.get(STAFF_KEY);const list=raw?JSON.parse(raw):[]
    const staff:StaffAccount[]=Array.isArray(list)?list.filter((m:any)=>m&&m.email&&m.role&&m.salt&&m.code_hash):[]
    for(const m of await loadModerators(env)) if(!staff.some(x=>x.email===m.email))
      staff.push({id:'staff_'+m.email,email:m.email,role:'moderator',status:'active',salt:m.salt,code_hash:m.code_hash,created_at:m.created_at})
    return staff}catch{return[]}}
async function saveStaff(env:Env,list:StaffAccount[]){if(!env.CONFIG_KV)throw new Error('Staff storage (CONFIG_KV) is not bound yet.');await env.CONFIG_KV.put(STAFF_KEY,JSON.stringify(list))}
interface AuditEntry{at:string;actor:string;role:string;action:string;target:string;result:string;device?:string;ip_hash?:string}
function deviceLabel(req?:Request):string{
  const ua=req?.headers.get('user-agent')??''
  const os=/Android/i.test(ua)?'Android':/iPhone|iPad/i.test(ua)?'iOS':/Windows/i.test(ua)?'Windows':/Macintosh|Mac OS/i.test(ua)?'macOS':/Linux/i.test(ua)?'Linux':'Unknown device'
  const browser=/Edg\//i.test(ua)?'Edge':/Firefox\//i.test(ua)?'Firefox':/Chrome\//i.test(ua)?'Chrome':/Safari\//i.test(ua)?'Safari':'browser'
  return `${os} · ${browser}`}
async function audit(env:Env,id:AdminIdentity,action:string,target:string,result='ok',req?:Request){
  try{const raw=await env.CONFIG_KV?.get(AUDIT_KEY);const list:AuditEntry[]=raw?JSON.parse(raw):[]
    const ip=req?.headers.get('cf-connecting-ip')??''
    const ipHash=ip?(await sha256Hex(`scout-admin-ip:${ip}`)).slice(0,12):undefined
    list.unshift({at:new Date().toISOString(),actor:id.email??'owner',role:id.role,action,target,result,
      ...(req?{device:deviceLabel(req),ip_hash:ipHash}:{})})
    await env.CONFIG_KV?.put(AUDIT_KEY,JSON.stringify(list.slice(0,500)))}catch{}}
async function loadAudit(env:Env):Promise<AuditEntry[]>{try{const r=await env.CONFIG_KV?.get(AUDIT_KEY);return r?JSON.parse(r):[]}catch{return[]}}
interface ChatControls{live_chat:boolean;new_conversation:boolean;ai_bot:boolean;maintenance:boolean;message:string}
const CHAT_DEFAULT:ChatControls={live_chat:true,new_conversation:true,ai_bot:true,maintenance:false,message:'Chat is briefly paused for maintenance. Please try again soon.'}
async function loadChatControls(env:Env):Promise<ChatControls>{
  try{const r=await env.CONFIG_KV?.get(CHAT_CONTROLS_KEY);if(!r)return CHAT_DEFAULT
    const c=JSON.parse(r);return{live_chat:c.live_chat!==false,new_conversation:c.new_conversation!==false,
      ai_bot:c.ai_bot!==false,maintenance:c.maintenance===true,
      message:typeof c.message==='string'&&c.message?c.message.slice(0,200):CHAT_DEFAULT.message}}catch{return CHAT_DEFAULT}}
interface AdminEvent{id:string;name:string;tag:string;status:'draft'|'active'|'ended';starts_at:string|null;created_at:string}
async function loadEvents(env:Env):Promise<AdminEvent[]>{try{const r=await env.CONFIG_KV?.get(EVENTS_KEY);return r?JSON.parse(r):[]}catch{return[]}}
const ROLE_RANK:Record<AdminRole,number>={system_admin:4,super_admin:3,admin:2,moderator:1}
// Brute-force guard: failed sign-ins are counted per email+IP in KV
// (15-min window); 10 failures lock that pair out. There is exactly
// one Super Admin (the owner email) and no endpoint can create or
// promote another; a moderator account can never become Super Admin.
async function moderatorLockedOut(env: Env, bucket: string): Promise<boolean> {
  try { return Number(await env.CONFIG_KV?.get(bucket) ?? 0) >= 10 } catch { return false }
}
async function recordModeratorFailure(env: Env, bucket: string): Promise<void> {
  try {
    const n = Number(await env.CONFIG_KV?.get(bucket) ?? 0) + 1
    await env.CONFIG_KV?.put(bucket, String(n), { expirationTtl: 900 })
  } catch { /* KV hiccup must not break sign-in */ }
}

// ------------------------------------------- Super Admin password
// The owner sets their own password after proving control of the
// owner email with a fresh OTP. Only a PBKDF2-HMAC-SHA256 salted
// hash is stored in CONFIG_KV — never the password itself, never in
// git/frontend/chat. Once set, ADMIN_KEY sign-in is retired.
const SUPER_PASSWORD_KEY = 'super_admin_password_v1'
const SUPER_PBKDF2_ITERATIONS = 100000 // legacy verify only
const ARGON2_MEMORY_KIB = 19456
const ARGON2_ITERATIONS = 2
interface SuperPassword {
  email: string; salt: string; hash: string; iterations: number
  algo: string; created_at: string; updated_at: string
}
async function loadSuperPassword(env: Env): Promise<SuperPassword | null> {
  try {
    const raw = await env.CONFIG_KV?.get(SUPER_PASSWORD_KEY)
    const rec = raw ? JSON.parse(raw) : null
    return rec && typeof rec.email === 'string' &&
      typeof rec.salt === 'string' && typeof rec.hash === 'string' &&
      typeof rec.iterations === 'number' ? rec as SuperPassword : null
  } catch { return null }
}
const bytesToHex = (b: Uint8Array): string =>
  [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
const hexToBytes = (hex: string): Uint8Array =>
  new Uint8Array((hex.match(/../g) ?? []).map((h) => parseInt(h, 16)))
async function pbkdf2Hex(password: string, saltHex: string, iterations: number): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt: hexToBytes(saltHex), iterations },
    key, 256)
  return bytesToHex(new Uint8Array(bits))
}
// Password hashing for NEW records: native WebCrypto PBKDF2.
// hash-wasm Argon2id (19 MiB, ~100 ms CPU) exceeded the Worker CPU
// budget during owner password set -> unhandled 500 -> generic
// frontend fallback (owner screenshot 2027-01-01 18:31).
// CRITICAL Workers ceiling: deriveBits PBKDF2 iterations >100000
// throws NotSupportedError in production workerd (local Node does
// not enforce it) — 210000 shipped 2027-01-01 and password set
// 500'd again (owner screenshot 18:48). 100000 is the platform max.
const PBKDF2_ITERATIONS = 100000
async function hashPassword(password: string): Promise<{hash:string;salt:string;iterations:number;algo:string}> {
  const salt = bytesToHex(crypto.getRandomValues(new Uint8Array(16)))
  return { hash: await pbkdf2Hex(password, salt, PBKDF2_ITERATIONS),
    salt, iterations: PBKDF2_ITERATIONS, algo: 'PBKDF2-SHA256' }
}
async function passwordHashOk(password: string, encodedOrHash: string,
  algo: string | undefined, salt: string | undefined, iterations: number | undefined): Promise<boolean> {
  if (!password || !encodedOrHash) return false
  if (algo === 'Argon2id' || encodedOrHash.startsWith('$argon2id$')) {
    try { return await argon2Verify({ password, hash: encodedOrHash }) } catch { return false }
  }
  if (!salt) return false
  // A stored count above the Workers ceiling can never verify here;
  // fail closed instead of throwing a 500 (needs password reset).
  if ((iterations ?? SUPER_PBKDF2_ITERATIONS) > 100000) return false
  try {
    return timingSafeEqualHex(
      await pbkdf2Hex(password, salt, iterations ?? SUPER_PBKDF2_ITERATIONS), encodedOrHash)
  } catch { return false }
}
function timingSafeEqualHex(a: string, b: string): boolean {
  let diff = a.length ^ b.length
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}
async function superPasswordOk(
  req: Request, env: Env, owner: string, provided: string,
  record: SuperPassword,
): Promise<boolean> {
  if (!provided || record.email !== owner) return false
  const bucket = `super_login_fail:${owner}:${req.headers.get('cf-connecting-ip') ?? 'unknown'}`
  if (await moderatorLockedOut(env, bucket)) return false
  if (!(await passwordHashOk(provided, record.hash, record.algo, record.salt, record.iterations))) {
    await recordModeratorFailure(env, bucket)
    return false
  }
  try { await env.CONFIG_KV?.delete(bucket) } catch { /* best effort */ }
  return true
}
// Verify a Supabase Auth session token really belongs to the owner
// email; also surface its issued-at so password set/reset can demand
// a fresh OTP (<= 15 min), not an old lingering session.
async function verifyOtpSession(
  env: Env, token: string, owner: string,
): Promise<{ email: string; iat: number | null; reason?: string } | null> {
  if (!token || !env.SUPABASE_ANON_KEY) return null
  const u = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: env.SUPABASE_ANON_KEY,
      authorization: `Bearer ${token}` },
  }).catch(() => null)
  if (!u?.ok) return null
  const user = await u.json().catch(() => null) as { email?: string } | null
  if (!user) return null
  if (normEmail(user.email) !== owner) return { email: '', iat: null, reason: 'email_mismatch' }
  let iat: number | null = null
  try {
    const payload = JSON.parse(atob(
      token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as { iat?: unknown }
    iat = typeof payload.iat === 'number' ? payload.iat : null
  } catch { iat = null }
  return { email: owner, iat }
}
// Best-effort KV rate limits for unauthenticated setup/reset OTP
// sends, so strangers cannot spam the owner inbox: a global send
// cooldown plus a per-IP hourly cap. KV is eventually consistent,
// so this is a brake, not a hard guarantee — Supabase Auth also
// rate-limits OTP sends per email.
async function otpSendAllowed(env: Env, ip: string): Promise<boolean> {
  try {
    if (await env.CONFIG_KV?.get('super_otp_send_cooldown')) return false
    const bucket = `super_otp_send_ip:${ip}`
    const n = Number(await env.CONFIG_KV?.get(bucket) ?? 0)
    if (n >= 5) return false
    await env.CONFIG_KV?.put('super_otp_send_cooldown', '1', { expirationTtl: 60 })
    await env.CONFIG_KV?.put(bucket, String(n + 1), { expirationTtl: 3600 })
    return true
  } catch { return true }
}

// Short-lived signed admin session: password/2FA are checked once at
// login, then this HMAC token (memory-only in the browser) is sent.
// 30-minute expiry, refreshable up to an 8-hour absolute limit.
// Staff suspend/remove and owner password change revoke it because
// account state / password version are re-checked every request.
const SESSION_TTL_SECONDS = 30 * 60
const SESSION_ABSOLUTE_SECONDS = 8 * 60 * 60
const b64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const b64urlDecode = (text: string): Uint8Array =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
async function sessionSignature(env: Env, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.ADMIN_KEY),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload))
  return b64url(new Uint8Array(sig))
}
async function issueAdminSession(env: Env, identity: AdminIdentity,
  authTime = Math.floor(Date.now() / 1000)): Promise<{ token: string; expires_at: string }> {
  const now = Math.floor(Date.now() / 1000)
  const owner = normEmail(env.SUPER_ADMIN_EMAIL)
  const record = identity.role === 'system_admin' ? await loadSuperPassword(env) : null
  const payload = b64url(new TextEncoder().encode(JSON.stringify({
    sub: identity.email, role: identity.role, staff_id: identity.staff_id ?? null,
    auth_time: authTime, iat: now, exp: Math.min(now + SESSION_TTL_SECONDS,
      authTime + SESSION_ABSOLUTE_SECONDS),
    pwdv: record?.updated_at ?? null, jti: randomCode(12),
    owner: identity.role === 'system_admin' ? owner : null,
  })))
  const exp = Math.min(now + SESSION_TTL_SECONDS, authTime + SESSION_ABSOLUTE_SECONDS)
  return { token: `${payload}.${await sessionSignature(env, payload)}`,
    expires_at: new Date(exp * 1000).toISOString() }
}
async function sessionIdentity(req: Request, env: Env): Promise<AdminIdentity | null> {
  const token = req.headers.get('x-admin-session') ?? ''
  const [payload, signature] = token.split('.')
  if (!payload || !signature) return null
  const expected = await sessionSignature(env, payload)
  let diff = signature.length ^ expected.length
  for (let i = 0; i < Math.min(signature.length, expected.length); i++)
    diff |= signature.charCodeAt(i) ^ expected.charCodeAt(i)
  if (diff !== 0) return null
  let data: Record<string, unknown>
  try { data = JSON.parse(new TextDecoder().decode(b64urlDecode(payload))) } catch { return null }
  const now = Math.floor(Date.now() / 1000)
  const email = normEmail(data.sub)
  const role = data.role as AdminRole
  const authTime = typeof data.auth_time === 'number' ? data.auth_time : 0
  const exp = typeof data.exp === 'number' ? data.exp : 0
  if (!email || !['system_admin','super_admin','admin','moderator'].includes(role) ||
      exp <= now || authTime <= 0 || now - authTime > SESSION_ABSOLUTE_SECONDS) return null
  if (role === 'system_admin') {
    const owner = normEmail(env.SUPER_ADMIN_EMAIL)
    const record = await loadSuperPassword(env)
    if (!owner || email !== owner || !record || data.pwdv !== record.updated_at) return null
    return { role, email, auth_time: authTime, session_expires_at: exp }
  }
  const account = (await loadStaff(env)).find((m) => m.email === email)
  if (!account || account.status !== 'active' || account.role !== role ||
      (data.staff_id && data.staff_id !== account.id)) return null
  return { role, email, staff_id: account.id, auth_time: authTime, session_expires_at: exp }
}

async function adminIdentity(req: Request, env: Env): Promise<AdminIdentity | null> {
  if (req.headers.get('x-admin-session')) return sessionIdentity(req, env)
  const email = normEmail(req.headers.get('x-admin-email'))
  const owner = normEmail(env.SUPER_ADMIN_EMAIL)
  const provided = req.headers.get('x-admin-key') ?? ''
  const passwordRecord = owner ? await loadSuperPassword(env) : null
  // Super Admin: bound to the single owner email (no aliases).
  if (owner && (email === owner || (!email && !passwordRecord))) {
    if (passwordRecord) {
      // Password set => legacy ADMIN_KEY sign-in is RETIRED; only
      // the owner's own password (salted hash) is accepted.
      if (!(await superPasswordOk(req, env, owner, provided, passwordRecord))) {
        return null
      }
    } else if (!(await adminKeyOk(req, env))) {
      return null // pre-setup legacy path: key + OTP (below)
    }
    // High security 2-step: password/key (step 1) + email OTP
    // session token for the owner email (step 2).
    if (env.SUPER_ADMIN_2STEP === 'true') {
      const session = await verifyOtpSession(
        env, req.headers.get('x-admin-otp-token') ?? '', owner)
      if (!session || session.reason) return null
    }
    return { role: 'system_admin', email: owner }
  }
  if (owner && email === owner) return null // unreachable guard
  if (await adminKeyOk(req, env)) return null // key + wrong email
  const code = req.headers.get('x-admin-key') ?? ''
  if (!email || !code || !env.CONFIG_KV) return null
  const bucket = `admin_login_fail:${email}:${req.headers.get('cf-connecting-ip') ?? 'unknown'}`
  if (await moderatorLockedOut(env, bucket)) return null
  const account = (await loadStaff(env)).find((m) => m.email === email)
  if (!account || account.status !== 'active') { await recordModeratorFailure(env, bucket); return null }
  const hash = await sha256Hex(`${account.salt}:${email}:${code}`)
  let ok = timingSafeEqualHex(hash, account.code_hash)
  if (!ok && account.pw_hash) {
    ok = await passwordHashOk(code, account.pw_hash, account.pw_algo, account.pw_salt, account.pw_iterations)
  }
  if (!ok) { await recordModeratorFailure(env, bucket); return null }
  // Staff 2FA: password/access code + fresh email verification link
  // for the same staff email (Supabase Auth session token).
  if (env.SUPER_ADMIN_2STEP === 'true') {
    const session = await verifyOtpSession(
      env, req.headers.get('x-admin-otp-token') ?? '', email)
    if (!session || session.reason) { await recordModeratorFailure(env, bucket); return null }
  }
  try { await env.CONFIG_KV?.delete(bucket) } catch {}
  return { role: account.role, email, staff_id: account.id }
}
// Server-side RBAC matrix. System=owner all; Super manages
// Admin/Moderator + operations; Admin operations; Moderator review.
function roleAllowed(role:AdminRole,path:string,method:string):boolean{
  if(role==='system_admin')return true
  const get=['/api/admin/me','/api/admin/reports','/api/admin/daily','/api/admin/rooms',
    '/api/admin/rooms/without-moderator','/api/admin/ai-moderation','/api/admin/config',
    '/api/admin/overview','/api/admin/circle/reports','/api/admin/members',
    '/api/admin/chat-controls','/api/admin/events']
  if(method==='GET'){
    if(role==='super_admin')return [...get,'/api/admin/staff','/api/admin/audit','/api/admin/moderators','/api/admin/moderator-accounts'].includes(path)
    return get.includes(path)}
  if(method!=='POST')return false
  const mod=['/api/admin/resolve','/api/admin/release-hold','/api/admin/circle/resolve','/api/admin/circle/release-hold','/api/admin/members/warn']
  if(role==='moderator')return mod.includes(path)
  const adm=[...mod,'/api/admin/strike','/api/admin/strike-only','/api/admin/member-restriction',
    '/api/admin/members/restriction','/api/admin/config','/api/admin/events','/api/admin/events/status',
    '/api/admin/events/delete','/api/admin/circle/close-group']
  if(role==='admin')return adm.includes(path)
  return [...adm,'/api/admin/chat-controls','/api/admin/live-support','/api/admin/social-links',
    '/api/admin/staff/invite','/api/admin/staff/suspend','/api/admin/staff/remove',
    '/api/admin/staff/revoke-invite','/api/admin/moderator-accounts/add','/api/admin/moderator-accounts/remove',
    '/api/admin/moderators/set','/api/admin/rooms/create','/api/admin/rooms/close',
    '/api/admin/leaderboard/refresh'].includes(path)}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const len = Number(req.headers.get('content-length') ?? 0)
  if (len > 16384) throw new Error('Request body too large.')
  const data = await req.json().catch(() => null)
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('Expected a JSON object body.')
  }
  return data as Record<string, unknown>
}

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : null

// A placeholder secret (e.g. "not-configured") must fail closed with a
// clear 503, never be sent to Supabase as if it were a real key.
const secretReady = (v: string | undefined): boolean =>
  typeof v === 'string' && v.trim().length >= 20 &&
  !/not-configured|placeholder|changeme/i.test(v)

// ---------------------------------------------------------------- report
interface MemberRow {
  id: string
  pool: Pool
  pseudonym: string
  banned_at: string | null
  is_moderator: boolean
}

async function handleReport(req: Request, env: Env): Promise<Response> {
  const body = await readJson(req)
  const token = str(body.turnstile_token) ?? str(body.token) ?? ''
  if (!(await verifyTurnstile(env, token, req.headers.get('cf-connecting-ip')))) {
    return fail(req, env, 'Bot check failed. Please try the verification again.', 403)
  }
  const device = req.headers.get('x-device-token') ?? ''
  if (!UUID_RE.test(device)) return fail(req, env, 'Missing device token.', 401)

  const matchId = str(body.match_id)
  const roomId = str(body.room_id)
  if ((matchId === null) === (roomId === null)) {
    return fail(req, env, 'Report exactly one chat or room.', 400)
  }
  if ((matchId && !UUID_RE.test(matchId)) || (roomId && !UUID_RE.test(roomId))) {
    return fail(req, env, 'Invalid chat or room id.', 400)
  }
  const categoryRaw = str(body.category) ?? ''
  const category = CATEGORY_MAP[categoryRaw.toLowerCase()]
  if (!category) return fail(req, env, 'Choose a report category.', 400)
  // Preserve the UI label in the note when it carries more detail than the
  // DB enum (e.g. "Asking for personal contact details" -> unsafe).
  let note = str(body.note)
  if (categoryRaw.toLowerCase() !== category) {
    note = note ? `[${categoryRaw}] ${note}` : `[${categoryRaw}]`
  }
  note = note ? note.slice(0, 1000) : null

  // Reporter is whoever owns this device token — never trust a body id.
  const reporters = await restGet<MemberRow>(
    env,
    `members?device_token=eq.${encodeURIComponent(device)}` +
      `&select=id,pool,pseudonym,banned_at,is_moderator&limit=1`,
  )
  const reporter = reporters[0]
  if (!reporter) return fail(req, env, 'Unknown member. Please enter again.', 403)
  const claimedReporter = str(body.reporter_id)
  if (claimedReporter && claimedReporter !== reporter.id) {
    return fail(req, env, 'Reporter does not match this device.', 403)
  }
  const claimedPool = str(body.pool)
  // Scout room reports are pool=scout even when the one roster leader
  // (an adult rover moderator) is the reporter.
  const reportPool: Pool = roomId ? 'scout' : reporter.pool
  if (claimedPool && claimedPool !== reportPool) {
    return fail(req, env, 'You can only report within your own pool.', 403)
  }

  let reportedId: string | null = null

  if (matchId) {
    // Rover 1:1 chat: reporter must be a participant; reported is the other.
    if (reporter.pool !== 'rover') {
      return fail(req, env, 'Scouts report from inside their moderated room.', 403)
    }
    const matches = await restGet<{ member_a: string; member_b: string }>(
      env,
      `matches?id=eq.${matchId}&select=member_a,member_b&limit=1`,
    )
    const match = matches[0]
    if (!match || ![match.member_a, match.member_b].includes(reporter.id)) {
      return fail(req, env, 'You can only report your own match.', 403)
    }
    reportedId = match.member_a === reporter.id ? match.member_b : match.member_a
  } else if (roomId) {
    // Scout room: reporter must be an active room member or the moderator;
    // reported must be in the room (or be the moderator).
    const rooms = await restGet<{ id: string; moderator_id: string; active: boolean }>(
      env,
      `scout_rooms?id=eq.${roomId}&select=id,moderator_id,active&limit=1`,
    )
    const room = rooms[0]
    if (!room) return fail(req, env, 'Room not found.', 404)
    const roster = await restGet<{ member_id: string }>(
      env,
      `scout_room_members?room_id=eq.${roomId}&left_at=is.null&select=member_id`,
    )
    const inRoom = new Set(roster.map((r) => r.member_id))
    if (reporter.id !== room.moderator_id && !inRoom.has(reporter.id)) {
      return fail(req, env, 'You can only report from a room you are in.', 403)
    }
    const claimedReported = str(body.reported_id)
    if (claimedReported) {
      if (!UUID_RE.test(claimedReported)) return fail(req, env, 'Invalid reported member.', 400)
      reportedId = claimedReported
    } else {
      // UI sends a pseudonym; resolve it within this room only. Pseudonyms
      // are not unique, so an ambiguous name is an error, never a guess.
      const pseudonym = str(body.reported_pseudonym)
      if (!pseudonym) {
        return fail(req, env, 'Tell us who this report is about.', 400)
      }
      const candidateIds = [...inRoom, room.moderator_id].filter((id) => id !== reporter.id)
      if (candidateIds.length === 0) {
        return fail(req, env, 'There is nobody else in this room to report.', 400)
      }
      const candidates = await restGet<{ id: string; pseudonym: string }>(
        env,
        `members?id=in.(${candidateIds.join(',')})&select=id,pseudonym`,
      )
      const named = candidates.filter(
        (c) => c.pseudonym.toLowerCase() === pseudonym.toLowerCase(),
      )
      if (named.length === 0) {
        return fail(req, env, 'That member is not in this room.', 400)
      }
      if (named.length > 1) {
        return fail(
          req,
          env,
          'More than one member in this room uses that name. Please tell your leader directly.',
          400,
        )
      }
      reportedId = named[0].id
    }
    if (reportedId === reporter.id) {
      return fail(req, env, 'You cannot report yourself.', 400)
    }
    if (reportedId !== room.moderator_id && !inRoom.has(reportedId)) {
      return fail(req, env, 'The reported member is not in this room.', 403)
    }
  }

  // Insert via service_role; the reports guard trigger re-validates pool,
  // context and the 10/day cap in the DB.
  const ins = await fetch(`${env.SUPABASE_URL}/rest/v1/reports`, {
    method: 'POST',
    headers: {
      ...serviceHeaders(env),
      'content-type': 'application/json',
      prefer: 'return=minimal',
    },
    body: JSON.stringify({
      pool: reportPool,
      match_id: matchId,
      room_id: roomId,
      reporter_id: reporter.id,
      reported_id: reportedId,
      category,
      note,
    }),
  })
  if (!ins.ok) {
    const e = (await ins.json().catch(() => ({}))) as { message?: string }
    const message = e.message ?? 'Report failed. Please retry.'
    const status = /limit reached|at most 10/i.test(message)
      ? 429
      : /already|duplicate|unique/i.test(message)
        ? 409
        : 400
    return fail(
      req,
      env,
      status === 409
        ? 'You already have an open report about this. A moderator will review it.'
        : message,
      status,
    )
  }
  // Scout Circle: the DB trigger (migration 20261230) puts the reported
  // member on hold until moderator/admin review; tell the client so it
  // can hold them in-room immediately.
  return json(req, env, { ok: true, hold_applied: reportPool === 'scout' })
}


// ------------------------------------------------------------- moderation
const modRate = new Map<string, number[]>()
async function handleModerate(req: Request, env: Env): Promise<Response> {
  const body = await readJson(req)
  const device = req.headers.get('x-device-token') ?? ''
  if (!UUID_RE.test(device)) return fail(req, env, 'Missing device token.', 401)
  const text = str(body.text)?.slice(0, 2000)
  if (!text) return fail(req, env, 'Message text is required.', 400)
  const members = await restGet<MemberRow>(
    env,
    `members?device_token=eq.${encodeURIComponent(device)}` +
      `&select=id,pool,pseudonym,banned_at,is_moderator&limit=1`,
  )
  const member = members[0]
  if (!member) return fail(req, env, 'Unknown member. Please enter again.', 403)
  if (member.banned_at) return fail(req, env, 'This member is restricted.', 403)
  // 30 checks/minute/member: protects the free AI neuron budget.
  const now = Date.now()
  const hits = (modRate.get(member.id) ?? []).filter((t) => now - t < 60000)
  if (hits.length >= 30) return fail(req, env, 'Sending too fast. Please wait a moment.', 429)
  hits.push(now); modRate.set(member.id, hits)

  const chatControls = await loadChatControls(env)
  const rule = ruleCheck(text)
  let guard = null as ReturnType<typeof parseGuard>
  let aiStatus: 'active' | 'unavailable' | 'quota_or_error' | 'skipped_rule_severe' | 'disabled_by_admin' =
    !chatControls.ai_bot ? 'disabled_by_admin' : env.AI ? 'active' : 'unavailable'
  if (env.AI && chatControls.ai_bot && !rule?.severe) {
    try {
      const out = await env.AI.run(AI_MODEL, {
        messages: [{ role: 'user', content: text }],
        max_tokens: 32, temperature: 0,
      })
      guard = parseGuard(out)
      if (!guard) aiStatus = 'quota_or_error'
    } catch { aiStatus = 'quota_or_error' } // free quota exhausted etc.
  } else if (rule?.severe) aiStatus = 'skipped_rule_severe'

  // Prior offences (24h) for warn->block->hold escalation; table comes
  // from migration 20261230_circle_ai_admin.sql (staging). Missing
  // table = 0 priors + event_recorded:false, never a fake record.
  let priors = 0
  try {
    const since = new Date(now - 86400000).toISOString()
    const rows = await restGet<{ id: string }>(env,
      `moderation_events?member_id=eq.${member.id}&action=in.(warn,block,hold)` +
      `&created_at=gte.${since}&select=id`)
    priors = rows.length
  } catch { /* not migrated yet */ }

  const d = decide(rule, guard, priors)
  let recorded = false
  if (d.action !== 'allow') {
    try {
      const ins = await fetch(`${env.SUPABASE_URL}/rest/v1/moderation_events`, {
        method: 'POST',
        headers: { ...serviceHeaders(env), 'content-type': 'application/json', prefer: 'return=minimal' },
        body: JSON.stringify({
          source: d.source === 'rules' ? 'rules' : 'ai',
          category: d.category, member_id: member.id,
          group_id: str(body.group_id) && UUID_RE.test(str(body.group_id)!) ? str(body.group_id) : null,
          action: d.action, reason: d.reason,
        }),
      })
      recorded = ins.ok
    } catch { recorded = false }
  }
  return json(req, env, {
    ok: true, action: d.action, category: d.category, reason: d.reason,
    ai_status: aiStatus, model: env.AI ? AI_MODEL : null, event_recorded: recorded,
  })
}

// Live-support on/off: persisted server-side in KV (default OFF when
// unset/unbound, so the Tawk bubble never shows until the owner turns
// it on in /admin). Same state for every visitor and both domains.
const LIVE_SUPPORT_KEY = 'live_support_enabled'
async function liveSupportEnabled(env: Env): Promise<boolean> {
  try { return (await env.CONFIG_KV?.get(LIVE_SUPPORT_KEY)) === 'true' }
  catch { return false }
}


// Social links: Super Admin add/edit in /admin Settings, stored in KV,
// shown in the public footer via /api/public-config. https only.
const SOCIAL_LINKS_KEY = 'social_links_v1'
interface SocialLink { label: string; url: string }
async function loadSocialLinks(env: Env): Promise<SocialLink[]> {
  try {
    const raw = await env.CONFIG_KV?.get(SOCIAL_LINKS_KEY)
    const list = raw ? JSON.parse(raw) : []
    return Array.isArray(list) ? list.filter((l) =>
      l && typeof l.label === 'string' && typeof l.url === 'string' &&
      l.url.startsWith('https://')).slice(0, 12) : []
  } catch { return [] }
}

async function sendEmailVerificationLink(env: Env, email: string,
  redirect = 'https://scoutconnect.pages.dev/admin'): Promise<boolean> {
  if (!env.SUPABASE_ANON_KEY) return false
  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/otp`, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_ANON_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ email, create_user: true,
      options: { email_redirect_to: redirect } }),
  }).catch(() => null)
  return Boolean(r?.ok)
}
async function staffPasswordOk(req: Request, env: Env, email: string, code: string) {
  const bucket = `admin_login_fail:${email}:${req.headers.get('cf-connecting-ip') ?? 'unknown'}`
  if (await moderatorLockedOut(env, bucket)) return null
  const account = (await loadStaff(env)).find((m) => m.email === email)
  if (!account || account.status !== 'active' || !code) {
    await recordModeratorFailure(env, bucket); return null
  }
  let ok = timingSafeEqualHex(await sha256Hex(`${account.salt}:${email}:${code}`), account.code_hash)
  if (!ok && account.pw_hash)
    ok = await passwordHashOk(code, account.pw_hash, account.pw_algo, account.pw_salt, account.pw_iterations)
  if (!ok) { await recordModeratorFailure(env, bucket); return null }
  return account
}

async function emailFromOtpToken(env: Env, token: string): Promise<string | null> {
  if (!token || !env.SUPABASE_ANON_KEY) return null
  const u = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: env.SUPABASE_ANON_KEY, authorization: `Bearer ${token}` },
  }).catch(() => null)
  if (!u?.ok) return null
  const user = await u.json().catch(() => null) as { email?: string } | null
  return normEmail(user?.email)
}
// Invite email via Supabase Auth admin invite (built-in mailer;
// custom SMTP only raises limits/branding). Falls back to a magic
// sign-in link landing on the same password-set page. Returns what
// actually happened — never claims an email that did not send.
async function sendStaffInviteEmail(env: Env, email: string, role: string):
  Promise<{ sent: boolean; method: string }> {
  const redirect = 'https://scoutconnect.pages.dev/staff-invite'
  const r = await fetch(
    `${env.SUPABASE_URL}/auth/v1/invite?redirect_to=${encodeURIComponent(redirect)}`, {
      method: 'POST',
      headers: { ...serviceHeaders(env), 'content-type': 'application/json' },
      body: JSON.stringify({ email, data: { scout_connect_role: role } }),
    }).catch(() => null)
  if (r?.ok) return { sent: true, method: 'supabase-invite' }
  if (await sendEmailVerificationLink(env, email, redirect))
    return { sent: true, method: 'supabase-magic-link' }
  return { sent: false, method: 'none-email-limit-or-smtp' }
}

// ----------------------------------------------------------------- admin
async function handleAdmin(req: Request, env: Env, url: URL): Promise<Response> {
  const owner = normEmail(env.SUPER_ADMIN_EMAIL)
  // Whether the owner has set their own password yet. The admin UI
  // uses this to show first-time setup vs normal sign-in. Reveals
  // only a boolean, never any credential material.
  if (url.pathname === '/api/admin/super-password/status' && req.method === 'GET') {
    return json(req, env, { ok: true,
      password_set: Boolean(owner && await loadSuperPassword(env)) })
  }
  // Super Admin email OTP (Supabase Auth codes), three purposes:
  //  login  - password already set: the password must verify first
  //           (step 1), so strangers cannot spam/probe the inbox.
  //  setup  - no password yet: owner proves email control, then
  //           sets their own password. Rate-limited send.
  //  reset  - forgot password: fresh email OTP, then set a new one.
  //           Rate-limited send (global cooldown + per-IP cap).
  if ((url.pathname === '/api/admin/super-otp/send' ||
       url.pathname === '/api/admin/super-otp/verify' ||
       url.pathname === '/api/admin/super-password/set') && req.method === 'POST') {
    const body = await readJson(req)
    if (!owner || normEmail(body.email) !== owner) {
      return fail(req, env, 'Sign-in details do not match.', 403)
    }
    if (!env.SUPABASE_ANON_KEY) return fail(req, env, 'Email OTP is not configured yet.', 503)
    const record = await loadSuperPassword(env)
    const purpose = str(body.purpose) ?? (record ? 'login' : 'setup')
    if (!['login', 'setup', 'reset'].includes(purpose)) {
      return fail(req, env, 'Unknown OTP purpose.', 400)
    }
    if (purpose === 'setup' && record) {
      return fail(req, env, 'A Super Admin password is already set. Sign in, or use reset.', 409)
    }
    const ip = req.headers.get('cf-connecting-ip') ?? 'unknown'
    if (url.pathname === '/api/admin/super-password/set') {
      // Set/reset demands a FRESH OTP session for the owner email.
      const session = await verifyOtpSession(
        env, req.headers.get('x-admin-otp-token') ?? '', owner)
      const age = session?.iat != null ? Math.floor(Date.now() / 1000) - session.iat : null
      if (session?.reason === 'email_mismatch')
        return fail(req, env, 'That link belongs to a different email. Send a fresh link to your admin email and click that one.', 403)
      if (!session)
        return fail(req, env, 'That verification link expired or was already used. Send a fresh link once, click it, then set the password within 30 minutes.', 401, 'PW-LINK')
      if (age == null || age > 1800)
        return fail(req, env, 'That verification link is too old (over 30 minutes). Send a fresh link once and set the password right after clicking it.', 401, 'PW-OLD')
      const password = typeof body.password === 'string' ? body.password : ''
      if (password.length < 12 || password.length > 128) {
        return fail(req, env, 'Password must be 12-128 characters. A long phrase you remember is best.', 400)
      }
      if (password.toLowerCase().includes(owner.split('@')[0].toLowerCase())) {
        return fail(req, env, 'Password must not contain your email name.', 400)
      }
      if (!env.CONFIG_KV) return fail(req, env, 'Password storage (CONFIG_KV) is not bound yet.', 503)
      const nowIso = new Date().toISOString()
      const hashed = await hashPassword(password)
      const next: SuperPassword = {
        email: owner, salt: hashed.salt,
        hash: hashed.hash,
        iterations: hashed.iterations, algo: hashed.algo,
        created_at: record?.created_at ?? nowIso, updated_at: nowIso,
      }
      await env.CONFIG_KV.put(SUPER_PASSWORD_KEY, JSON.stringify(next))
      try { await env.CONFIG_KV.delete(`super_login_fail:${owner}:${ip}`) } catch { /* best effort */ }
      await audit(env, { role: 'system_admin', email: owner },
        record ? 'owner.password-reset' : 'owner.password-set', owner, 'ok', req)
      // From this moment the legacy ADMIN_KEY no longer signs in.
      return json(req, env, { ok: true, password_set: true,
        note: 'Password set. Sign in with your password + a fresh email code.' })
    }
    if (purpose === 'login') {
      if (!record) {
        return fail(req, env, 'No Super Admin password is set yet. Use first-time setup.', 409)
      }
      const provided = req.headers.get('x-admin-key') ?? ''
      if (!(await superPasswordOk(req, env, owner, provided, record))) {
        return fail(req, env, 'Enter your Super Admin password first.', 401)
      }
    }
    const authHeaders = { apikey: env.SUPABASE_ANON_KEY, 'content-type': 'application/json' }
    if (url.pathname.endsWith('/send')) {
      if (!(await otpSendAllowed(env, ip))) {
        return fail(req, env, 'A code was sent recently. Wait a minute, check inbox/spam, then retry.', 429)
      }
      const r = await fetch(`${env.SUPABASE_URL}/auth/v1/otp`, {
        method: 'POST', headers: authHeaders,
        // Default Supabase template is a sign-in LINK (no {{ .Token }}
        // code; template locked on free plan without custom SMTP),
        // so the link must land back on /admin where the frontend
        // captures the session token from the URL hash. If the
        // template later gains {{ .Token }}, typed codes also work.
        body: JSON.stringify({ email: owner, create_user: true,
          options: { email_redirect_to: 'https://scoutconnect.pages.dev/admin' } }),
      }).catch(() => null)
      if (!r?.ok) {
        const e = await r?.json().catch(() => ({})) as { msg?: string; message?: string }
        return fail(req, env, e?.msg ?? e?.message ?? 'Could not send the email code. Please retry.', 502)
      }
      return json(req, env, { ok: true, purpose }) // never echo the owner email
    }
    const code = str(body.code)
    if (!code || !/^\d{6,8}$/.test(code)) {
      return fail(req, env, 'Enter the code from your email.', 400)
    }
    const failBucket = `super_otp_fail:${owner}:${ip}`
    if (purpose !== 'login' && await moderatorLockedOut(env, failBucket)) {
      return fail(req, env, 'Too many wrong codes. Wait 15 minutes, then request a new code.', 429)
    }
    const r = await fetch(`${env.SUPABASE_URL}/auth/v1/verify`, {
      method: 'POST', headers: authHeaders,
      body: JSON.stringify({ type: 'email', email: owner, token: code }),
    }).catch(() => null)
    const session = await r?.json().catch(() => null) as
      { access_token?: string; user?: { email?: string } } | null
    if (!r?.ok || !session?.access_token ||
        normEmail(session.user?.email) !== owner) {
      if (purpose !== 'login') await recordModeratorFailure(env, failBucket)
      return fail(req, env, 'That code is wrong or expired. Request a new one.', 401)
    }
    try { await env.CONFIG_KV?.delete(failBucket) } catch { /* best effort */ }
    return json(req, env, { ok: true, otp_token: session.access_token, purpose })
  }
  if ((url.pathname === '/api/admin/staff-otp/send' ||
       url.pathname === '/api/admin/staff-password/reset-send' ||
       url.pathname === '/api/admin/staff-password/reset-set') && req.method === 'POST') {
    const body = await readJson(req); const email = normEmail(body.email)
    const ip = req.headers.get('cf-connecting-ip') ?? 'unknown'
    if (!email) return fail(req, env, 'A valid staff email is required.', 400)
    if (url.pathname.endsWith('/reset-set')) {
      const session = await verifyOtpSession(env, req.headers.get('x-admin-otp-token') ?? '', email)
      const age = session?.iat != null ? Math.floor(Date.now() / 1000) - session.iat : null
      if (session?.reason === 'email_mismatch') return fail(req, env, 'That link belongs to a different email.', 403)
      if (!session) return fail(req, env, 'That verification link expired or was already used. Send a fresh link once.', 401)
      if (age == null || age > 1800) return fail(req, env, 'That verification link is too old (over 30 minutes). Send a fresh link once.', 401)
      const password = typeof body.password === 'string' ? body.password : ''
      if (password.length < 12 || password.length > 128)
        return fail(req, env, 'Password must be 12-128 characters.', 400)
      const list = await loadStaff(env); const acct = list.find((m) => m.email === email)
      if (!acct || acct.status !== 'active') return fail(req, env, 'Staff account not found or suspended.', 403)
      const hashed = await hashPassword(password)
      acct.pw_salt = hashed.salt; acct.pw_iterations = hashed.iterations; acct.pw_algo = hashed.algo
      acct.pw_hash = hashed.hash; acct.updated_at = new Date().toISOString()
      await saveStaff(env, list)
      await audit(env, { role: acct.role, email }, 'staff.password-reset', email, 'ok', req)
      return json(req, env, { ok: true, note: 'Password reset. Sign in with email + password + verification link.' })
    }
    if (url.pathname.endsWith('/staff-otp/send')) {
      const account = await staffPasswordOk(req, env, email, req.headers.get('x-admin-key') ?? '')
      if (!account) {
        await audit(env, { role: 'moderator', email }, 'login.failed', email, 'staff password mismatch', req)
        return fail(req, env, 'Sign-in details do not match.', 401)
      }
    } else {
      const account = (await loadStaff(env)).find((m) => m.email === email)
      if (!account || account.status !== 'active')
        return json(req, env, { ok: true, note: 'If that staff email exists, a verification link was sent.' })
    }
    if (!(await otpSendAllowed(env, `${ip}:${email}`)))
      return fail(req, env, 'A link was sent recently. Wait a minute, check inbox/spam, then retry.', 429)
    if (!(await sendEmailVerificationLink(env, email)))
      return fail(req, env, 'Could not send the verification link. Email limit may be reached; wait and retry.', 502)
    return json(req, env, { ok: true, note: 'Verification link sent. Click it in your email, then sign in.' })
  }
  if ((url.pathname === '/api/admin/staff/invite-info' ||
       url.pathname === '/api/admin/staff/accept') && req.method === 'POST') {
    const body = await readJson(req)
    const tokenEmail = await emailFromOtpToken(env, req.headers.get('x-admin-otp-token') ?? '')
    const email = normEmail(body.email) ?? tokenEmail
    const invite = str(body.invite_code) ?? ''
    if (!email || (!invite && !tokenEmail))
      return fail(req, env, 'Open the invite link from your email.', 400)
    if (tokenEmail && tokenEmail !== email)
      return fail(req, env, 'This invite link belongs to a different email.', 403)
    const bucket = `staff_invite_fail:${email}:${req.headers.get('cf-connecting-ip') ?? 'unknown'}`
    if (await moderatorLockedOut(env, bucket))
      return fail(req, env, 'Too many wrong invite attempts. Wait 15 minutes.', 429)
    const list = await loadStaff(env); const acct = list.find(m=>m.email===email)
    if (!acct || acct.status!=='invited' || !acct.invite_hash) {
      await recordModeratorFailure(env, bucket)
      return fail(req, env, 'Invite not found or already used.', 403)
    }
    if (acct.invite_expires && Date.now() > Date.parse(acct.invite_expires))
      return fail(req, env, 'Invite expired. Ask the System Admin for a new one.', 403)
    const codeOk = invite
      ? timingSafeEqualHex(await sha256Hex(`${acct.salt}:${email}:${invite}`), acct.invite_hash)
      : Boolean(tokenEmail)
    if (!codeOk) {
      await recordModeratorFailure(env, bucket)
      return fail(req, env, 'Invite link does not match.', 403)
    }
    if (url.pathname.endsWith('/invite-info')) {
      return json(req, env, { ok:true, email, role:acct.role, staff_id:acct.id,
        invite_expires:acct.invite_expires ?? null })
    }
    const password = typeof body.password==='string'?body.password:''
    if (password.length < 12 || password.length > 128) return fail(req, env, 'Password must be 12-128 characters.', 400)
    const hashed = await hashPassword(password)
    acct.pw_salt = hashed.salt
    acct.pw_iterations = hashed.iterations
    acct.pw_algo = hashed.algo
    acct.pw_hash = hashed.hash
    acct.status='active'; delete acct.invite_hash; delete acct.invite_expires
    acct.updated_at=new Date().toISOString(); await saveStaff(env,list)
    try { await env.CONFIG_KV?.delete(bucket) } catch {}
    await audit(env,{role:acct.role,email},'staff.accept',email,'ok',req)
    return json(req, env, { ok:true, role:acct.role, email,
      note:'Account active. Sign in with your email + password + verification link.' })
  }
  const identity = await adminIdentity(req, env)
  if (!identity) {
    if (url.pathname === '/api/admin/session/login') {
      const attempted = normEmail(req.headers.get('x-admin-email')) ?? 'unknown'
      await audit(env, { role: 'moderator', email: attempted }, 'login.failed', attempted,
        'credentials or email verification mismatch', req)
    }
    return fail(req, env, 'Admin sign-in required (email + password + email verification link).', 401)
  }
  if (url.pathname === '/api/admin/session/login' && req.method === 'POST') {
    const session = await issueAdminSession(env, identity)
    await audit(env, identity, 'login.success', identity.email ?? 'owner', 'ok', req)
    return json(req, env, { ok: true, role: identity.role, email: identity.email,
      staff_id: identity.staff_id ?? null, session_token: session.token,
      session_expires_at: session.expires_at })
  }
  if (url.pathname === '/api/admin/session/refresh' && req.method === 'POST') {
    if (!req.headers.get('x-admin-session') || !identity.auth_time)
      return fail(req, env, 'Session refresh requires a signed-in session.', 401)
    const session = await issueAdminSession(env, identity, identity.auth_time)
    return json(req, env, { ok: true, session_token: session.token,
      session_expires_at: session.expires_at })
  }
  if (url.pathname === '/api/admin/session/logout' && req.method === 'POST') {
    await audit(env, identity, 'logout', identity.email ?? 'owner', 'ok', req)
    return json(req, env, { ok: true })
  }
  const path = url.pathname
  const isSuper = identity.role === 'system_admin'
  if (!roleAllowed(identity.role, path, req.method)) {
    return fail(req, env, 'Your role does not have access to this control.', 403)
  }
  if (path === '/api/admin/me' && req.method === 'GET') {
    return json(req, env, { ok: true, role: identity.role, email: identity.email,
      full_control: isSuper, rank: ROLE_RANK[identity.role] })
  }
  if (path === '/api/admin/staff' && req.method === 'GET') {
    const list = await loadStaff(env)
    return json(req, env, { ok:true, staff:list.map(m=>({id:m.id,email:m.email,role:m.role,
      status:m.status,created_at:m.created_at,updated_at:m.updated_at??null,invite_expires:m.invite_expires??null})) })
  }
  if (path === '/api/admin/audit' && req.method === 'GET') {
    return json(req, env, { ok:true, audit: await loadAudit(env) })
  }
  if (path === '/api/admin/chat-controls' && req.method === 'GET') {
    return json(req, env, { ok:true, chat_controls: await loadChatControls(env) })
  }
  if (path === '/api/admin/events' && req.method === 'GET') {
    return json(req, env, { ok:true, events: await loadEvents(env) })
  }
  if (path === '/api/admin/members' && req.method === 'GET') {
    const q=(url.searchParams.get('q')??'').trim().slice(0,64)
    const base='members?select=id,pseudonym,country,pool,is_moderator,strikes,banned_at,hold_at,last_seen_at,created_at&order=created_at.desc&limit=50'
    let rows:unknown[]=[]
    try{ rows = q && UUID_RE.test(q) ? await restGet(env,`${base}&id=eq.${q}`)
      : q ? await restGet(env,`${base}&pseudonym=ilike.*${encodeURIComponent(q)}*`)
      : await restGet(env,base) }catch{ rows=[] }
    return json(req, env, { ok:true, members:rows, note:'Anonymous members only — no emails/names exist by design.' })
  }
  if (path === '/api/admin/moderator-accounts' && req.method === 'GET') {
    const list = await loadModerators(env)
    return json(req, env, { ok: true, moderators: list.map((m) => ({
      email: m.email, created_at: m.created_at })) })
  }
  if (path.startsWith('/api/admin/circle/')) {
    // Proxy so the ADMIN_KEY is never shared with moderators; the
    // allow-list above already limited moderator circle actions.
    const circleBase = (env.CIRCLE_API_URL ?? 'https://scout-circle-staging.rubo.workers.dev').replace(/\/+$/, '')
    const sub = path.slice('/api/admin/circle/'.length)
    if (!['reports', 'resolve', 'release-hold', 'close-group'].includes(sub)) {
      return fail(req, env, 'Not found', 404)
    }
    const upstreamReq = new Request(`${circleBase}/circle/admin/${sub}`, {
      method: req.method,
      headers: { 'content-type': 'application/json', 'x-admin-key': env.ADMIN_KEY },
      body: req.method === 'POST' ? await req.text() : undefined,
    })
    // Service binding: a plain fetch to another workers.dev Worker on
    // the same account does not invoke it (404).
    const upstream = env.CIRCLE_WORKER
      ? await env.CIRCLE_WORKER.fetch(upstreamReq)
      : await fetch(upstreamReq)
    const data = await upstream.json().catch(() => ({}))
    if (req.method === 'POST' && upstream.ok)
      await audit(env, identity, `circle.${sub}`, 'Scout Circle', 'ok', req)
    return json(req, env, data, upstream.status)
  }

  if (path === '/api/admin/overview' && req.method === 'GET') {
    // public_stats RPC is the honest realtime source (direct members
    // SELECT is denied by design, RPC-only pattern).
    const [stats, moderators] = await Promise.all([
      // public_stats is granted to anon/authenticated only (not
      // service_role), so call it with the public anon key.
      (async (): Promise<Record<string, unknown> | null> => {
        if (!env.SUPABASE_ANON_KEY) return null
        const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/public_stats`, {
          method: 'POST',
          headers: { apikey: env.SUPABASE_ANON_KEY,
            authorization: `Bearer ${env.SUPABASE_ANON_KEY}`,
            'content-type': 'application/json' },
          body: '{}',
        }).catch(() => null)
        return r?.ok ? await r.json().catch(() => null) : null
      })(),
      loadModerators(env),
    ])
    const num = (v: unknown) => typeof v === 'number' ? v : null
    return json(req, env, { ok: true,
      active_5m: num(stats?.online),
      scouts_online: num(stats?.scouts_online),
      rovers_online: num(stats?.rovers_online),
      friends_today: num(stats?.friends_today),
      friend_requests_pending: await restCount(env,'friend_requests?select=id&status=eq.pending'),
      friend_requests_today: await restCount(env,
        `friend_requests?select=id&created_at=gte.${new Date().toISOString().slice(0,10)}T00:00:00Z`),
      friendships_total: await restCount(env,'friend_requests?select=id&status=eq.accepted'),
      total_members: await restCount(env,'members?select=id'),
      banned_members: await restCount(env,'members?select=id&banned_at=not.is.null'),
      held_members: await restCount(env,'members?select=id&hold_at=not.is.null'),
      pending_reports: await restCount(env,'reports?select=id&resolved_at=is.null'),
      active_matches: await restCount(env,'matches?select=id&status=eq.active'),
      chat_controls: await loadChatControls(env),
      moderator_accounts: ROLE_RANK[identity.role]>=3 ? (await loadStaff(env)).length : null,
      live_support_enabled: await liveSupportEnabled(env),
      generated_at: new Date().toISOString() })
  }
  if (path === '/api/admin/reports' && req.method === 'GET') {
    const poolParam = url.searchParams.get('pool')
    const pool = poolParam === 'scout' || poolParam === 'rover' ? poolParam : null
    if (poolParam && !pool) return fail(req, env, 'Unknown pool filter.', 400)
    const [reports, daily, rooms] = await Promise.all([
      rpc(env, 'admin_list_reports', { p_pool: pool }),
      rpc(env, 'admin_daily_report_counts', { p_days: 7 }),
      rpc(env, 'admin_rooms_without_moderator', {}),
    ])
    return json(req, env, { ok: true, reports, daily, rooms_without_moderator: rooms })
  }
  if (path === '/api/admin/ai-moderation' && req.method === 'GET') {
    let events: unknown = null
    try {
      events = await restGet(env,
        'moderation_events?select=id,source,category,action,reason,review_status,created_at' +
        '&order=created_at.desc&limit=50')
    } catch { events = null } // migration not run yet: honest null
    return json(req, env, {
      ok: true,
      ai_binding: Boolean(env.AI),
      model: env.AI ? AI_MODEL : null,
      free_tier: 'Workers AI 10,000 neurons/day; rules fallback on quota',
      events, events_table_migrated: events !== null,
    })
  }
  if (path === '/api/admin/daily' && req.method === 'GET') {
    const days = Math.min(Math.max(Number(url.searchParams.get('days') ?? 7) || 7, 1), 90)
    return json(req, env, {
      ok: true,
      daily: await rpc(env, 'admin_daily_report_counts', { p_days: days }),
    })
  }
  if (
    (path === '/api/admin/rooms' || path === '/api/admin/rooms/without-moderator') &&
    req.method === 'GET'
  ) {
    const rooms = await rpc(env, 'admin_rooms_without_moderator', {})
    return json(req, env, { ok: true, rooms_without_moderator: rooms, rooms })
  }
  if (path === '/api/admin/moderators' && req.method === 'GET') {
    return json(req, env, {
      ok: true,
      moderators: await rpc(env, 'admin_list_moderators', {}),
    })
  }
  if (path === '/api/admin/config' && req.method === 'GET') {
    // app_config table read may be privilege-denied for service_role;
    // never let that hide the live-support switch state from admin.
    const rows = await restGet<{ jamboree_mode: boolean; event_tag: string | null }>(
      env,
      'app_config?id=eq.true&select=jamboree_mode,event_tag&limit=1',
    ).catch(() => [])
    return json(req, env, {
      ...(rows[0] ?? { jamboree_mode: false, event_tag: null }),
      live_support_enabled: await liveSupportEnabled(env),
      social_links: await loadSocialLinks(env),
    })
  }
  if (req.method !== 'POST') return fail(req, env, 'Not found', 404)
  const body = await readJson(req)

  if (path === '/api/admin/chat-controls') {
    const cur = await loadChatControls(env)
    const next: ChatControls = { live_chat: typeof body.live_chat==='boolean'?body.live_chat:cur.live_chat,
      new_conversation: typeof body.new_conversation==='boolean'?body.new_conversation:cur.new_conversation,
      ai_bot: typeof body.ai_bot==='boolean'?body.ai_bot:cur.ai_bot,
      maintenance: typeof body.maintenance==='boolean'?body.maintenance:cur.maintenance,
      message: str(body.message)?.slice(0,200) ?? cur.message }
    if (!env.CONFIG_KV) return fail(req, env, 'Chat-control storage (CONFIG_KV) is not bound yet.', 503)
    await env.CONFIG_KV.put(CHAT_CONTROLS_KEY, JSON.stringify(next))
    await audit(env, identity, 'chat-controls', JSON.stringify(next), 'ok', req)
    return json(req, env, { ok:true, chat_controls: next })
  }
  if (path === '/api/admin/events' || path === '/api/admin/events/status' || path === '/api/admin/events/delete') {
    if (!env.CONFIG_KV) return fail(req, env, 'Event storage (CONFIG_KV) is not bound yet.', 503)
    const events = await loadEvents(env)
    if (path.endsWith('/delete')) {
      const ev = events.find(e=>e.id===str(body.id))
      if (!ev) return fail(req, env, 'Event not found.', 404)
      const next = events.filter(e=>e.id!==ev.id)
      await env.CONFIG_KV.put(EVENTS_KEY, JSON.stringify(next))
      if (ev.status==='active') { try{ await rpc(env,'admin_set_event_mode',{p_enabled:false,p_event_tag:null}) }catch{} }
      await audit(env, identity, 'event.delete', ev.tag, 'ok', req)
      return json(req, env, { ok:true, events:next })
    }
    if (path.endsWith('/status')) {
      const ev = events.find(e=>e.id===str(body.id))
      if (!ev) return fail(req, env, 'Event not found.', 404)
      const st = str(body.status); if (!st || !['draft','active','ended'].includes(st)) return fail(req, env, 'Invalid status.', 400)
      ev.status = st as AdminEvent['status']
      await env.CONFIG_KV.put(EVENTS_KEY, JSON.stringify(events))
      if (st==='active') { try{ await rpc(env,'admin_set_event_mode',{p_enabled:true,p_event_tag:ev.tag}) }catch{} }
      if (st==='ended') { try{ await rpc(env,'admin_set_event_mode',{p_enabled:false,p_event_tag:null}) }catch{} }
      await audit(env, identity, 'event.status', `${ev.tag}:${st}`, 'ok', req)
      return json(req, env, { ok:true, events })
    }
    const name=str(body.name)?.slice(0,80); const tag=str(body.tag)?.slice(0,64)
    if (!name || !tag) return fail(req, env, 'Event name and tag are required.', 400)
    const ev:AdminEvent={id:'evt_'+randomCode(8).toLowerCase(),name,tag,status:'draft',
      starts_at:str(body.starts_at),created_at:new Date().toISOString()}
    events.unshift(ev); await env.CONFIG_KV.put(EVENTS_KEY, JSON.stringify(events.slice(0,50)))
    await audit(env, identity, 'event.create', tag, 'ok', req)
    return json(req, env, { ok:true, event:ev, events })
  }
  if (path === '/api/admin/staff/invite' || path === '/api/admin/staff/suspend' ||
      path === '/api/admin/staff/remove' || path === '/api/admin/staff/revoke-invite') {
    const email = normEmail(body.email)
    if (!email) return fail(req, env, 'A valid staff email is required.', 400)
    if (owner && email === owner) return fail(req, env, 'The System Admin owner account cannot be changed here.', 400)
    const list = await loadStaff(env); const existing = list.find(m=>m.email===email)
    if (path.endsWith('/invite')) {
      const role = str(body.role)
      if (!role || !['super_admin','admin','moderator'].includes(role)) return fail(req, env, 'Choose Super Admin, Admin or Moderator.', 400)
      if (identity.role!=='system_admin' && role==='super_admin')
        return fail(req, env, 'Only the System Admin can create a Super Admin.', 403)
      if (existing && ROLE_RANK[existing.role]>=ROLE_RANK[identity.role] && identity.role!=='system_admin')
        return fail(req, env, 'You cannot manage staff at or above your role.', 403)
      const days = Math.min(Math.max(Number(body.expires_days??7)||7,1),30)
      const inviteCode = randomCode(); const salt = randomCode(12)
      const acct:StaffAccount={id:existing?.id??('staff_'+randomCode(8).toLowerCase()),email,
        role:role as StaffAccount['role'],status:'invited',salt,
        code_hash: await sha256Hex(`${salt}:${email}:${randomCode()}`),
        invite_hash: await sha256Hex(`${salt}:${email}:${inviteCode}`),
        invite_expires:new Date(Date.now()+days*86400000).toISOString(),
        created_at:existing?.created_at??new Date().toISOString(),updated_at:new Date().toISOString()}
      await saveStaff(env,[...list.filter(m=>m.email!==email),acct])
      const inviteLink = `https://scoutconnect.pages.dev/staff-invite#email=${encodeURIComponent(email)}&code=${encodeURIComponent(inviteCode)}`
      const mail = await sendStaffInviteEmail(env, email, role)
      await audit(env,identity,'staff.invite',`${email}:${role}:${mail.method}`,'ok',req)
      return json(req, env, { ok:true,email,role,invite_code:inviteCode,invite_link:inviteLink,
        email_sent:mail.sent,email_method:mail.method,expires_at:acct.invite_expires,
        note: mail.sent
          ? 'Invite email sent — the link opens the Scout Connect password-set page. Copyable link is the fallback.'
          : 'Invite email could NOT be sent (built-in email limit; custom SMTP raises it). Share the copyable invite link privately.' })
    }
    if (!existing) return fail(req, env, 'Staff account not found.', 404)
    if (identity.role!=='system_admin' && ROLE_RANK[existing.role]>=ROLE_RANK[identity.role])
      return fail(req, env, 'You cannot manage staff at or above your role.', 403)
    if (path.endsWith('/suspend')) {
      existing.status = body.suspended===false ? 'active' : 'suspended'
      existing.updated_at=new Date().toISOString(); await saveStaff(env,list)
      await audit(env,identity,'staff.'+existing.status,email,'ok',req)
      return json(req, env, { ok:true,email,status:existing.status,note:'Checked every request — takes effect immediately.' })
    }
    await saveStaff(env,list.filter(m=>m.email!==email))
    await audit(env,identity,path.endsWith('/remove')?'staff.remove':'staff.revoke-invite',email,'ok',req)
    return json(req, env, { ok:true,email,removed:true })
  }
  if (path === '/api/admin/members/warn') {
    const memberId=str(body.member_id)
    if (!memberId || !UUID_RE.test(memberId)) return fail(req, env, 'A valid member_id is required.', 400)
    let recorded=false
    try{ const ins=await fetch(`${env.SUPABASE_URL}/rest/v1/moderation_events`,{method:'POST',
      headers:{...serviceHeaders(env),'content-type':'application/json',prefer:'return=minimal'},
      body:JSON.stringify({source:'rules',category:'other',member_id:memberId,action:'warn',
        reason:(str(body.note)?.slice(0,300)??'Staff warning')})}); recorded=ins.ok }catch{}
    await audit(env,identity,'member.warn',memberId,'ok',req)
    return json(req, env, { ok:true, recorded })
  }
  if (path === '/api/admin/moderator-accounts/add') {
    const email = normEmail(body.email)
    if (!email) return fail(req, env, 'A valid moderator email is required.', 400)
    if (owner && email === owner) {
      return fail(req, env, 'The Super Admin email cannot be a moderator account.', 400)
    }
    const list = await loadModerators(env)
    const accessCode = randomCode()
    const salt = randomCode(12)
    const account: ModeratorAccount = {
      email, salt,
      code_hash: await sha256Hex(`${salt}:${email}:${accessCode}`),
      created_at: new Date().toISOString(),
    }
    await saveModerators(env, [...list.filter((m) => m.email !== email), account])
    await audit(env, identity, 'moderator.add', email, 'ok', req)
    // The code is returned ONCE for the Super Admin to share privately;
    // only its hash is stored. Re-adding rotates the code.
    return json(req, env, { ok: true, email, access_code: accessCode,
      note: 'Share this code privately with the moderator. It is shown once.' })
  }
  if (path === '/api/admin/moderator-accounts/remove') {
    const email = normEmail(body.email)
    if (!email) return fail(req, env, 'A valid moderator email is required.', 400)
    const list = await loadModerators(env)
    await saveModerators(env, list.filter((m) => m.email !== email))
    await audit(env, identity, 'moderator.remove', email, 'ok', req)
    return json(req, env, { ok: true, email, removed: list.some((m) => m.email === email) })
  }
  if (path === '/api/admin/config') {
    const result = await rpc(env, 'admin_set_event_mode', {
      p_enabled: body.jamboree_mode === true,
      p_event_tag: str(body.event_tag),
    })
    await audit(env, identity, 'event-mode', `${body.jamboree_mode === true}:${str(body.event_tag) ?? ''}`, 'ok', req)
    return json(req, env, result)
  }
  if (path === '/api/admin/social-links') {
    if (!Array.isArray(body.links) || body.links.length > 12) {
      return fail(req, env, 'links must be an array of at most 12 items.', 400)
    }
    const links: SocialLink[] = []
    for (const item of body.links as Array<Record<string, unknown>>) {
      const label = str(item?.label)?.slice(0, 40)
      const url = str(item?.url)
      let parsed: URL | null = null
      try { parsed = url ? new URL(url) : null } catch { parsed = null }
      if (!label || !parsed || parsed.protocol !== 'https:') {
        return fail(req, env, 'Each social link needs a label and a valid https:// URL.', 400)
      }
      links.push({ label, url: parsed.toString() })
    }
    if (!env.CONFIG_KV) return fail(req, env, 'Social-link storage (CONFIG_KV) is not bound yet.', 503)
    await env.CONFIG_KV.put(SOCIAL_LINKS_KEY, JSON.stringify(links))
    await audit(env, identity, 'social-links', `${links.length} links`, 'ok', req)
    return json(req, env, { ok: true, social_links: links })
  }
  if (path === '/api/admin/live-support') {
    if (typeof body.enabled !== 'boolean') {
      return fail(req, env, 'enabled must be true or false.', 400)
    }
    if (!env.CONFIG_KV) {
      return fail(req, env, 'Live-support storage (CONFIG_KV) is not bound yet.', 503)
    }
    await env.CONFIG_KV.put(LIVE_SUPPORT_KEY, body.enabled ? 'true' : 'false')
    await audit(env, identity, 'live-support', body.enabled ? 'on' : 'off', 'ok', req)
    return json(req, env, { ok: true, live_support_enabled: body.enabled })
  }
  if (path === '/api/admin/moderators/set') {
    const memberId = str(body.member_id)
    if (!memberId || !UUID_RE.test(memberId)) {
      return fail(req, env, 'A valid member_id is required.', 400)
    }
    if (typeof body.is_moderator !== 'boolean') {
      return fail(req, env, 'is_moderator must be true or false.', 400)
    }
    const result = await rpc(env, 'admin_set_moderator', {
      p_member_id: memberId, p_is_moderator: body.is_moderator,
    })
    await audit(env, identity, 'member.moderator-flag', `${memberId}:${body.is_moderator}`, 'ok', req)
    return json(req, env, result)
  }
  if (path === '/api/admin/member-restriction' || path === '/api/admin/members/restriction') {
    const memberId = str(body.member_id)
    if (!memberId || !UUID_RE.test(memberId)) {
      return fail(req, env, 'A valid member_id is required.', 400)
    }
    if (typeof body.banned !== 'boolean' || typeof body.held !== 'boolean') {
      return fail(req, env, 'banned and held must be true or false.', 400)
    }
    const result = await rpc(env, 'admin_set_member_restriction', {
      p_member_id: memberId, p_banned: body.banned, p_held: body.held,
    })
    await audit(env, identity, 'member.restriction', `${memberId} banned=${body.banned} held=${body.held}`, 'ok', req)
    return json(req, env, result)
  }
  if (path === '/api/admin/rooms/create') {
    const moderatorId = str(body.moderator_id)
    if (!moderatorId || !UUID_RE.test(moderatorId)) {
      return fail(req, env, 'A valid moderator_id is required.', 400)
    }
    const result = await rpc(env, 'admin_create_scout_room', {
      p_moderator_id: moderatorId,
      p_title: str(body.title)?.slice(0, 80) ?? null,
      p_unit_code: str(body.unit_code)?.slice(0, 64) ?? null,
    })
    await audit(env, identity, 'room.create', moderatorId, 'ok', req)
    return json(req, env, result)
  }
  if (path === '/api/admin/rooms/close') {
    const roomId = str(body.room_id)
    if (!roomId || !UUID_RE.test(roomId)) {
      return fail(req, env, 'A valid room_id is required.', 400)
    }
    const result = await rpc(env, 'admin_close_scout_room', { p_room_id: roomId })
    await audit(env, identity, 'room.close', roomId, 'ok', req)
    return json(req, env, result)
  }
  if (path === '/api/admin/leaderboard/refresh') {
    const rows = await rpc(env, 'refresh_unit_leaderboard', {})
    await audit(env, identity, 'leaderboard.refresh', 'unit leaderboard', 'ok', req)
    return json(req, env, { ok: true, rows_refreshed: rows })
  }
  const reportId = str(body.report_id) ?? str(body.id)
  if (!reportId || !UUID_RE.test(reportId)) {
    return fail(req, env, 'A valid report_id is required.', 400)
  }
  if (path === '/api/admin/strike' || path === '/api/admin/strike-only') {
    const result = await rpc(env, 'admin_add_strike', {
      p_report_id: reportId,
      p_resolve: path === '/api/admin/strike',
    })
    await audit(env, identity, 'report.strike', reportId, 'ok', req)
    return json(req, env, result)
  }
  if (path === '/api/admin/resolve') {
    const result = await rpc(env, 'admin_resolve_report', { p_report_id: reportId })
    await audit(env, identity, 'report.resolve', reportId, 'ok', req)
    return json(req, env, result)
  }
  if (path === '/api/admin/release-hold') {
    const result = await rpc(env, 'admin_release_hold', { p_report_id: reportId })
    await audit(env, identity, 'report.release-hold', reportId, 'ok', req)
    return json(req, env, result)
  }
  return fail(req, env, 'Not found', 404)
}

// 1:1 matching gate: the app no longer calls find_match directly.
// Chat controls are checked server-side on every matching attempt,
// then the Worker forwards the caller's own device token to the
// Supabase RPC (which still enforces pool/ban/block/country rules).
async function handleMatchFind(req: Request, env: Env): Promise<Response> {
  const device = req.headers.get('x-device-token') ?? ''
  if (!UUID_RE.test(device)) return fail(req, env, 'Missing device token.', 401)
  const controls = await loadChatControls(env)
  if (controls.maintenance || !controls.live_chat || !controls.new_conversation) {
    return fail(req, env, controls.message || 'Chat is briefly paused. Please try again soon.', 503)
  }
  if (!env.SUPABASE_ANON_KEY) return fail(req, env, 'Matching is not configured yet.', 503)
  const body = await readJson(req)
  const country = str(body.country_filter)?.toUpperCase() ?? null
  const tag = str(body.event_tag)?.slice(0, 64) ?? null
  if (country && !/^[A-Z]{2}$/.test(country)) return fail(req, env, 'Invalid country filter.', 400)
  const args: Record<string, unknown> = { p_country_filter: country }
  if (tag) args.p_event_tag = tag
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/find_match`, {
    method: 'POST',
    headers: { apikey: env.SUPABASE_ANON_KEY,
      authorization: `Bearer ${env.SUPABASE_ANON_KEY}`,
      'content-type': 'application/json', 'x-device-token': device },
    body: JSON.stringify(args),
  }).catch(() => null)
  const data = await r?.json().catch(() => null) as
    { message?: string; code?: string } | unknown
  if (!r?.ok) {
    const message = (data as { message?: string })?.message ?? ''
    if (/banned|restricted|hold/i.test(message))
      return fail(req, env, 'This member is restricted.', 403)
    if (/Scouts cannot use 1:1/i.test(message))
      return fail(req, env, 'Scouts join Campfire Circle groups, not 1:1 matching.', 403)
    console.error('find_match failed', message)
    return fail(req, env, 'Matching hiccup — please try again.', 502)
  }
  return json(req, env, { ok: true, match: data ?? null })
}

// ------------------------------------------------------------------ main
export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(req, env) })
    }
    try {
      if (url.pathname === '/api/health' && req.method === 'GET') {
        return json(req, env, {
          ok: true,
          supabase_url: Boolean(env.SUPABASE_URL),
          service_role_key: secretReady(env.SUPABASE_SERVICE_ROLE_KEY),
          turnstile_secret: secretReady(env.TURNSTILE_SECRET_KEY),
          admin_key: secretReady(env.ADMIN_KEY),
          ai_binding: Boolean(env.AI),
          config_kv: Boolean(env.CONFIG_KV),
          super_admin_password_set: Boolean(await loadSuperPassword(env)),
          ai_model: env.AI ? AI_MODEL : null,
          report_admin_ready: Boolean(env.SUPABASE_URL) &&
            secretReady(env.SUPABASE_SERVICE_ROLE_KEY) &&
            secretReady(env.TURNSTILE_SECRET_KEY) &&
            secretReady(env.ADMIN_KEY),
        })
      }
      if (!env.SUPABASE_URL) {
        return fail(req, env, 'Worker is not configured yet.', 503)
      }
      // /api/moderate also needs the service role: it resolves the
      // member from the device token before any rule/AI check.
      if ((url.pathname === '/api/report' ||
           url.pathname === '/api/moderate' ||
           url.pathname.startsWith('/api/admin/')) &&
          !secretReady(env.SUPABASE_SERVICE_ROLE_KEY)) {
        return fail(
          req, env,
          'Backend secret is not configured yet. ' +
            'Set SUPABASE_SERVICE_ROLE_KEY as a Worker secret.',
          503,
        )
      }
      if (url.pathname.startsWith('/api/admin/') &&
          !secretReady(env.ADMIN_KEY)) {
        return fail(req, env, 'Admin key secret is not configured yet.', 503)
      }
      if (url.pathname === '/api/public-config' && req.method === 'GET') {
        return json(req, env, {
          ok: true,
          live_support_enabled: await liveSupportEnabled(env),
          social_links: await loadSocialLinks(env),
          chat_controls: await loadChatControls(env),
        })
      }
      if (url.pathname === '/api/turnstile/verify' && req.method === 'POST') {
        const body = await readJson(req)
        const token = str(body.token) ?? str(body.turnstile_token) ?? ''
        // Server-to-server callers (Circle Worker): omit remoteip
        // entirely (optional; mobile NAT/dual-stack IP mismatch made
        // siteverify fail after widget success). Direct browser calls
        // also omit it for the same reason.
        const ip = null
        const ok = await verifyTurnstile(env, token, ip)
        return ok
          ? json(req, env, { ok: true })
          : fail(req, env, 'Bot check failed. Please try the verification again.', 403)
      }
      if (url.pathname === '/api/match/find' && req.method === 'POST') {
        return await handleMatchFind(req, env)
      }
      if (url.pathname === '/api/moderate' && req.method === 'POST') {
        return await handleModerate(req, env)
      }
      if (url.pathname === '/api/report' && req.method === 'POST') {
        return await handleReport(req, env)
      }
      if (url.pathname.startsWith('/api/admin/')) {
        return await handleAdmin(req, env, url)
      }
      return fail(req, env, 'Not found', 404)
    } catch (e) {
      // Client-input errors are safe to show; internal errors (RPC /
      // upstream messages) are logged server-side only, never leaked.
      const msg = e instanceof Error ? e.message : ''
      if (msg === 'Request body too large.' || msg === 'Expected a JSON object body.')
        return fail(req, env, msg, 400)
      console.error('worker error', msg)
      return fail(req, env, 'Server error. Please try again.', 500, 'SRV-500')
    }
  },

  // Weekly unit-leaderboard refresh (cron trigger in wrangler.toml).
  async scheduled(
    _event: unknown,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(
      rpc(env, 'refresh_unit_leaderboard', {}).catch((e: unknown) => {
        console.error(
          'refresh_unit_leaderboard failed:',
          e instanceof Error ? e.message : e,
        )
      }),
    )
  },
}
