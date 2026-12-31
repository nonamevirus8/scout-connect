// Banned/held private-realtime denial test (staging only).
// Run:  SUPABASE_SERVICE_ROLE_KEY=... node tests/banned-held-realtime.mjs
//   or: node tests/banned-held-realtime.mjs --check   (no secret, no writes)
//   or: node tests/banned-held-realtime.mjs --worker-admin
//       Uses .admin-key.local against staging Worker admin endpoint.
//   or: node tests/banned-held-realtime.mjs --coordinated
//       No service key: prints READY_<stage> member_id=<uuid>, then waits
//       for /tmp/scout-rt-<stage>.signal while an operator toggles
//       banned_at/hold_at in Supabase SQL Editor, then subscribe-checks.
// The service key is read from the environment only: never printed, never
// written to disk/git. It is used solely to set/clear banned_at + hold_at
// on the two throwaway test members this script creates, and cleanup
// always restores both to null and ends the match.
import { existsSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'

const env = {}
for (const line of readFileSync(new URL('../.env.local', import.meta.url), 'utf8').split('\n')) {
  const m = line.match(/^([A-Z_]+)=(.*)$/); if (m) env[m[1]] = m[2].trim()
}
const url = process.env.SUPABASE_URL || env.VITE_SUPABASE_URL
const anon = env.VITE_SUPABASE_ANON_KEY
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY

if (process.argv.includes('--check')) {
  console.log(JSON.stringify({ check: true, supabase_url: !!url, anon_key: !!anon,
    service_role_key_in_env: !!serviceKey,
    ready_to_run: !!(url && anon && serviceKey) }))
  process.exit(url && anon ? 0 : 2)
}
if (!url || !anon) { console.error('BLOCKER: VITE_SUPABASE_URL/ANON missing in .env.local'); process.exit(2) }
const coordinated = process.argv.includes('--coordinated')
const workerAdmin = process.argv.includes('--worker-admin')
const adminKey = workerAdmin
  ? readFileSync(new URL('../.admin-key.local', import.meta.url), 'utf8').trim()
  : null
if (!serviceKey && !coordinated && !workerAdmin) {
  console.error('BLOCKER: SUPABASE_SERVICE_ROLE_KEY not in environment — cannot set banned_at/hold_at. Test NOT run.')
  process.exit(2)
}

const admin = serviceKey
  ? createClient(url, serviceKey, { auth: { persistSession: false } })
  : null
async function setBanHold(stage, values, member = a) {
  if (workerAdmin) {
    const r = await fetch(
      'https://scout-connect-api-staging.rubo.workers.dev/api/admin/member-restriction',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-admin-key': adminKey },
        body: JSON.stringify({
          member_id: member.id,
          banned: values.banned_at !== null,
          held: values.hold_at !== null,
        }),
      },
    )
    const data = await r.json().catch(() => null)
    if (!r.ok || data?.ok !== true) {
      throw new Error(`set ${stage}: HTTP ${r.status} ${data?.error ?? ''}`.trim())
    }
    console.log(`SET_${stage.toUpperCase()} banned=${!!data.member.banned_at} held=${!!data.member.hold_at}`)
    return
  }
  if (admin) {
    const { error } = await admin.from('members').update(values).eq('id', a.id)
    if (error) throw new Error(`set ${stage}: ${error.message}`)
    return
  }
  console.log(`READY_${stage.toUpperCase()} member_id=${a.id} set=${JSON.stringify(values)}`)
  const signal = `/tmp/scout-rt-${stage}.signal`
  const deadline = Date.now() + Number(process.env.SIGNAL_TIMEOUT_MS || 600000)
  while (!existsSync(signal)) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${signal}`)
    await new Promise(r => setTimeout(r, 1000))
  }
  console.log(`SIGNAL_${stage.toUpperCase()} received`)
}
const mk = () => createClient(url, anon, {
  auth: { persistSession: false },
  global: { headers: { 'x-device-token': randomUUID() } },
})
const first = d => (Array.isArray(d) ? d[0] : d)
const short = id => String(id).slice(0, 8)

async function enter(client, name) {
  const { data, error } = await client.rpc('ensure_direct_member',
    { p_pseudonym: name, p_country: 'BD', p_age_confirmed: true })
  if (error) throw new Error(`ensure_direct_member: ${error.message}`)
  const member = first(data)
  const { data: auth, error: aerr } = await client.auth.signInAnonymously()
  if (aerr || !auth.session) throw new Error(`anon sign-in: ${aerr?.message}`)
  await client.realtime.setAuth(auth.session.access_token)
  const { data: link, error: lerr } = await client.rpc('link_auth_user')
  if (lerr) throw new Error(`link_auth_user: ${lerr.message}`)
  const st = first(link)?.status
  if (st !== 'linked' && st !== 'already_linked') throw new Error(`link status: ${st}`)
  return member
}

function subscribe(client, topic) {
  return new Promise(resolve => {
    const ch = client.channel(topic, { config: { private: true, broadcast: { self: false } } })
    const timer = setTimeout(() => resolve({ ch, status: 'TIMEOUT' }), 12000)
    ch.subscribe(status => {
      if (status === 'SUBSCRIBED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        clearTimeout(timer); resolve({ ch, status })
      }
    })
  })
}

let a, b, matchId
const results = {}
try {
  const A = mk(), B = mk()
  a = await enter(A, 'RTTestA' + randomUUID().slice(0, 6))
  b = await enter(B, 'RTTestB' + randomUUID().slice(0, 6))
  console.log(`members A=${short(a.id)} B=${short(b.id)} linked`)

  for (let i = 0; i < 10 && !matchId; i++) {
    for (const c of [A, B]) {
      const { data, error } = await c.rpc('find_match', { p_country_filter: null })
      if (error) throw new Error(`find_match: ${error.message}`)
      const m = first(data); matchId = m?.match_id ?? m?.id ?? matchId
      if (matchId) break
    }
    if (!matchId) await new Promise(r => setTimeout(r, 1000))
  }
  if (!matchId) throw new Error('A/B did not match')
  const topic = `match:${matchId}`
  console.log(`matched topic=match:${short(matchId)}…`)

  // Baseline: participant subscribes.
  let s = await subscribe(A, topic)
  results.baseline_participant = s.status
  await A.removeChannel(s.ch)

  // Banned: same participant must now be denied.
  await setBanHold('banned', { banned_at: new Date().toISOString(), hold_at: null })
  s = await subscribe(A, topic)
  results.banned_participant = s.status
  await A.removeChannel(s.ch)

  // Held: banned cleared, hold set — must also be denied.
  await setBanHold('held', { banned_at: null, hold_at: new Date().toISOString() })
  s = await subscribe(A, topic)
  results.held_participant = s.status
  await A.removeChannel(s.ch)

  // Restored: allowed again (proves denial was the ban/hold, not the topic).
  await setBanHold('restored', { banned_at: null, hold_at: null })
  s = await subscribe(A, topic)
  results.restored_participant = s.status
  await A.removeChannel(s.ch)

  const pass = results.baseline_participant === 'SUBSCRIBED'
    && results.banned_participant !== 'SUBSCRIBED'
    && results.held_participant !== 'SUBSCRIBED'
    && results.restored_participant === 'SUBSCRIBED'
  console.log(JSON.stringify({ ...results, verdict: pass ? 'PASS' : 'FAIL' }))
  process.exitCode = pass ? 0 : 1
} catch (e) {
  console.error('ERROR:', e.message)
  console.log(JSON.stringify({ ...results, verdict: 'ERROR' }))
  process.exitCode = 1
} finally {
  // Always restore test members and end the match, whatever happened.
  if (admin && a?.id) await admin.from('members').update({ banned_at: null, hold_at: null }).eq('id', a.id)
  if (admin && b?.id) await admin.from('members').update({ banned_at: null, hold_at: null }).eq('id', b.id)
  if (workerAdmin && a?.id) {
    await setBanHold('cleanup', { banned_at: null, hold_at: null }, a).catch(e =>
      console.error('CLEANUP_ERROR:', e.message))
  }
  if (!admin && !workerAdmin && a?.id) console.log(`CLEANUP_SQL member_id=${a.id} set banned_at=null, hold_at=null`)
  process.exit(process.exitCode ?? 0) // realtime sockets otherwise keep node alive
}
