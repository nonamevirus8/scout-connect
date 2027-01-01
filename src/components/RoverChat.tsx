import { useCallback, useEffect, useRef, useState } from 'react'
import Turnstile, { turnstileConfigured, verifyTurnstileToken } from './Turnstile'
import { MatchingWait } from './ui'
import { MessageReactions, isReactionKind, reactionSummary, type ReactionKind } from './Reactions'
import { getDeviceToken } from '../lib/deviceToken'
import { ensureRealtimeAuth } from '../lib/realtimeAuth'
import {
  clearChat, loadChat, mergeMessages, saveActiveChat, saveChat, type ChatMsg,
} from '../lib/chatStore'
import {
  API_URL, REALTIME_PRIVATE, errorMessage, isBannedError, parseIcebreaker, parseMatch, parsePublicStats, supabase,
  type MatchInfo, type Member, type Pool,
} from '../lib/supabase'

/* ------------------------------------------------------------------ */
/* Report dialog — shared by Rover chat and Scout rooms.               */
/* ------------------------------------------------------------------ */

const REPORT_CATEGORIES = [
  'Harassment or bullying',
  'Sexual content or requests',
  'Asking for personal contact details',
  'Hate speech',
  'Threats or safety concern',
  'Spam or scam',
  'Other',
]

export function ReportDialog({ pool, matchId, roomId, reportedPseudonym, holdOnReport, onSubmitted, onClose }: {
  pool: Pool
  matchId?: string
  roomId?: string
  reportedPseudonym?: string
  /** Scout Circle: reported member goes on hold until moderator/admin review. */
  holdOnReport?: boolean
  onSubmitted?: () => void
  onClose: () => void
}) {
  const [category, setCategory] = useState(REPORT_CATEGORIES[0])
  const [note, setNote] = useState('')
  const [token, setToken] = useState<string | null>(null)
  const [widgetKey, setWidgetKey] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)

  async function submit() {
    setError(null)
    if (!API_URL) { setError('Reporting is unavailable right now. Please leave the chat and tell a trusted adult.'); return }
    if (!token) { setError('Please complete the bot check before sending the report.'); return }
    setBusy(true)
    try {
      const r = await fetch(`${API_URL}/api/report`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-device-token': getDeviceToken() },
        body: JSON.stringify({
          pool,
          match_id: matchId ?? null,
          room_id: roomId ?? null,
          reported_pseudonym: reportedPseudonym ?? null,
          category,
          note: note.trim() || null,
          turnstile_token: token,
          token,
        }),
      })
      const data = (await r.json().catch(() => ({}))) as { error?: string }
      if (!r.ok) {
        if (r.status === 429) {
          throw new Error(data.error ?? 'You have reached the report limit (10 reports per day). Please try again tomorrow — if someone is in danger, contact a trusted adult or local emergency services now.')
        }
        throw new Error(data.error ?? 'Report failed. Please try again.')
      }
      setDone(true)
      onSubmitted?.()
    } catch (e) {
      setError(errorMessage(e, 'Report failed. Please check your connection and try again.'))
      setToken(null)
      setWidgetKey((k) => k + 1) // Turnstile tokens are single-use
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" role="presentation" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="report-title"
        onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2 id="report-title">Report{reportedPseudonym ? ` ${reportedPseudonym}` : ''}</h2>
          <button type="button" className="icon-btn" aria-label="Close report" onClick={onClose}>×</button>
        </div>
        {done ? (
          <>
            <p role="status">Thank you — your report was sent for review.{holdOnReport
              ? ' The reported member is now on hold and cannot chat until an admin reviews it.'
              : ' Reports are reviewed by a person; confirmed violations add a strike to the reported member.'}</p>
            <button type="button" className="primary" onClick={onClose}>Done</button>
          </>
        ) : (
          <>
            <p className="muted">Tell us what happened.
              You can send up to 10 reports per day.{holdOnReport
                ? ' Sending this report puts the reported member on hold (no chatting) until moderator/admin review.' : ''}</p>
            {error && <p className="notice error" role="alert">{error}</p>}
            <label className="field">
              <span>Category</span>
              <select value={category} onChange={(e) => setCategory(e.target.value)}>
                {REPORT_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
            <label className="field">
              <span>What happened? (optional, no personal details)</span>
              <textarea value={note} maxLength={1000} rows={4}
                onChange={(e) => setNote(e.target.value)}
                placeholder="Describe the behaviour, not who you are." />
            </label>
            <Turnstile key={widgetKey} onToken={setToken} />
            <div className="row">
              <button type="button" className="primary" disabled={busy || !token} onClick={() => void submit()}>
                {busy ? 'Sending…' : 'Send report'}
              </button>
              <button type="button" className="ghost" onClick={onClose}>Cancel</button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Rover lobby + 1:1 chat (18–25 pool only).                           */
/* ------------------------------------------------------------------ */

const CHAT_SECONDS = 12 * 60
const FRIEND_AFTER_SECONDS = 5 * 60

type Msg = ChatMsg

export default function RoverChat({ member, initialMatch, jamboree, meetPref, theme, onToggleTheme, onBack, onBanned }: {
  member: Member
  initialMatch?: MatchInfo | null
  jamboree?: { on: boolean; tag: string | null }
  meetPref?: string
  theme?: 'light' | 'dark'
  onToggleTheme?: () => void
  onBack: () => void
  onBanned: () => void
}) {
  const [match, setMatch] = useState<MatchInfo | null>(initialMatch ?? null)
  const [friended, setFriended] = useState(Boolean(initialMatch?.friended))
  const [searching, setSearching] = useState(false)
  const [searchSecs, setSearchSecs] = useState(0)
  // Country preference was already chosen on the entry form — no extra page.
  const [countryOnly] = useState(meetPref === 'bangladesh')
  const [useEventFilter] = useState(Boolean(jamboree?.on && jamboree?.tag))
  const [eventTag] = useState(jamboree?.tag ?? '')
  const [token, setToken] = useState<string | null>(null)
  const [widgetKey, setWidgetKey] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [messages, setMessages] = useState<Msg[]>([])
  const [draft, setDraft] = useState('')
  const [typing, setTyping] = useState(false)
  const [ended, setEnded] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now())
  const [icebreaker, setIcebreaker] = useState<string | null>(null)
  const [nickname, setNickname] = useState(member.pseudonym)
  const [partnerNick, setPartnerNick] = useState<string | null>(null)
  const [showNick, setShowNick] = useState(false)
  const [showReport, setShowReport] = useState(false)
  const [friendState, setFriendState] = useState<'none' | 'requested' | 'incoming' | 'friends'>(
    initialMatch?.friended ? 'friends' : 'none',
  )
  const [blocked, setBlocked] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [savedNote, setSavedNote] = useState<string | null>(null)
  const [online, setOnline] = useState<number | null>(null)
  const [chatPaused, setChatPaused] = useState<string | null>(null)
  const [msgReactions, setMsgReactions] = useState<Record<string, Record<string, string>>>({})
  const [conn, setConn] = useState<'connecting' | 'connected' | 'reconnecting' | 'offline'>('connecting')
  const [partnerOnline, setPartnerOnline] = useState<boolean | null>(null)
  const [unread, setUnread] = useState(0)
  const [pickerFor, setPickerFor] = useState<string | null>(null)
  const chan = useRef<ReturnType<NonNullable<typeof supabase>['channel']> | null>(null)
  const searchTimer = useRef<number | null>(null)
  const credited = useRef(false)
  const bottomRef = useRef<HTMLDivElement>(null)
  const typingTimer = useRef<number | null>(null)
  const messagesRef = useRef<Msg[]>([])
  const reactionsRef = useRef<Record<string, Record<string, string>>>({})
  const seqRef = useRef(0)
  const subscribedRef = useRef(false)
  const matchRef = useRef<MatchInfo | null>(null)
  const retryTimers = useRef(new Map<string, number>())
  const lastTypingSent = useRef(0)
  const unreadRef = useRef(0)

  // Admin chat controls apply to open sessions too: global chat /
  // maintenance pauses sending within 30 seconds (new-conversation
  // off only blocks new matching, handled server-side).
  useEffect(() => {
    if (!API_URL) return
    const check = () => fetch(`${API_URL}/api/public-config`, { cache: 'no-store' })
      .then((r) => r.json())
      .then((d: { chat_controls?: { live_chat?: boolean; maintenance?: boolean; message?: string } }) => {
        const c = d.chat_controls
        setChatPaused(c && (c.maintenance || c.live_chat === false)
          ? (c.message || 'Chat is briefly paused. Please try again soon.') : null)
      }).catch(() => {})
    check(); const id = setInterval(check, 30000)
    return () => clearInterval(id)
  }, [])

  const elapsed = match ? Math.max(0, Math.floor((now - new Date(match.startedAt).getTime()) / 1000)) : 0
  const remaining = Math.max(0, CHAT_SECONDS - elapsed)

  const creditStreaks = useCallback((matchId: string) => {
    if (credited.current || !supabase) return
    credited.current = true
    void supabase.rpc('credit_streaks', { p_match_id: matchId })
  }, [])

  /* ---- chat channel: reliable realtime (2027-01-01 fix) ----
   * Root cause of silent loss: broadcast is ephemeral and send()
   * reports ok via REST fallback even when the private channel was
   * denied (CHANNEL_ERROR), and the old code ignored channel status.
   * Now: auth link is (re)ensured before subscribing, status is
   * shown honestly, every message needs a partner ack with retry,
   * reconnect triggers a peer sync so both devices converge to
   * identical history, and history persists locally per
   * conversation (never on the server). */
  const persist = useCallback((matchId: string) => {
    saveChat(matchId, {
      messages: messagesRef.current,
      reactions: reactionsRef.current,
      mySeq: seqRef.current,
      unread: unreadRef.current,
    })
  }, [])

  const applyMessages = useCallback((matchId: string, next: Msg[]) => {
    messagesRef.current = next
    setMessages(next)
    persist(matchId)
  }, [persist])

  const broadcast = useCallback((event: string, payload: Record<string, unknown>) => {
    const ch = chan.current
    if (!ch || !subscribedRef.current) return Promise.resolve('not-subscribed')
    return ch.send({ type: 'broadcast', event, payload })
  }, [])

  const sendWire = useCallback((matchId: string, msg: Msg, attempt = 0) => {
    void broadcast('msg', {
      id: msg.id, text: msg.text, at: msg.at, seq: msg.seq,
      matchId, sender: member.id,
    }).then(() => {
      // Delivery is proven only by the partner ack, never by send().
      const prev = retryTimers.current.get(msg.id)
      if (prev) window.clearTimeout(prev)
      const t = window.setTimeout(() => {
        const cur = messagesRef.current.find((m) => m.id === msg.id)
        if (!cur || cur.delivered || cur.seen) return
        if (attempt >= 4) {
          applyMessages(matchId, messagesRef.current.map((m) =>
            m.id === msg.id ? { ...m, failed: true } : m))
          return
        }
        sendWire(matchId, cur, attempt + 1)
      }, 3000)
      retryTimers.current.set(msg.id, t)
    })
  }, [broadcast, member.id, applyMessages])

  useEffect(() => {
    if (!match || !supabase) return
    const matchId = match.matchId
    matchRef.current = match
    credited.current = false
    // Restore this conversation's local history (refresh / return).
    const snap = loadChat(matchId)
    seqRef.current = snap.mySeq
    unreadRef.current = snap.unread
    setUnread(snap.unread)
    reactionsRef.current = snap.reactions
    setMsgReactions(snap.reactions); setPickerFor(null)
    messagesRef.current = snap.messages
    setMessages(snap.messages)
    setEnded(null)
    setPartnerNick(null)
    setConn('connecting'); setPartnerOnline(null)
    subscribedRef.current = false
    saveActiveChat({
      matchId, partnerPseudonym: match.partnerPseudonym,
      partnerCountry: match.partnerCountry, startedAt: match.startedAt,
      friended: Boolean(match.friended),
    })
    try { sessionStorage.setItem('scout-connect.in-chat', matchId) } catch { /* ignore */ }

    let disposed = false
    let ch: ReturnType<NonNullable<typeof supabase>['channel']> | null = null

    const markRead = () => {
      const ids = messagesRef.current.filter((m) => !m.mine).map((m) => m.id)
      if (ids.length) void broadcast('read', { msgIds: ids.slice(-100), matchId })
      if (unreadRef.current) {
        unreadRef.current = 0; setUnread(0); persist(matchId)
      }
    }
    const onVisible = () => { if (!document.hidden) markRead() }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)

    const start = async () => {
      // Retry auth linking here: entry may have failed transiently,
      // and a stale link makes every private channel CHANNEL_ERROR.
      const auth = await ensureRealtimeAuth()
      if (disposed || !supabase) return
      if (auth.status === 'unavailable') setConn('reconnecting')
      ch = supabase.channel(`match:${matchId}`, {
        config: {
          private: REALTIME_PRIVATE,
          broadcast: { self: false },
          presence: { key: member.id },
        },
      })
      chan.current = ch
      ch.on('broadcast', { event: 'msg' }, ({ payload }) => {
        const p = payload as { id?: string; text?: string; at?: number; seq?: number; matchId?: string; sender?: string }
        if (p.matchId && p.matchId !== matchId) return // never leak across conversations
        if (typeof p.text !== 'string' || !p.text || typeof p.id !== 'string') return
        if (p.sender === member.id) return
        const incoming: Msg = {
          id: p.id, mine: false, sender: p.sender, text: p.text.slice(0, 2000),
          at: typeof p.at === 'number' ? p.at : Date.now(),
          seq: typeof p.seq === 'number' ? p.seq : 0,
        }
        const isNew = !messagesRef.current.some((m) => m.id === incoming.id)
        applyMessages(matchId, mergeMessages(messagesRef.current, [incoming]))
        void broadcast('ack', { msgId: incoming.id, matchId })
        if (isNew) {
          if (document.hidden || !document.hasFocus()) {
            unreadRef.current += 1; setUnread(unreadRef.current); persist(matchId)
            try { navigator.vibrate?.(40) } catch { /* ignore */ }
          } else {
            void broadcast('read', { msgIds: [incoming.id], matchId })
          }
        }
        setTyping(false)
      })
        .on('broadcast', { event: 'ack' }, ({ payload }) => {
          const id = (payload as { msgId?: string }).msgId
          if (!id) return
          const t = retryTimers.current.get(id)
          if (t) { window.clearTimeout(t); retryTimers.current.delete(id) }
          applyMessages(matchId, messagesRef.current.map((m) =>
            m.id === id ? { ...m, delivered: true, failed: false } : m))
        })
        .on('broadcast', { event: 'read' }, ({ payload }) => {
          const ids = (payload as { msgIds?: string[] }).msgIds ?? []
          if (!ids.length) return
          const set = new Set(ids)
          applyMessages(matchId, messagesRef.current.map((m) =>
            set.has(m.id) ? { ...m, delivered: true, seen: true, failed: false } : m))
        })
        .on('broadcast', { event: 'sync-request' }, ({ payload }) => {
          const have = new Set((payload as { ids?: string[] }).ids ?? [])
          const missing = messagesRef.current.filter((m) => !have.has(m.id)).slice(-200)
          void broadcast('sync', {
            matchId,
            messages: missing.map((m) => ({
              id: m.id, text: m.text, at: m.at, seq: m.seq,
              sender: m.sender ?? (m.mine ? member.id : 'partner'),
            })),
            reactions: reactionsRef.current,
          })
        })
        .on('broadcast', { event: 'sync' }, ({ payload }) => {
          const p = payload as { matchId?: string; messages?: Array<Record<string, unknown>>; reactions?: Record<string, Record<string, string>> }
          if (p.matchId && p.matchId !== matchId) return
          const incoming: Msg[] = (p.messages ?? [])
            .filter((m) => typeof m.id === 'string' && typeof m.text === 'string')
            .map((m) => ({
              id: m.id as string,
              mine: m.sender === member.id,
              sender: typeof m.sender === 'string' ? m.sender : undefined,
              text: (m.text as string).slice(0, 2000),
              at: typeof m.at === 'number' ? m.at : Date.now(),
              seq: typeof m.seq === 'number' ? m.seq : 0,
              delivered: m.sender === member.id ? true : undefined,
            }))
          if (incoming.length) {
            applyMessages(matchId, mergeMessages(messagesRef.current, incoming))
            const ackIds = incoming.filter((m) => !m.mine).map((m) => m.id)
            for (const id of ackIds.slice(-50)) void broadcast('ack', { msgId: id, matchId })
          }
          if (p.reactions && typeof p.reactions === 'object') {
            const merged = { ...reactionsRef.current }
            for (const [id, r] of Object.entries(p.reactions)) {
              merged[id] = { ...(merged[id] ?? {}), ...(r?.partner ? { partner: r.partner } : {}) }
            }
            reactionsRef.current = merged; setMsgReactions(merged); persist(matchId)
          }
        })
        .on('broadcast', { event: 'typing' }, () => {
          setTyping(true)
          if (typingTimer.current) window.clearTimeout(typingTimer.current)
          typingTimer.current = window.setTimeout(() => setTyping(false), 2500)
        })
        .on('broadcast', { event: 'nickname' }, ({ payload }) => {
          const nick = (payload as { nick?: string }).nick
          if (typeof nick === 'string' && nick.trim()) setPartnerNick(nick.trim().slice(0, 24))
        })
        .on('broadcast', { event: 'friend' }, () => { void refreshFriend(matchId) })
        .on('broadcast', { event: 'msg-reaction' }, ({ payload }) => {
          const p = payload as { msgId?: string; kind?: string | null }
          if (typeof p.msgId !== 'string' || !p.msgId) return
          if (p.kind !== null && !isReactionKind(p.kind)) return
          const next = { ...(reactionsRef.current[p.msgId] ?? {}) }
          if (p.kind) next.partner = p.kind; else delete next.partner
          reactionsRef.current = { ...reactionsRef.current, [p.msgId]: next }
          setMsgReactions(reactionsRef.current); persist(matchId)
        })
        .on('broadcast', { event: 'ended' }, ({ payload }) => {
          const reason = (payload as { reason?: string }).reason
          setEnded(reason ?? 'Your partner ended the chat.')
          saveActiveChat(null)
          creditStreaks(matchId)
        })
        .on('presence', { event: 'sync' }, () => {
          const keys = Object.keys(ch?.presenceState() ?? {})
          setPartnerOnline(keys.some((k) => k !== member.id))
        })
        .subscribe((status) => {
          if (disposed) return
          if (status === 'SUBSCRIBED') {
            subscribedRef.current = true
            setConn('connected')
            void ch?.track({ online_at: new Date().toISOString() })
            // Converge history + resend anything unacked.
            void broadcast('sync-request', {
              matchId, ids: messagesRef.current.map((m) => m.id).slice(-200),
            })
            for (const m of messagesRef.current) {
              if (m.mine && !m.delivered && !m.seen) sendWire(matchId, m)
            }
            if (!document.hidden) markRead()
          } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            subscribedRef.current = false
            setConn('reconnecting')
            // Repair a stale auth link, then rejoin once.
            void ensureRealtimeAuth().then(() => {
              if (!disposed && ch && !subscribedRef.current) {
                void supabase?.removeChannel(ch).then(() => { if (!disposed) void start() })
              }
            })
          } else if (status === 'CLOSED') {
            subscribedRef.current = false
            if (!disposed) setConn('offline')
          }
        })
    }
    void start()
    void supabase.rpc('daily_icebreaker', { p_pool: 'rover' }).then(({ data }) => {
      setIcebreaker(parseIcebreaker(data))
    })
    void refreshFriend(matchId)
    const poll = window.setInterval(() => { void refreshFriend(matchId) }, 5000)
    return () => {
      disposed = true
      window.clearInterval(poll)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
      for (const t of retryTimers.current.values()) window.clearTimeout(t)
      retryTimers.current.clear()
      subscribedRef.current = false
      if (ch) void supabase?.removeChannel(ch)
      if (chan.current === ch) chan.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [match?.matchId])

  async function refreshFriend(matchId: string) {
    if (!supabase) return
    const { data } = await supabase.rpc('match_partner', { p_match_id: matchId })
    const info = parseMatch(data)
    if (!info) return
    if (info.friended) { setFriended(true); setFriendState('friends'); creditStreaks(matchId) }
    else if (info.incomingFriendRequest) setFriendState((s) => (s === 'friends' ? s : 'incoming'))
    if (info.status && /ended|closed/i.test(info.status)) {
      setEnded((e) => e ?? 'This chat has ended.')
    }
  }

  /* ---- timers ---- */
  useEffect(() => {
    if (!match || ended) return
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [match, ended])

  useEffect(() => {
    if (!match || friended || ended || remaining > 0) return
    setEnded('Your 12 minutes are up. Become friends during a chat to keep talking without a timer.')
    creditStreaks(match.matchId)
    void supabase?.rpc('end_match', { p_match_id: match.matchId })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [remaining, friended, ended, match?.matchId])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages, typing])

  /* ---- searching ---- */
  const stopSearching = useCallback(async (leaveQueue: boolean) => {
    if (searchTimer.current) { window.clearTimeout(searchTimer.current); searchTimer.current = null }
    setSearching(false)
    if (leaveQueue && supabase) await supabase.rpc('leave_queue')
  }, [])

  useEffect(() => () => { void stopSearching(true) }, [stopSearching])

  // Real online count from backend public_stats while waiting — never faked.
  useEffect(() => {
    if (!supabase) return
    let live = true
    const load = () => void supabase!.rpc('public_stats').then(({ data, error }) => {
      if (live && !error) setOnline(parsePublicStats(data).scoutsOnline)
    })
    load()
    const id = window.setInterval(load, 5000)
    return () => { live = false; window.clearInterval(id) }
  }, [match?.matchId])

  useEffect(() => {
    if (!searching) return
    const t = window.setInterval(() => setSearchSecs((s) => s + 1), 1000)
    return () => { window.clearInterval(t) }
  }, [searching])

  async function tryMatch(): Promise<boolean> {
    if (!supabase) return false
    // Matching goes through the API Worker so Admin chat controls
    // (global / new conversations / maintenance) gate it server-side
    // on every attempt; the Worker forwards our device token to the
    // find_match RPC, which still enforces pool/ban/block rules.
    if (!API_URL) throw new Error('Matching is unavailable right now. Please try again soon.')
    const r = await fetch(`${API_URL}/api/match/find`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-device-token': getDeviceToken() },
      body: JSON.stringify({
        country_filter: countryOnly ? member.country : null,
        event_tag: jamboree?.on && useEventFilter ? (eventTag.trim() || jamboree.tag) : null,
      }),
    })
    const payload = await r.json().catch(() => ({})) as { match?: unknown; error?: string }
    if (!r.ok) {
      const err = new Error(payload.error || 'Matching hiccup — please try again.')
      if (isBannedError(err)) { onBanned(); return true }
      throw err
    }
    const data = payload.match ?? null
    const found = parseMatch(data)
    if (!found) return false
    // Enrich with partner details when find_match only returned an id.
    let info = found
    if (!found.partnerCountry) {
      const { data: partner } = await supabase.rpc('match_partner', { p_match_id: found.matchId })
      info = parseMatch(partner) ?? found
    }
    await stopSearching(false)
    setFriended(Boolean(info.friended))
    setFriendState(info.friended ? 'friends' : 'none')
    setMatch(info)
    setNow(Date.now())
    return true
  }

  const autoStartedFor = useRef<string | null>(null)
  const [autoBlocked, setAutoBlocked] = useState(false)
  async function startSearch(tok: string) {
    setError(null)
    if (!supabase) { setError('Matching is unavailable right now. Please try again soon.'); return }
    try {
      await verifyTurnstileToken(tok)
    } catch (e) {
      setError(errorMessage(e))
      setAutoBlocked(true) // no auto-retry loop; user taps Try again
      setToken(null); setWidgetKey((k) => k + 1)
      return
    }
    setToken(null); setWidgetKey((k) => k + 1)
    setSearching(true)
    setSearchSecs(0)
    // Realtime: a match row appearing for us ends the wait immediately;
    // polling find_match is the reliable path if realtime is filtered.
    const ch = supabase.channel('my-matches')
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'matches' }, (payload) => {
        const row = payload.new as { id?: string }
        if (row.id) {
          void supabase?.rpc('match_partner', { p_match_id: row.id }).then(async ({ data }) => {
            const info = parseMatch(data)
            if (info) {
              await stopSearching(false)
              setMatch(info); setNow(Date.now())
              void supabase?.removeChannel(ch)
            }
          })
        }
      })
      .subscribe()
    try {
      if (await tryMatch()) { void supabase.removeChannel(ch); return }
    } catch (e) {
      setError(errorMessage(e, 'Could not join the queue. Please try again.'))
      setAutoBlocked(true)
      await stopSearching(true)
      void supabase.removeChannel(ch)
      return
    }
    // Fast pairing (owner 2027-01-01): the waiter must pair the
    // moment another Scout comes online. Realtime INSERT notify is
    // filtered out (matches RLS resolves identity from the
    // x-device-token header, which the websocket does not carry),
    // so polling is the real path — poll every 700ms at first
    // (was 3000ms), easing off only on a long quiet wait.
    const startedAt = Date.now()
    let inFlight = false
    const tick = () => {
      const waited = Date.now() - startedAt
      const delay = waited < 60000 ? 700 : waited < 180000 ? 1500 : 3000
      searchTimer.current = window.setTimeout(() => {
        if (inFlight) { tick(); return }
        inFlight = true
        void tryMatch()
          .then((hit) => { if (hit) void supabase?.removeChannel(ch); else tick() })
          .catch((e) => { setError(errorMessage(e, 'Matching hiccup — still trying…')); tick() })
          .finally(() => { inFlight = false })
      }, delay)
    }
    tick()
  }

  // Owner flow 2026-12-31: Start chatting -> verification -> matching/chat.
  // No intermediate lobby page: as soon as the quick check passes, matching
  // starts automatically.
  useEffect(() => {
    if (!match && !searching && !autoBlocked && token && autoStartedFor.current !== token) {
      autoStartedFor.current = token
      void startSearch(token)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, match, searching, autoBlocked])

  /* ---- chat actions ---- */
  function queueMessage(text: string) {
    if (!match) return
    seqRef.current += 1
    const msg: Msg = {
      id: crypto.randomUUID(), mine: true, sender: member.id,
      text: text.slice(0, 2000), at: Date.now(), seq: seqRef.current,
    }
    applyMessages(match.matchId, mergeMessages(messagesRef.current, [msg]))
    // If the channel is still joining/reconnecting, the SUBSCRIBED
    // handler resends every unacked message — nothing is dropped.
    if (subscribedRef.current) sendWire(match.matchId, msg)
  }

  function send() {
    const text = draft.trim()
    if (!text || !match || ended || chatPaused) return
    queueMessage(text)
    setDraft('')
  }

  function sendStarter(text: string) {
    if (!match || ended || chatPaused) return
    queueMessage(text)
  }

  function retryMessage(msg: Msg) {
    if (!match) return
    applyMessages(match.matchId, messagesRef.current.map((m) =>
      m.id === msg.id ? { ...m, failed: false, at: Date.now() } : m))
    sendWire(match.matchId, { ...msg, at: Date.now() })
  }

  function reactTo(msgId: string, kind: ReactionKind | null) {
    const next = { ...(reactionsRef.current[msgId] ?? {}) }
    if (kind) next.me = kind; else delete next.me
    reactionsRef.current = { ...reactionsRef.current, [msgId]: next }
    setMsgReactions(reactionsRef.current)
    if (match) persist(match.matchId)
    setPickerFor(null)
    void broadcast('msg-reaction', { msgId, kind })
  }

  async function endChat(reason: string, opts: { block?: boolean; next?: boolean } = {}) {
    if (!match) return
    void broadcast('ended', { reason, matchId: match.matchId })
    creditStreaks(match.matchId)
    saveActiveChat(null)
    try { sessionStorage.removeItem('scout-connect.in-chat') } catch { /* ignore */ }
    if (opts.next || opts.block) clearChat(match.matchId)
    await supabase?.rpc('end_match', { p_match_id: match.matchId })
    if (opts.block) setBlocked(true)
    if (opts.next) { setMatch(null); setEnded(null); setFriendState('none'); setFriended(false) }
    else setEnded(reason)
  }

  async function requestFriend() {
    if (!match || !supabase) return
    setError(null)
    const { data, error: err } = await supabase.rpc('request_friend', { p_match_id: match.matchId })
    if (err) { setError(errorMessage(err, 'Friend request failed. Please try again.')); return }
    const info = parseMatch(data)
    if (info?.friended) { setFriended(true); setFriendState('friends'); creditStreaks(match.matchId) }
    else setFriendState('requested')
    void broadcast('friend', { matchId: match.matchId })
  }

  async function respondFriend(accept: boolean) {
    if (!match || !supabase) return
    setError(null)
    const { data, error: err } = await supabase.rpc('respond_friend', {
      p_match_id: match.matchId, p_accept: accept,
    })
    if (err) { setError(errorMessage(err, 'Could not answer the friend request.')); return }
    const info = parseMatch(data)
    if (accept && (info?.friended ?? true)) {
      setFriended(true); setFriendState('friends'); creditStreaks(match.matchId)
    } else {
      setFriendState('none')
    }
    void broadcast('friend', { matchId: match.matchId })
  }

  function saveChatLocal() {
    if (!match) return
    const lines = messages.map((m) => `${m.mine ? nickname : (partnerNick ?? match.partnerPseudonym)}: ${m.text}`)
    const text = `Scout Connect chat ${match.matchId.slice(0, 8)} — ${new Date(match.startedAt).toLocaleString()}\n\n${lines.join('\n')}`
    try { localStorage.setItem(`scout-connect.saved-chat.${match.matchId}`, text) } catch { /* ignore */ }
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
    a.download = `scout-connect-chat-${match.matchId.slice(0, 8)}.txt`
    a.click(); URL.revokeObjectURL(a.href)
    setSavedNote('Chat saved on this phone.'); setMenuOpen(false)
  }
  function saveNickname() {
    const nick = nickname.trim().slice(0, 24)
    if (!nick) return
    setNickname(nick)
    setShowNick(false)
    void broadcast('nickname', { nick })
  }

  /* ---- render: matching interface; verification only at its bottom.
   * No separate quick-check page: the matching screen shows at once,
   * the visible Cloudflare verify box sits under it, and matching
   * starts automatically the moment verification passes. ---- */
  if (!match) {
    return (
      <section aria-label="Finding your stranger">
        <div className="chat-topbar">
          <button type="button" className="ghost small" onClick={onBack}>← Back</button>
          {onToggleTheme && (
            <button type="button" className="theme-pill" aria-pressed={theme === 'dark'}
              onClick={onToggleTheme}>{theme === 'dark' ? '☀ Light' : '☾ Dark'}</button>
          )}
        </div>
        {blocked && <p className="notice" role="status">That member was blocked on this device and the chat ended.</p>}
        <MatchingWait title="Finding your stranger..." online={online}
          onCancel={() => { void stopSearching(true); onBack() }}>
          {searching && searchSecs >= 30 && (
            <p className="notice" role="status">
              No match yet after 30 seconds — the queue may be quiet right now.
              Keep waiting, or cancel and come back at a busier time.
              We will not invent a partner for you.
            </p>
          )}
          {searching && (
            <p className="turnstile-status" role="status">✓ Verified by Cloudflare — pairing you with a random online Scout…</p>
          )}
          {!searching && (
            <div className="matching-verify">
              {error && <p className="notice error" role="alert">{error}</p>}
              <p className="muted small">Quick verification — keeps bots out. Matching starts automatically.</p>
              <Turnstile key={widgetKey} onToken={setToken} />
              {autoBlocked && (
                <button type="button" className="primary big" disabled={!token || !turnstileConfigured}
                  onClick={() => { setAutoBlocked(false); autoStartedFor.current = null }}>
                  Try again
                </button>
              )}
            </div>
          )}
        </MatchingWait>
      </section>
    )
  }

  /* ---- render: chat ---- */
  const partnerLabel = partnerNick ?? match.partnerPseudonym
  const mins = Math.floor(remaining / 60)
  const secs = String(remaining % 60).padStart(2, '0')

  return (
    <section className="chat-shell" aria-labelledby="rover-chat-title">
      <div className="chat-topbar compact">
        <img className="brand-logo chat-logo" src="/logo.png" alt="" width={34} height={34} />
        <div className="chat-head-main">
          <strong id="rover-chat-title">{typing ? `${partnerLabel} is typing…` : partnerLabel}</strong>
          <span className="chat-online"><span className="online-dot" aria-hidden="true" />
            {ended ? 'Chat ended'
              : conn !== 'connected' ? (conn === 'connecting' ? 'Connecting…' : 'Reconnecting…')
              : partnerOnline ? 'Online now'
              : partnerOnline === false ? 'Partner offline'
              : online !== null ? `${online.toLocaleString()} online` : 'Connected'}
            {unread > 0 ? ` · ${unread} new` : ''}
            {match.partnerCountry ? ` · ${match.partnerCountry}` : ''}</span>
        </div>
        <p className="timer" aria-label={friended ? 'Friends chat, no timer' : `${mins} minutes ${secs} seconds left`}>
          {friended ? '★' : `${mins}:${secs}`}
        </p>
        <div className="chat-menu-wrap">
          <button type="button" className="chat-menu-btn" aria-label="Chat menu" aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}>⋮</button>
          {menuOpen && (
            <div className="chat-menu" role="menu">
              <button type="button" onClick={onBack}>⌂ Back to home</button>
              {onToggleTheme && <button type="button" onClick={onToggleTheme}>{theme === 'dark' ? '☀ Light' : '☾ Dark'}</button>}
              <button type="button" onClick={saveChatLocal}>⬇ Save chat on this phone</button>
              <button type="button" onClick={() => { setMenuOpen(false); setShowNick(true) }}>⚙ Nickname: {nickname}</button>
              <button type="button" onClick={() => { setMenuOpen(false); if (!friended && elapsed >= FRIEND_AFTER_SECONDS && friendState === 'none') void requestFriend(); else onBack() }}>★ Friends</button>
              <button type="button" className="danger-item" onClick={() => { setMenuOpen(false); setShowReport(true) }}>⚠ Report stranger</button>
              <button type="button" className="danger-item" onClick={() => { if (window.confirm('Block this stranger and end the chat?')) { setMenuOpen(false); void endChat('Your partner blocked this chat and left.', { block: true, next: true }) } }}>⊘ Block stranger</button>
            </div>
          )}
        </div>
      </div>
      <div className="safety-bar" aria-label="Safety actions">
        <button type="button" onClick={() => setShowReport(true)}>⚠ Report</button>
        <button type="button" onClick={() => { if (window.confirm('Block this stranger and end the chat?')) void endChat('Your partner blocked this chat and left.', { block: true, next: true }) }}>⊘ Block</button>
        <button type="button" onClick={() => { if (window.confirm('Leave this chat?')) onBack() }}>Leave</button>
      </div>
      <p className="chat-meta">Chat {match.matchId.slice(0, 8)} · {new Date(match.startedAt).toLocaleString([], { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}</p>
      <p className="chat-hello">You are now chatting with a fellow Scout. Say hi!</p>
      {savedNote && <p className="notice success" role="status">{savedNote}</p>}

      {!ended && messages.length === 0 && (
        <div className="starter-pills">
          <p>Not sure how to start?</p>
          {[icebreaker, 'Nice to meet you! What badge are you proudest of?', 'Which camp was your favourite?', 'Cricket, football or neither?']
            .filter((t): t is string => Boolean(t)).slice(0, 3).map((t) => (
              <button key={t} type="button" onClick={() => sendStarter(t)}>{t}</button>))}
        </div>
      )}
      {error && <p className="notice error" role="alert">{error}</p>}
      {chatPaused && !ended && <p className="notice" role="status">⏸ {chatPaused}</p>}

      {showNick && (
        <form className="row" onSubmit={(e) => { e.preventDefault(); saveNickname() }}>
          <label className="field grow">
            <span>Nickname for this chat (not your real name)</span>
            <input value={nickname} maxLength={24} autoComplete="off"
              onChange={(e) => setNickname(e.target.value)} />
          </label>
          <button type="submit" className="primary">Set</button>
        </form>
      )}

      {!friended && !ended && elapsed >= FRIEND_AFTER_SECONDS && friendState === 'none' && (
        <button type="button" className="primary" onClick={() => void requestFriend()}>
          ★ Request to become friends
        </button>
      )}
      {friendState === 'requested' && !friended && (
        <p className="notice" role="status">Friend request sent. If they accept, the timer stops
          and this chat stays in your Friends list.</p>
      )}
      {friendState === 'incoming' && !friended && !ended && (
        <div className="notice" role="alert">
          <p>{partnerLabel} wants to become friends. Accepting stops the 12-minute timer and
            lets you reopen this chat later from your Friends list.</p>
          <div className="row">
            <button type="button" className="primary" onClick={() => void respondFriend(true)}>Accept</button>
            <button type="button" className="ghost" onClick={() => void respondFriend(false)}>Decline</button>
          </div>
        </div>
      )}

      <div className="messages" aria-live="polite" aria-label="Chat messages">
        {messages.map((m) => {
          const summary = reactionSummary(msgReactions[m.id], 'me')
          return (
          <div key={m.id} className={m.mine ? 'msg-row mine' : 'msg-row theirs'}>
            <div className={m.mine ? 'bubble mine' : 'bubble theirs tappable'}
              {...(!m.mine && !ended ? {
                role: 'button', tabIndex: 0, title: 'Tap to react',
                'aria-label': `${partnerLabel}: ${m.text}. Tap to react.`,
                onClick: () => setPickerFor((cur) => (cur === m.id ? null : m.id)),
                onKeyDown: (e: React.KeyboardEvent) => {
                  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPickerFor((cur) => (cur === m.id ? null : m.id)) }
                },
              } : {})}>
              <span className="sr-only">{m.mine ? nickname : partnerLabel}: </span>
              <span>{m.text}</span>
            </div>
            <MessageReactions counts={summary.counts} mine={summary.mine}
              pickerOpen={pickerFor === m.id && !ended}
              onPick={(kind) => reactTo(m.id, kind)} />
            <time className="msg-time" dateTime={new Date(m.at).toISOString()}>
              {new Date(m.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
              {m.mine && (m.failed
                ? <button type="button" className="msg-retry" onClick={() => retryMessage(m)}> · Not delivered — tap to retry</button>
                : m.seen ? ' · Seen ✓✓' : m.delivered ? ' · Delivered ✓' : ' · Sending…')}
            </time>
          </div>
          )
        })}
        {typing && <p className="typing-line"><span className="typing-dots" aria-hidden="true"><i /><i /><i /></span>{partnerLabel} is typing</p>}
        <div ref={bottomRef} />
      </div>


      {ended ? (
        <div>
          <p className="stranger-left" role="status">{/partner|left|moved on|blocked/i.test(ended) ? 'Stranger left the chat.' : ended}</p>
          <div className="chat-over-card">
            <h3>Chat over. Talk to someone new?</h3>
            <div className="row">
              <button type="button" className="ghost" onClick={onBack}>Home</button>
              <button type="button" className="primary"
                onClick={() => { clearChat(match.matchId); saveActiveChat(null); setMatch(null); setEnded(null); setFriendState('none'); setFriended(false) }}>
                New chat
              </button>
            </div>
            <p><button type="button" className="ghost small" onClick={saveChatLocal}>⬇ Save chat on this phone</button></p>
            <p><button type="button" className="ghost small" onClick={() => setShowReport(true)}>Report stranger</button></p>
          </div>
        </div>
      ) : (
        <form className="composer" onSubmit={(e) => { e.preventDefault(); send() }}>
          <button type="button" className="next-btn"
            onClick={() => void endChat('Your partner moved on to the next chat.', { next: true })}>Next</button>
          <label className="sr-only" htmlFor="rover-msg">Message</label>
          <input id="rover-msg" value={draft} maxLength={2000} autoComplete="off"
            placeholder={chatPaused ? 'Chat paused by admin' : 'Type a message...'} disabled={Boolean(chatPaused)} onChange={(e) => {
              setDraft(e.target.value)
              const t = Date.now()
              if (t - lastTypingSent.current > 1500) {
                lastTypingSent.current = t
                void broadcast('typing', {})
              }
            }} />
          <button type="submit" className="send-btn" aria-label="Send message" disabled={!draft.trim() || Boolean(chatPaused)}>➤</button>
        </form>
      )}


      {showReport && (
        <ReportDialog pool="rover" matchId={match.matchId} reportedPseudonym={match.partnerPseudonym}
          onClose={() => setShowReport(false)} />
      )}
    </section>
  )
}
