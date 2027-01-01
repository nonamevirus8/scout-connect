import { useCallback, useEffect, useRef, useState } from 'react'
import Turnstile, { turnstileConfigured, verifyTurnstileToken } from './Turnstile'
import { MatchingWait } from './ui'
import { MessageReactions, isReactionKind, reactionSummary, type ReactionKind } from './Reactions'
import { getDeviceToken } from '../lib/deviceToken'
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
            <p className="muted">Chat messages are not stored, so tell us what happened.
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

interface Msg { id: string; mine: boolean; text: string; at: number }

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
  const [pickerFor, setPickerFor] = useState<string | null>(null)
  const chan = useRef<ReturnType<NonNullable<typeof supabase>['channel']> | null>(null)
  const searchTimer = useRef<number | null>(null)
  const credited = useRef(false)
  const bottomRef = useRef<HTMLDivElement>(null)
  const typingTimer = useRef<number | null>(null)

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

  /* ---- chat channel ---- */
  useEffect(() => {
    if (!match || !supabase) return
    credited.current = false
    setMessages([])
    setMsgReactions({}); setPickerFor(null)
    setEnded(null)
    setPartnerNick(null)
    const ch = supabase.channel(`match:${match.matchId}`, { config: { private: REALTIME_PRIVATE, broadcast: { self: false } } })
    chan.current = ch
    ch.on('broadcast', { event: 'msg' }, ({ payload }) => {
      const p = payload as { id?: string; text?: string }
      if (typeof p.text === 'string' && p.text) {
        setMessages((m) => [...m, { id: p.id ?? crypto.randomUUID(), mine: false, text: p.text as string, at: Date.now() }])
      }
      setTyping(false)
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
      .on('broadcast', { event: 'friend' }, () => { void refreshFriend(match.matchId) })
      .on('broadcast', { event: 'msg-reaction' }, ({ payload }) => {
        const p = payload as { msgId?: string; kind?: string | null }
        if (typeof p.msgId !== 'string' || !p.msgId) return
        if (p.kind !== null && !isReactionKind(p.kind)) return
        setMsgReactions((r) => {
          const next = { ...(r[p.msgId as string] ?? {}) }
          if (p.kind) next.partner = p.kind; else delete next.partner
          return { ...r, [p.msgId as string]: next }
        })
      })
      .on('broadcast', { event: 'ended' }, ({ payload }) => {
        const reason = (payload as { reason?: string }).reason
        setEnded(reason ?? 'Your partner ended the chat.')
        creditStreaks(match.matchId)
      })
      .subscribe()
    void supabase.rpc('daily_icebreaker', { p_pool: 'rover' }).then(({ data }) => {
      setIcebreaker(parseIcebreaker(data))
    })
    void refreshFriend(match.matchId)
    const poll = window.setInterval(() => { void refreshFriend(match.matchId) }, 5000)
    return () => {
      window.clearInterval(poll)
      void supabase?.removeChannel(ch)
      chan.current = null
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
    if (searchTimer.current) { window.clearInterval(searchTimer.current); searchTimer.current = null }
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
    const id = window.setInterval(load, 10000)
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
    searchTimer.current = window.setInterval(() => {
      void tryMatch().then((hit) => { if (hit) void supabase?.removeChannel(ch) })
        .catch((e) => setError(errorMessage(e, 'Matching hiccup — still trying…')))
    }, 3000)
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
  function send() {
    const text = draft.trim()
    if (!text || !match || ended || chatPaused) return
    const msg: Msg = { id: crypto.randomUUID(), mine: true, text: text.slice(0, 2000), at: Date.now() }
    setMessages((m) => [...m, msg])
    setDraft('')
    void chan.current?.send({ type: 'broadcast', event: 'msg', payload: { id: msg.id, text: msg.text } })
  }

  function sendStarter(text: string) {
    if (!match || ended || chatPaused) return
    const msg: Msg = { id: crypto.randomUUID(), mine: true, text, at: Date.now() }
    setMessages((m) => [...m, msg])
    void chan.current?.send({ type: 'broadcast', event: 'msg', payload: { id: msg.id, text } })
  }

  function reactTo(msgId: string, kind: ReactionKind | null) {
    setMsgReactions((r) => {
      const next = { ...(r[msgId] ?? {}) }
      if (kind) next.me = kind; else delete next.me
      return { ...r, [msgId]: next }
    })
    setPickerFor(null)
    void chan.current?.send({ type: 'broadcast', event: 'msg-reaction', payload: { msgId, kind } })
  }

  async function endChat(reason: string, opts: { block?: boolean; next?: boolean } = {}) {
    if (!match) return
    void chan.current?.send({ type: 'broadcast', event: 'ended', payload: { reason } })
    creditStreaks(match.matchId)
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
    void chan.current?.send({ type: 'broadcast', event: 'friend', payload: {} })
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
    void chan.current?.send({ type: 'broadcast', event: 'friend', payload: {} })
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
    void chan.current?.send({ type: 'broadcast', event: 'nickname', payload: { nick } })
  }

  /* ---- render: matching interface; verification only at its bottom.
   * No separate quick-check page: the matching screen shows at once,
   * the (usually invisible) Turnstile sits under it, and matching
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
            {ended ? 'Disconnected' : online !== null ? `${online.toLocaleString()} online` : 'Connected'}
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
              <button type="button" className="danger-item" onClick={() => { setMenuOpen(false); void endChat('Your partner blocked this chat and left.', { block: true, next: true }) }}>⊘ Block stranger</button>
            </div>
          )}
        </div>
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
                onClick={() => { setMatch(null); setEnded(null); setFriendState('none'); setFriended(false) }}>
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
              void chan.current?.send({ type: 'broadcast', event: 'typing', payload: {} })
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
