import { REALTIME_PRIVATE, firstRow, supabase } from './supabase'

/** Private Realtime authorization: anonymous Supabase Auth + member link.
 *
 * Gated behind VITE_REALTIME_PRIVATE (REALTIME_PRIVATE). When the flag is
 * off this module is a no-op — no network call, no session — and the
 * device-token flow is byte-for-byte the default behaviour.
 *
 * When on (staging first): reuse the persisted session if there is one,
 * else signInAnonymously() (requires "Anonymous sign-ins" enabled in
 * Supabase Auth settings), set the JWT on the Realtime client, then call
 * link_auth_user() so realtime.messages RLS can map auth.uid() -> member.
 * Call AFTER entry (ensure_direct_member) — the RPC binds to the member
 * row the x-device-token header already owns, and creates nothing.
 *
 * Never throws. If anonymous sign-ins are disabled server-side, the RPC
 * is missing, or linking conflicts, the result is 'unavailable' and entry
 * continues on the device-token flow; private channels then fail closed
 * at RLS instead of breaking the rest of the app. */

export type RealtimeAuthStatus = 'disabled' | 'linked' | 'unavailable'
export interface RealtimeAuthResult {
  status: RealtimeAuthStatus
  /** RPC status (linked, already_linked, conflict, no_member) or error text. */
  detail?: string
}

let linked = false
let inFlight: Promise<RealtimeAuthResult> | null = null
let refreshWired = false

async function attempt(): Promise<RealtimeAuthResult> {
  if (!supabase) return { status: 'unavailable', detail: 'backend not connected' }
  try {
    let { data: { session } } = await supabase.auth.getSession()
    if (!session) {
      const { data, error } = await supabase.auth.signInAnonymously()
      if (error || !data.session) {
        // Anonymous sign-ins disabled server-side lands here: graceful.
        return { status: 'unavailable', detail: error?.message ?? 'anonymous sign-in unavailable' }
      }
      session = data.session
    }

    await supabase.realtime.setAuth(session.access_token)

    // Keep the Realtime token fresh across Auth token refreshes.
    if (!refreshWired) {
      refreshWired = true
      supabase.auth.onAuthStateChange((_event, next) => {
        if (next) void supabase?.realtime.setAuth(next.access_token)
      })
    }

    const { data, error } = await supabase.rpc('link_auth_user')
    if (error) return { status: 'unavailable', detail: error.message }
    const rpcStatus = firstRow(data)?.status
    if (rpcStatus === 'linked' || rpcStatus === 'already_linked') {
      linked = true
      return { status: 'linked', detail: rpcStatus }
    }
    if (rpcStatus === 'conflict_member' || rpcStatus === 'conflict_auth') {
      // The member is bound to a stale anonymous Auth user (session
      // lost/expired server-side). Without repair every private
      // channel is CHANNEL_ERROR and messages silently vanish.
      // relink_auth_user() rebinds only with BOTH proofs the member
      // already uses everywhere: this device token + a live Auth JWT
      // (migration 20270101_relink_auth_user.sql). If the RPC is not
      // applied yet this fails and we report unavailable honestly —
      // the chat UI then shows a reconnecting state instead of
      // pretending to be connected.
      const { data: re, error: reErr } = await supabase.rpc('relink_auth_user')
      const reStatus = reErr ? null : firstRow(re)?.status
      if (reStatus === 'linked' || reStatus === 'already_linked') {
        linked = true
        return { status: 'linked', detail: `relinked:${rpcStatus}` }
      }
      return { status: 'unavailable', detail: rpcStatus }
    }
    return { status: 'unavailable', detail: typeof rpcStatus === 'string' ? rpcStatus : 'unknown link result' }
  } catch (e) {
    return { status: 'unavailable', detail: e instanceof Error ? e.message : 'realtime auth failed' }
  }
}

export function ensureRealtimeAuth(): Promise<RealtimeAuthResult> {
  if (!REALTIME_PRIVATE) return Promise.resolve({ status: 'disabled' })
  if (linked) return Promise.resolve({ status: 'linked', detail: 'already_linked' })
  // Dedupe concurrent callers; failures are not cached, so a later entry
  // (e.g. after the member row exists) can retry.
  inFlight ??= attempt().finally(() => { inFlight = null })
  return inFlight
}
