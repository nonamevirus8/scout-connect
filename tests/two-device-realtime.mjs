// Two independently authenticated sessions, same conversation — A–G.
// Mirrors the RoverChat realtime protocol exactly (msg/ack/read/
// sync-request/sync/presence, per-conversation local history).
// Messages are never stored server-side; "refresh" = new client +
// same device token + local history snapshot restore + peer sync.
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'

const env = {}
for (const l of readFileSync(new URL('../.env.local', import.meta.url), 'utf8').split('\n')) {
  const m = l.match(/^([A-Z_]+)=(.*)$/); if (m) env[m[1]] = m[2].trim()
}
const url = env.VITE_SUPABASE_URL, anon = env.VITE_SUPABASE_ANON_KEY
if (!url || !anon) { console.error('BLOCKER env'); process.exit(2) }
const first = d => (Array.isArray(d) ? d[0] : d)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const results = {}
const check = (name, ok, detail = '') => { results[name] = ok; console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${detail}`) }

function merge(a, b) {
  const by = new Map()
  for (const m of [...a, ...b]) {
    const p = by.get(m.id)
    if (!p) by.set(m.id, { ...m })
    else { p.delivered ||= m.delivered; p.seen ||= m.seen }
  }
  return [...by.values()].sort((x, y) => x.at - y.at || x.seq - y.seq || x.id.localeCompare(y.id))
}

class Device {
  constructor(token = randomUUID()) {
    this.token = token; this.messages = []; this.seq = 0; this.unread = 0
    this.client = createClient(url, anon, { auth: { persistSession: false }, global: { headers: { 'x-device-token': token } } })
  }
  async enter(name) {
    const { data, error } = await this.client.rpc('ensure_direct_member',
      { p_pseudonym: name, p_country: 'BD', p_age_confirmed: true })
    if (error) throw new Error('ensure ' + error.message)
    this.member = first(data)
    // Browser persists the anonymous Auth session in localStorage;
    // refresh restores it (setSession) instead of a fresh anon user.
    let session = this.savedSession ?? null
    if (session) {
      const { data, error } = await this.client.auth.setSession(session)
      session = error ? null : data.session
    }
    if (!session) {
      const { data: auth, error: ae } = await this.client.auth.signInAnonymously()
      if (ae || !auth.session) throw new Error('anon ' + ae?.message)
      session = auth.session
    }
    const auth = { session }
    this.savedSession = { access_token: session.access_token, refresh_token: session.refresh_token }
    await this.client.realtime.setAuth(auth.session.access_token)
    const { data: link } = await this.client.rpc('link_auth_user')
    this.link = first(link)?.status
    if (!['linked', 'already_linked'].includes(this.link)) throw new Error('link ' + this.link)
    return this
  }
  join(matchId) {
    this.matchId = matchId
    return new Promise(res => {
      const ch = this.client.channel(`match:${matchId}`, {
        config: { private: true, broadcast: { self: false }, presence: { key: this.member.id } },
      })
      this.ch = ch
      ch.on('broadcast', { event: 'msg' }, ({ payload: p }) => {
        if (p.matchId !== matchId || p.sender === this.member.id) return
        const isNew = !this.messages.some(m => m.id === p.id)
        this.messages = merge(this.messages, [{ id: p.id, mine: false, sender: p.sender, text: p.text, at: p.at, seq: p.seq }])
        void ch.send({ type: 'broadcast', event: 'ack', payload: { msgId: p.id, matchId } })
        void ch.send({ type: 'broadcast', event: 'read', payload: { msgIds: [p.id], matchId } })
        if (isNew && this.hidden) this.unread++
      })
        .on('broadcast', { event: 'ack' }, ({ payload }) => {
          this.messages = this.messages.map(m => m.id === payload.msgId ? { ...m, delivered: true } : m)
        })
        .on('broadcast', { event: 'read' }, ({ payload }) => {
          const set = new Set(payload.msgIds ?? [])
          this.messages = this.messages.map(m => set.has(m.id) ? { ...m, delivered: true, seen: true } : m)
        })
        .on('broadcast', { event: 'sync-request' }, ({ payload }) => {
          const have = new Set(payload.ids ?? [])
          const missing = this.messages.filter(m => !have.has(m.id))
          void ch.send({ type: 'broadcast', event: 'sync', payload: {
            matchId, messages: missing.map(m => ({ id: m.id, text: m.text, at: m.at, seq: m.seq, sender: m.sender ?? (m.mine ? this.member.id : 'partner') })),
          } })
        })
        .on('broadcast', { event: 'sync' }, ({ payload }) => {
          if (payload.matchId !== matchId) return
          const inc = (payload.messages ?? []).map(m => ({
            id: m.id, mine: m.sender === this.member.id, sender: m.sender,
            text: m.text, at: m.at, seq: m.seq, delivered: m.sender === this.member.id || undefined,
          }))
          this.messages = merge(this.messages, inc)
        })
      const t = setTimeout(() => res('TIMEOUT'), 12000)
      ch.subscribe(async st => {
        if (st === 'SUBSCRIBED') {
          clearTimeout(t); this.subscribed = true
          await ch.track({ online_at: new Date().toISOString() })
          void ch.send({ type: 'broadcast', event: 'sync-request', payload: { matchId, ids: this.messages.map(m => m.id) } })
          for (const m of this.messages) if (m.mine && !m.delivered) this.wire(m)
          res(st)
        }
        if (st === 'CHANNEL_ERROR' || st === 'TIMED_OUT') { clearTimeout(t); res(st) }
      })
    })
  }
  wire(m) {
    return this.ch.send({ type: 'broadcast', event: 'msg', payload: {
      id: m.id, text: m.text, at: m.at, seq: m.seq, matchId: this.matchId, sender: this.member.id } })
  }
  async send(text) {
    const m = { id: randomUUID(), mine: true, sender: this.member.id, text, at: Date.now(), seq: ++this.seq }
    this.messages = merge(this.messages, [m])
    if (this.subscribed) await this.wire(m)
    return m
  }
  async leave() { this.subscribed = false; if (this.ch) await this.client.removeChannel(this.ch) }
  texts() { return this.messages.map(m => m.text) }
}

async function matchPair(A, B) {
  for (let i = 0; i < 20; i++) {
    for (const s of [A, B]) {
      const { data, error } = await s.client.rpc('find_match', { p_country_filter: null })
      if (error) throw new Error('find_match ' + error.message)
      const id = first(data)?.match_id ?? first(data)?.id
      if (id) return id
    }
    await sleep(600)
  }
  throw new Error('no match')
}
const waitFor = async (fn, ms = 8000) => {
  const end = Date.now() + ms
  while (Date.now() < end) { if (fn()) return true; await sleep(150) }
  return fn()
}

let A = await new Device().enter('TDA' + randomUUID().slice(0, 6))
let B = await new Device().enter('TDB' + randomUUID().slice(0, 6))
const matchId = await matchPair(A, B)
console.log('match', matchId.slice(0, 8), 'A', A.member.id.slice(0, 8), 'B', B.member.id.slice(0, 8))
check('join both subscribed', (await A.join(matchId)) === 'SUBSCRIBED' && (await B.join(matchId)) === 'SUBSCRIBED')
await sleep(800)
check('presence both see 2', await waitFor(() => Object.keys(A.ch.presenceState()).length === 2 && Object.keys(B.ch.presenceState()).length === 2))

// A: 10 messages
for (let i = 1; i <= 10; i++) await A.send(`A-${i}`)
check('A: B received 10 immediately', await waitFor(() => B.messages.filter(m => m.text.startsWith('A-')).length === 10))
check('A: ack+read receipts on A', await waitFor(() => A.messages.filter(m => m.mine && m.seen).length === 10))
// B: 10 replies
for (let i = 1; i <= 10; i++) await B.send(`B-${i}`)
check('B: A received 10 replies', await waitFor(() => A.messages.filter(m => m.text.startsWith('B-')).length === 10))
check('B: ack+read receipts on B', await waitFor(() => B.messages.filter(m => m.mine && m.seen).length === 10))
// C: simultaneous
await Promise.all([...Array(5)].flatMap((_, i) => [A.send(`SA-${i}`), B.send(`SB-${i}`)]))
check('C: simultaneous both ways, no dupes', await waitFor(() =>
  A.messages.length === 30 && B.messages.length === 30 &&
  new Set(A.messages.map(m => m.id)).size === 30))
check('identical history both devices', JSON.stringify(A.texts()) === JSON.stringify(B.texts()))

// D: refresh both (new clients, same device tokens, local snapshot)
const snapA = { messages: A.messages, seq: A.seq }, snapB = { messages: B.messages, seq: B.seq }
const tokA = A.token, tokB = B.token
await A.leave(); await B.leave()
const sessA = A.savedSession, sessB = B.savedSession
A = new Device(tokA); A.savedSession = sessA; await A.enter('TDA'); A.messages = snapA.messages; A.seq = snapA.seq
B = new Device(tokB); B.savedSession = sessB; await B.enter('TDB'); B.messages = snapB.messages; B.seq = snapB.seq
check('D: refresh rejoin subscribed', (await A.join(matchId)) === 'SUBSCRIBED' && (await B.join(matchId)) === 'SUBSCRIBED')
await sleep(1000)
check('D: history restored after refresh (30/30 identical)',
  A.messages.length === 30 && B.messages.length === 30 && JSON.stringify(A.texts()) === JSON.stringify(B.texts()))
await A.send('after-refresh')
check('D: messaging works after refresh', await waitFor(() => B.texts().includes('after-refresh')))

// E: disconnect B, A sends 3, B reconnects -> sync fills gap
await B.leave(); await sleep(500)
for (let i = 1; i <= 3; i++) await A.send(`offline-${i}`)
await sleep(500)
check('E: B missed while offline', !B.texts().includes('offline-1'))
check('E: B reconnect subscribed', (await B.join(matchId)) === 'SUBSCRIBED')
check('E: sync delivered missed 3, identical history', await waitFor(() =>
  B.texts().includes('offline-3') && JSON.stringify(A.texts()) === JSON.stringify(B.texts())))

// F: switch away and return (leave channel, rejoin same conversation)
await A.leave(); await sleep(400); await A.join(matchId); await sleep(800)
await B.send('welcome-back')
check('F: return to same conversation, history intact + new msg',
  await waitFor(() => A.texts().includes('welcome-back')) && A.messages.length === B.messages.length)

// G: Next — end, new match with C, old messages must not appear
await A.client.rpc('end_match', { p_match_id: matchId })
await A.leave(); await B.leave()
const C = await new Device().enter('TDC' + randomUUID().slice(0, 6))
const match2 = await matchPair(A, C)
A.messages = []; A.seq = 0 // app clears local history on Next
check('G: new conversation different id', match2 !== matchId)
await A.join(match2); await C.join(match2); await sleep(800)
await C.send('new-chat-hello')
check('G: new chat receives, zero old messages leak',
  await waitFor(() => A.texts().includes('new-chat-hello')) &&
  !A.texts().some(t => t.startsWith('A-') || t.startsWith('offline')) && A.messages.length === 1)
// non-participant denied
const D = await new Device().enter('TDD' + randomUUID().slice(0, 6))
check('security: non-participant channel denied', (await D.join(match2)) !== 'SUBSCRIBED')

await A.client.rpc('end_match', { p_match_id: match2 })
for (const s of [A, B, C, D]) { await s.leave().catch(() => {}); await s.client.auth.signOut().catch(() => {}) }
const pass = Object.values(results).every(Boolean)
console.log(pass ? 'ALL PASS' : 'SOME FAIL', JSON.stringify(results))
process.exit(pass ? 0 : 1)
