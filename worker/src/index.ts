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
//   POST /api/admin/rooms/create          { moderator_id, title, unit_code }
//   POST /api/admin/rooms/close           { room_id }
//   POST /api/moderate           device-token checked message check:
//                                rules first, then Workers AI llama-guard
//                                (free tier); quota/unavailable -> rules
//                                fallback with honest ai_status
//   GET  /api/admin/ai-moderation  AI status + recent moderation events
//   GET  /api/health                      configured booleans (no secrets)
// Admin routes require the x-admin-key header (constant-time compared).
// Cron (wrangler.toml): Mondays 00:05 UTC refresh_unit_leaderboard().

import { AI_MODEL, decide, parseGuard, ruleCheck } from './moderation'

interface AiBinding { run(model: string, input: unknown): Promise<unknown> }

interface Env {
  AI?: AiBinding
  SUPABASE_URL: string
  SUPABASE_SERVICE_ROLE_KEY: string
  TURNSTILE_SECRET_KEY: string
  ADMIN_KEY: string
  ALLOWED_ORIGIN?: string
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
    'access-control-allow-headers': 'content-type,x-device-token,x-admin-key',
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
    headers: { 'content-type': 'application/json', ...corsHeaders(req, env) },
  })
}

function fail(req: Request, env: Env, message: string, status: number): Response {
  return json(req, env, { ok: false, error: message }, status)
}

// ------------------------------------------------------------- Supabase
function serviceHeaders(env: Env): Record<string, string> {
  // apikey only: works for both legacy service_role JWTs and new
  // sb_secret_ keys (sending the latter as a Bearer JWT can be rejected).
  return { apikey: env.SUPABASE_SERVICE_ROLE_KEY }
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

  const rule = ruleCheck(text)
  let guard = null as ReturnType<typeof parseGuard>
  let aiStatus: 'active' | 'unavailable' | 'quota_or_error' | 'skipped_rule_severe' =
    env.AI ? 'active' : 'unavailable'
  if (env.AI && !rule?.severe) {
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

// ----------------------------------------------------------------- admin
async function handleAdmin(req: Request, env: Env, url: URL): Promise<Response> {
  if (!(await adminKeyOk(req, env))) {
    return fail(req, env, 'Admin key required.', 401)
  }
  const path = url.pathname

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
    const rows = await restGet<{ jamboree_mode: boolean; event_tag: string | null }>(
      env,
      'app_config?id=eq.true&select=jamboree_mode,event_tag&limit=1',
    )
    return json(req, env, rows[0] ?? { jamboree_mode: false, event_tag: null })
  }
  if (req.method !== 'POST') return fail(req, env, 'Not found', 404)
  const body = await readJson(req)

  if (path === '/api/admin/config') {
    const result = await rpc(env, 'admin_set_event_mode', {
      p_enabled: body.jamboree_mode === true,
      p_event_tag: str(body.event_tag),
    })
    return json(req, env, result)
  }
  if (path === '/api/admin/moderators/set') {
    const memberId = str(body.member_id)
    if (!memberId || !UUID_RE.test(memberId)) {
      return fail(req, env, 'A valid member_id is required.', 400)
    }
    if (typeof body.is_moderator !== 'boolean') {
      return fail(req, env, 'is_moderator must be true or false.', 400)
    }
    return json(req, env, await rpc(env, 'admin_set_moderator', {
      p_member_id: memberId, p_is_moderator: body.is_moderator,
    }))
  }
  if (path === '/api/admin/rooms/create') {
    const moderatorId = str(body.moderator_id)
    if (!moderatorId || !UUID_RE.test(moderatorId)) {
      return fail(req, env, 'A valid moderator_id is required.', 400)
    }
    return json(req, env, await rpc(env, 'admin_create_scout_room', {
      p_moderator_id: moderatorId,
      p_title: str(body.title)?.slice(0, 80) ?? null,
      p_unit_code: str(body.unit_code)?.slice(0, 64) ?? null,
    }))
  }
  if (path === '/api/admin/rooms/close') {
    const roomId = str(body.room_id)
    if (!roomId || !UUID_RE.test(roomId)) {
      return fail(req, env, 'A valid room_id is required.', 400)
    }
    return json(req, env, await rpc(env, 'admin_close_scout_room', {
      p_room_id: roomId,
    }))
  }
  if (path === '/api/admin/leaderboard/refresh') {
    const rows = await rpc(env, 'refresh_unit_leaderboard', {})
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
    return json(req, env, result)
  }
  if (path === '/api/admin/resolve') {
    return json(req, env, await rpc(env, 'admin_resolve_report', { p_report_id: reportId }))
  }
  if (path === '/api/admin/release-hold') {
    return json(req, env, await rpc(env, 'admin_release_hold', { p_report_id: reportId }))
  }
  return fail(req, env, 'Not found', 404)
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
      return fail(req, env, e instanceof Error ? e.message : 'Server error', 500)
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
