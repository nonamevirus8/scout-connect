// Scout Circle staging Worker — owner decision 2026-12-31:
// exactly 5 members/group, AI controller, NO roster leader.
// Separate staging Worker (scout-circle-staging) so production and the
// existing staging API Worker are untouched. One Durable Object owns
// the queue + groups, so allocation of exactly five is atomic
// (single-threaded DO). Messages live only in DO storage, capped and
// pruned after 2 hours / when a group empties; no DMs exist.
// Safeguarding kept: guardian + guidelines confirmation required,
// Turnstile bot check, AI moderation before a message is stored
// (rules + Workers AI llama-guard, warn/block/hold), report -> hold,
// block (client), leave anytime, pseudonyms only, no personal data.
import { AI_MODEL, decide, parseGuard, ruleCheck } from '../../worker/src/moderation'

interface Env {
  AI?: { run(model: string, input: unknown): Promise<unknown> }
  CIRCLE: { idFromName(name: string): unknown; get(id: unknown): { fetch(req: Request): Promise<Response> } }
  TURNSTILE_VERIFY_URL?: string
  REPLACEMENT_CONSENT?: string // 'majority' (default) | 'unanimous' — configurable
  TEST_KEY?: string // staging test only; removed after the 5-session test
  ADMIN_KEY?: string // x-admin-key for Circle report/hold admin
}

interface Member {
  id: string; pseudonym: string; country: string
  groupId: string | null; queuedAt: number | null
  heldUntil: number | null; offences: number[]; lastSent: number[]
  meetPref: string; interests: string[]; lastJoinAt: number; lastSeenAt?: number
}
interface GroupMsg { id: string; memberId: string; pseudonym: string; text: string; at: number; reactions?: Record<string, string> }
interface Group {
  id: string; memberIds: string[]; messages: GroupMsg[]
  departedId: string | null; votes: Record<string, 'yes' | 'no'>
  replacementPending: boolean; createdAt: number
  reports: Array<{ id?: string; reporterId: string; reportedId: string; category: string; at: number; resolved?: boolean }>
}
interface State { members: Record<string, Member>; queue: string[]; groups: Record<string, Group> }

const GROUP_SIZE = 5
const MSG_TTL = 2 * 60 * 60 * 1000

function cors(req: Request): Record<string, string> {
  const origin = req.headers.get('origin') ?? ''
  const allowed = ['https://scoutconnect.pages.dev','https://scout-connect.pages.dev','https://scout-connect-2-0-phase-1.scout-connect.pages.dev']
  const ok = allowed.includes(origin)
  return {
    ...(ok ? { 'access-control-allow-origin': origin } : {}),
    'access-control-allow-headers': 'content-type,x-device-token,x-circle-test-key,x-admin-key',
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    vary: 'Origin',
  }
}
const json = (req: Request, body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...cors(req) } })

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

async function memberId(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 24)
}

export class CircleDO {
  state: State = { members: {}, queue: [], groups: {} }
  loaded = false
  constructor(private ctx: { storage: { get(k: string): Promise<unknown>; put(k: string, v: unknown): Promise<void> } }, private env: Env) {}

  async load() {
    if (this.loaded) return
    const saved = await this.ctx.storage.get('state') as State | undefined
    if (saved) this.state = saved
    this.loaded = true
  }
  async save() { await this.ctx.storage.put('state', this.state) }

  prune() {
    const now = Date.now()
    for (const g of Object.values(this.state.groups)) {
      g.messages = g.messages.filter((m) => now - m.at < MSG_TTL)
      if (g.memberIds.length === 0) delete this.state.groups[g.id]
    }
    // stale queue entries (>30 min) drop out
    this.state.queue = this.state.queue.filter((id) => {
      const m = this.state.members[id]
      return m && m.queuedAt && now - m.queuedAt < 30 * 60 * 1000 && !m.groupId
    })
  }

  formGroups() {
    // Replacement first: a group that voted yes and is below 5 takes
    // the longest-waiting member before new groups form.
    for (const g of Object.values(this.state.groups)) {
      while (g.replacementPending && g.memberIds.length < GROUP_SIZE && this.state.queue.length > 0) {
        const next = this.state.queue.shift()!
        const m = this.state.members[next]
        if (!m || m.groupId) continue
        m.groupId = g.id; m.queuedAt = null; g.memberIds.push(next)
        if (g.memberIds.length >= GROUP_SIZE) { g.replacementPending = false; g.departedId = null; g.votes = {} }
      }
    }
    for (;;) {
      const bd = this.state.queue.filter((id) => this.state.members[id]?.meetPref === 'bangladesh')
      const world = this.state.queue.filter((id) => this.state.members[id]?.meetPref !== 'bangladesh')
      let five: string[] | null = null
      if (bd.length >= GROUP_SIZE) five = bd.slice(0, GROUP_SIZE)
      else if (world.length >= GROUP_SIZE) five = world.slice(0, GROUP_SIZE)
      else if (this.state.queue.length >= GROUP_SIZE) {
        const oldest = this.state.members[this.state.queue[0]]
        if (oldest?.queuedAt && Date.now() - oldest.queuedAt > 60000) five = this.state.queue.slice(0, GROUP_SIZE)
      }
      if (!five) break
      this.state.queue = this.state.queue.filter((id) => !five!.includes(id))
      const id = crypto.randomUUID()
      this.state.groups[id] = {
        id, memberIds: five, messages: [], departedId: null, votes: {},
        replacementPending: false, createdAt: Date.now(), reports: [],
      }
      for (const mid of five) {
        const m = this.state.members[mid]
        if (m) { m.groupId = id; m.queuedAt = null }
      }
    }
  }

  view(me: Member) {
    const g = me.groupId ? this.state.groups[me.groupId] : null
    const now = Date.now()
    return {
      ok: true,
      status: g ? 'group' : 'waiting',
      group_size: GROUP_SIZE,
      queue_count: this.state.queue.length,
      // Real count: everyone waiting + in a group, seen in the last 2 min.
      online_count: Object.values(this.state.members).filter((m) =>
        (m.groupId || this.state.queue.includes(m.id)) &&
        now - (m.lastSeenAt ?? m.lastJoinAt ?? 0) < 2 * 60 * 1000).length,
      queue_position: g ? null : this.state.queue.indexOf(me.id) + 1,
      me: { id: me.id, pseudonym: me.pseudonym, country: me.country, on_hold: Boolean(me.heldUntil && me.heldUntil > now) },
      group: g ? {
        id: g.id,
        members: g.memberIds.map((id) => {
          const m = this.state.members[id]
          return { id, pseudonym: m?.pseudonym ?? 'A Scout', country: m?.country ?? '', interests: m?.interests ?? [], on_hold: Boolean(m?.heldUntil && m.heldUntil > now) }
        }),
        messages: g.messages.slice(-100),
        departed: g.departedId ? { id: g.departedId } : null,
        my_vote: g.votes[me.id] ?? null,
        votes: { yes: Object.values(g.votes).filter((v) => v === 'yes').length, no: Object.values(g.votes).filter((v) => v === 'no').length },
        replacement_pending: g.replacementPending,
        consent_policy: this.env.REPLACEMENT_CONSENT === 'unanimous' ? 'unanimous' : 'majority',
      } : null,
    }
  }

  async fetch(req: Request): Promise<Response> {
    await this.load(); this.prune()
    const url = new URL(req.url)
    if (url.pathname.startsWith('/circle/admin/')) {
      const provided = req.headers.get('x-admin-key') ?? ''
      if (!this.env.ADMIN_KEY || !provided || !safeEqual(provided, this.env.ADMIN_KEY))
        return json(req, { ok: false, error: 'Admin key required.' }, 401)
      const abody = req.method === 'POST' ? await req.json().catch(() => ({})) as Record<string, unknown> : {}
      if (url.pathname === '/circle/admin/reports' && req.method === 'GET') {
        const now = Date.now()
        const reports = Object.values(this.state.groups).flatMap((g) => g.reports.map((r) => ({
          id: r.id ?? `${g.id}-${r.at}`, group_id: g.id, category: r.category, at: r.at,
          resolved: Boolean(r.resolved), reported_id: r.reportedId,
          reported_pseudonym: this.state.members[r.reportedId]?.pseudonym ?? 'A Scout',
          on_hold: Boolean(this.state.members[r.reportedId]?.heldUntil && this.state.members[r.reportedId]!.heldUntil! > now),
        }))).sort((a, b) => b.at - a.at)
        const held = Object.values(this.state.members)
          .filter((m) => m.heldUntil && m.heldUntil > now)
          .map((m) => ({ id: m.id, pseudonym: m.pseudonym, country: m.country, held_until: m.heldUntil }))
        return json(req, { ok: true, reports, held,
          groups: Object.values(this.state.groups).map((g) => ({ id: g.id, members: g.memberIds.length,
            created_at: g.createdAt, replacement_pending: g.replacementPending,
            member_names: g.memberIds.map((mid) => this.state.members[mid]?.pseudonym ?? 'A Scout') })),
          queue_count: this.state.queue.length })
      }
      if (url.pathname === '/circle/admin/release-hold' && req.method === 'POST') {
        const target = this.state.members[String(abody.member_id ?? '')]
        if (!target) return json(req, { ok: false, error: 'Member not found.' }, 404)
        target.heldUntil = null; target.offences = []
        await this.save()
        return json(req, { ok: true, released: target.id })
      }
      if (url.pathname === '/circle/admin/resolve' && req.method === 'POST') {
        const rid = String(abody.report_id ?? '')
        let found = false
        for (const g of Object.values(this.state.groups)) for (const r of g.reports)
          if ((r.id ?? `${g.id}-${r.at}`) === rid) { r.resolved = true; found = true
            const t = this.state.members[r.reportedId]; if (t) { t.heldUntil = null; t.offences = [] } }
        if (!found) return json(req, { ok: false, error: 'Report not found.' }, 404)
        await this.save()
        return json(req, { ok: true, resolved: rid })
      }
      if (url.pathname === '/circle/admin/close-group' && req.method === 'POST') {
        const gid = String(abody.group_id ?? '')
        const g = this.state.groups[gid]
        if (!g) return json(req, { ok: false, error: 'Group not found.' }, 404)
        for (const mid of g.memberIds) {
          const m = this.state.members[mid]
          if (m) { m.groupId = null; m.queuedAt = null }
        }
        delete this.state.groups[gid]
        await this.save()
        return json(req, { ok: true, closed: gid })
      }
      return json(req, { ok: false, error: 'Not found' }, 404)
    }
    const token = req.headers.get('x-device-token') ?? ''
    if (!/^[0-9a-f-]{36}$/i.test(token)) return json(req, { ok: false, error: 'Missing device token.' }, 401)
    const id = await memberId(token)
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) as Record<string, unknown> : {}

    if (url.pathname === '/circle/join' && req.method === 'POST') {
      // Once-a-day quick check: a member who joined in the last 24h
      // (bot check already passed then) may rejoin without a new token.
      if (req.headers.get('x-quick-check') === 'skip') {
        const existing = this.state.members[id]
        if (!existing || Date.now() - (existing.lastJoinAt ?? 0) > 24 * 60 * 60 * 1000)
          return json(req, { ok: false, error: 'Please complete the quick check before joining.' }, 403)
      }
      if (body.guardian_confirmed !== true || body.guidelines_accepted !== true)
        return json(req, { ok: false, error: 'Guardian confirmation and Community Guidelines are required.' }, 400)
      const pseudonym = String(body.pseudonym ?? '').replace(/[^\w -]/g, '').trim().slice(0, 24)
      const country = String(body.country ?? '').toUpperCase()
      if (pseudonym.length < 2 || !/^[A-Z]{2}$/.test(country))
        return json(req, { ok: false, error: 'Choose your country.' }, 400)
      let me = this.state.members[id]
      if (!me) {
        me = { id, pseudonym, country, groupId: null, queuedAt: null, heldUntil: null, offences: [], lastSent: [], meetPref: 'worldwide', interests: [], lastJoinAt: 0 }
        this.state.members[id] = me
      } else { me.pseudonym = pseudonym; me.country = country }
      me.meetPref = body.meet_preference === 'bangladesh' ? 'bangladesh' : 'worldwide'
      me.interests = Array.isArray(body.interests) ? body.interests.filter((i): i is string => typeof i === 'string').slice(0, 5) : []
      me.lastJoinAt = Date.now(); me.lastSeenAt = Date.now()
      if (!me.groupId && !this.state.queue.includes(id)) {
        me.queuedAt = Date.now(); this.state.queue.push(id)
      }
      this.formGroups(); await this.save()
      return json(req, this.view(me))
    }

    const me = this.state.members[id]
    if (!me) return json(req, { ok: false, error: 'Join Scout Circle first.' }, 404)
    me.lastSeenAt = Date.now()

    if (url.pathname === '/circle/status') { this.formGroups(); await this.save(); return json(req, this.view(me)) }

    if (url.pathname === '/circle/message' && req.method === 'POST') {
      const g = me.groupId ? this.state.groups[me.groupId] : null
      if (!g) return json(req, { ok: false, error: 'You are still waiting for your group of five.' }, 409)
      const now = Date.now()
      if (me.heldUntil && me.heldUntil > now)
        return json(req, { ok: false, action: 'hold', error: 'You are on hold for admin review and cannot chat right now.' }, 403)
      me.lastSent = me.lastSent.filter((t) => now - t < 60000)
      if (me.lastSent.length >= 20) return json(req, { ok: false, error: 'Slow down a little.' }, 429)
      const text = String(body.text ?? '').trim().slice(0, 2000)
      if (!text) return json(req, { ok: false, error: 'Empty message.' }, 400)
      // AI moderation BEFORE the message is stored/broadcast.
      const rule = ruleCheck(text)
      let guard = null; let aiStatus = 'unavailable_rules_only'
      const aiBotOn = req.headers.get('x-ai-bot-enabled') !== 'false'
      if (!aiBotOn) aiStatus = 'disabled_by_admin_rules_only'
      else if (this.env.AI) {
        try {
          const raw = await this.env.AI.run(AI_MODEL, {
            messages: [{ role: 'user', content: text }],
          })
          guard = parseGuard(raw); aiStatus = guard ? 'ok' : 'unparseable_rules_only'
        } catch { aiStatus = 'quota_or_error_rules_only' }
      }
      me.offences = me.offences.filter((t) => now - t < 24 * 60 * 60 * 1000)
      const decision = decide(rule, guard, me.offences.length)
      if (decision.action !== 'allow') {
        me.offences.push(now)
        if (decision.action === 'hold') me.heldUntil = now + 24 * 60 * 60 * 1000
        await this.save()
        return json(req, { ok: false, action: decision.action, category: decision.category, ai_status: aiStatus, error: decision.reason }, 403)
      }
      me.lastSent.push(now)
      g.messages.push({ id: crypto.randomUUID(), memberId: id, pseudonym: me.pseudonym, text, at: now })
      g.messages = g.messages.slice(-200)
      await this.save()
      return json(req, { ...this.view(me), ai_status: aiStatus })
    }

    if (url.pathname === '/circle/react' && req.method === 'POST') {
      const g = me.groupId ? this.state.groups[me.groupId] : null
      if (!g) return json(req, { ok: false, error: 'You are still waiting for your group of five.' }, 409)
      const now = Date.now()
      if (me.heldUntil && me.heldUntil > now)
        return json(req, { ok: false, action: 'hold', error: 'You are on hold for admin review and cannot react right now.' }, 403)
      const KINDS = ['heart', 'like', 'laugh', 'wow', 'clap', 'fire']
      const kind = body.kind === null ? null : String(body.kind ?? '')
      if (kind !== null && !KINDS.includes(kind))
        return json(req, { ok: false, error: 'Unknown reaction.' }, 400)
      const msg = g.messages.find((m) => m.id === String(body.message_id ?? ''))
      if (!msg) return json(req, { ok: false, error: 'Message not found.' }, 404)
      if (msg.memberId === id)
        return json(req, { ok: false, error: 'You cannot react to your own message.' }, 400)
      // Rate limit reactions like messages (shared 60s window, generous cap).
      me.lastSent = me.lastSent.filter((t) => now - t < 60000)
      if (me.lastSent.length >= 40) return json(req, { ok: false, error: 'Slow down a little.' }, 429)
      me.lastSent.push(now)
      msg.reactions = msg.reactions ?? {}
      if (kind) msg.reactions[id] = kind; else delete msg.reactions[id]
      await this.save()
      return json(req, this.view(me))
    }

    if (url.pathname === '/circle/leave' && req.method === 'POST') {
      this.state.queue = this.state.queue.filter((q) => q !== id)
      const g = me.groupId ? this.state.groups[me.groupId] : null
      if (g) {
        g.memberIds = g.memberIds.filter((m) => m !== id)
        if (g.memberIds.length > 0 && g.memberIds.length < GROUP_SIZE) {
          g.departedId = id; g.votes = {}; g.replacementPending = false
        }
        if (g.memberIds.length === 0) delete this.state.groups[g.id]
      }
      me.groupId = null; me.queuedAt = null
      await this.save()
      return json(req, { ok: true, status: 'left' })
    }

    if (url.pathname === '/circle/vote' && req.method === 'POST') {
      const g = me.groupId ? this.state.groups[me.groupId] : null
      if (!g || !g.departedId) return json(req, { ok: false, error: 'No replacement vote is open.' }, 409)
      const vote = body.vote === 'yes' ? 'yes' : body.vote === 'no' ? 'no' : null
      if (!vote) return json(req, { ok: false, error: 'Vote yes or no.' }, 400)
      g.votes[id] = vote
      const remaining = g.memberIds.length
      const yes = Object.values(g.votes).filter((v) => v === 'yes').length
      const unanimous = this.env.REPLACEMENT_CONSENT === 'unanimous'
      if (unanimous ? yes >= remaining : yes > remaining / 2) g.replacementPending = true
      this.formGroups(); await this.save()
      return json(req, this.view(me))
    }

    if (url.pathname === '/circle/report' && req.method === 'POST') {
      const g = me.groupId ? this.state.groups[me.groupId] : null
      const targetId = String(body.member_id ?? '')
      if (!g || !g.memberIds.includes(targetId) || targetId === id)
        return json(req, { ok: false, error: 'You can only report a member of your group.' }, 400)
      const target = this.state.members[targetId]
      if (target) target.heldUntil = Date.now() + 24 * 60 * 60 * 1000 // report -> hold until admin review
      g.reports.push({ id: crypto.randomUUID(), reporterId: id, reportedId: targetId, category: String(body.category ?? 'other').slice(0, 40), at: Date.now() })
      await this.save()
      return json(req, { ok: true, on_hold: true })
    }

    return json(req, { ok: false, error: 'Not found' }, 404)
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) })
    if (url.pathname === '/health')
      return json(req, { ok: true, service: 'scout-circle-staging', group_size: GROUP_SIZE, ai_binding: Boolean(env.AI), consent_policy: env.REPLACEMENT_CONSENT === 'unanimous' ? 'unanimous' : 'majority' })
    if (!url.pathname.startsWith('/circle/')) return json(req, { ok: false, error: 'Not found' }, 404)
    // Chat Control Center gate (server-side, all sessions): join is a
    // new conversation; message/react stop when global chat or
    // maintenance is off; AI Bot toggle switches Circle moderation
    // to rules-only. Config fetch failure fails open (availability),
    // matching the previous join behaviour.
    let aiBotEnabled = true
    if (req.method === 'POST' && ['/circle/join','/circle/message','/circle/react'].includes(url.pathname)) {
      try {
        const cfgUrl = (env.TURNSTILE_VERIFY_URL ?? 'https://scout-connect-api-staging.rubo.workers.dev/api/turnstile/verify').replace('/api/turnstile/verify','/api/public-config')
        const cfg = await fetch(cfgUrl).then(r=>r.ok?r.json():null).catch(()=>null) as {chat_controls?:{live_chat?:boolean;new_conversation?:boolean;ai_bot?:boolean;maintenance?:boolean;message?:string}}|null
        const c = cfg?.chat_controls
        if (c) {
          aiBotEnabled = c.ai_bot !== false
          const blocked = c.maintenance || c.live_chat === false ||
            (url.pathname === '/circle/join' && c.new_conversation === false)
          if (blocked)
            return json(req, { ok:false, error: c.message || 'Chat is briefly paused. Please try again soon.' }, 503)
        }
      } catch { /* fail open on config fetch error */ }
    }
    // Bot check on join, verified by the existing staging API Worker
    // (its Turnstile secret never leaves that Worker).
    if (url.pathname === '/circle/join' && req.method === 'POST') {

      const testOk = Boolean(env.TEST_KEY) && safeEqual(req.headers.get('x-circle-test-key') ?? '', env.TEST_KEY as string)
      if (!testOk) {
        const clone = req.clone()
        const body = await clone.json().catch(() => ({})) as Record<string, unknown>
        const verifyUrl = env.TURNSTILE_VERIFY_URL ?? 'https://scout-connect-api-staging.rubo.workers.dev/api/turnstile/verify'
        const r = await fetch(verifyUrl, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          // Do NOT send remoteip: it is optional for Turnstile, and on
          // mobile networks the IP that solved the challenge often
          // differs (NAT / dual-stack v4-v6) from cf-connecting-ip on
          // this request, which made siteverify fail after the widget
          // showed success — verification passed, matching never came.
          body: JSON.stringify({
            token: String(body.turnstile_token ?? ''),
            server_to_server: true,
          }),
        }).catch(() => null)
        if (!r?.ok) {
          // No/invalid token: let the DO decide the once-a-day skip.
          const headers = new Headers(req.headers); headers.set('x-quick-check', 'skip')
          const stub2 = env.CIRCLE.get(env.CIRCLE.idFromName('circle-global'))
          return stub2.fetch(new Request(req.url, { method: 'POST', headers, body: JSON.stringify(body) }))
        }
      }
    }
    const stub = env.CIRCLE.get(env.CIRCLE.idFromName('circle-global'))
    if (url.pathname === '/circle/message' && req.method === 'POST') {
      const headers = new Headers(req.headers)
      headers.set('x-ai-bot-enabled', aiBotEnabled ? 'true' : 'false')
      return stub.fetch(new Request(req.url, { method: 'POST', headers, body: await req.text() }))
    }
    return stub.fetch(req)
  },
}
