import { useEffect, useRef, useState } from 'react'
import Turnstile, { turnstileConfigured, verifyTurnstileToken } from './Turnstile'
import { ReportDialog } from './RoverChat'
import { MessageReactions, isReactionKind, reactionSummary, type ReactionKind } from './Reactions'
import { AI_MODERATION_ENABLED, REPLACEMENT_CONSENT_POLICY, SCOUT_GROUP_MAX, SCOUT_GROUP_MIN, SCOUT_REPORT_HOLD_ENABLED } from '../lib/flags'
import { moderateMessage } from '../lib/moderationClient'
import {
  REALTIME_PRIVATE, errorMessage, isBannedError, parseIcebreaker, parseScoutRoom, supabase,
  type Member, type ScoutRoomInfo,
} from '../lib/supabase'

/* Legacy supervised room: a moderator supervises a group adda
 * stranger Scouts. No 1:1 chat, no friend request, no DM UI here.
 * Report (bad comment / rules break) -> reported member ON HOLD:
 * composer disabled + their new messages dropped, until the
 * moderator releases after review or an admin resolves the
 * report. Staging broadcast enforces this in-room immediately; the
 * migration in supabase/migrations/20261230_scout_circle_hold.sql is
 * the server-side enforcement (hold columns + report trigger +
 * capacity 10) and must run on staging before pilot. */

interface Participant { key: string; pseudonym: string; country: string; role: string }
interface RoomMsg { id: string; senderKey: string; pseudonym: string; text: string; mine: boolean; at: number }

export default function ScoutRoom({ member, mode = 'scout', theme, onToggleTheme, onBack, onBanned }: {
  member: Member
  mode?: 'scout' | 'moderator'
  theme?: 'light' | 'dark'
  onToggleTheme?: () => void
  onBack: () => void
  onBanned: () => void
}) {
  const [room, setRoom] = useState<ScoutRoomInfo | null>(null)
  const [token, setToken] = useState<string | null>(null)
  const [widgetKey, setWidgetKey] = useState(0)
  const [joining, setJoining] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [noRoom, setNoRoom] = useState(false)
  const [participants, setParticipants] = useState<Participant[]>([])
  const [messages, setMessages] = useState<RoomMsg[]>([])
  const [draft, setDraft] = useState('')
  const [icebreaker, setIcebreaker] = useState<string | null>(null)
  const [replacementPrompt, setReplacementPrompt] = useState(false)
  const [replacementVote, setReplacementVote] = useState<'yes'|'no'|null>(null)
  const prevKeys = useRef<Set<string>>(new Set())
  const [blocked, setBlocked] = useState<Set<string>>(new Set())
  const [reportTarget, setReportTarget] = useState<Participant | null>(null)
  const [held, setHeld] = useState<Set<string>>(new Set())
  const chan = useRef<ReturnType<NonNullable<typeof supabase>['channel']> | null>(null)
  const myKey = useRef(`${member.id}-${crypto.randomUUID().slice(0, 8)}`)
  const bottomRef = useRef<HTMLDivElement>(null)
  const heldRef = useRef<Set<string>>(new Set())
  heldRef.current = held

  const isModerator = mode === 'moderator'
  // Server-authoritative only: moderator heartbeat freshness from
  // join/open/scout_room_status. Presence role claims are display-only
  // and never trusted for safeguarding.
  const moderatorHere = isModerator || room?.moderatorPresent === true

  async function join() {
    setError(null); setNoRoom(false)
    if (!supabase) { setError('Backend is not connected yet, so rooms are unavailable.'); return }
    if (!token) { setError('Please complete the bot check before joining a room.'); return }
    setJoining(true)
    try {
      await verifyTurnstileToken(token)
      setToken(null); setWidgetKey((k) => k + 1)
      const { data, error: err } = isModerator
        ? await supabase.rpc('moderator_open_room', {
            p_title: 'Icebreaker Room',
          })
        : await supabase.rpc('join_scout_room')
      if (err) {
        if (isBannedError(err)) { onBanned(); return }
        throw err
      }
      const info = parseScoutRoom(data)
      if (!info) { setNoRoom(true); return }
      setRoom(info)
    } catch (e) {
      setError(errorMessage(e, 'Could not join a room. Please try again.'))
      setToken(null); setWidgetKey((k) => k + 1)
    } finally {
      setJoining(false)
    }
  }

  /* Room channel: broadcast messages + presence for member count / moderator. */
  useEffect(() => {
    if (!room || !supabase) return
    setMessages([]); setParticipants([]); setBlocked(new Set()); setHeld(new Set()); setMsgReactions({}); setPickerFor(null)
    const ch = supabase.channel(`room:${room.roomId}`, {
      config: { private: REALTIME_PRIVATE, broadcast: { self: false }, presence: { key: myKey.current } },
    })
    chan.current = ch
    ch.on('broadcast', { event: 'msg' }, ({ payload }) => {
      const p = payload as { id?: string; senderKey?: string; pseudonym?: string; text?: string }
      if (p.senderKey && heldRef.current.has(p.senderKey)) return // on hold: cannot chat
      if (typeof p.text === 'string' && p.text) {
        setMessages((m) => [...m, {
          id: p.id ?? crypto.randomUUID(),
          senderKey: p.senderKey ?? 'unknown',
          pseudonym: (p.pseudonym ?? 'A Scout').slice(0, 24),
          text: p.text as string,
          mine: false,
          at: Date.now(),
        }])
      }
    })
      .on('broadcast', { event: 'msg-reaction' }, ({ payload }) => {
        const p = payload as { msgId?: string; senderKey?: string; kind?: string | null }
        if (typeof p.msgId !== 'string' || typeof p.senderKey !== 'string') return
        if (p.kind !== null && !isReactionKind(p.kind)) return
        setMsgReactions((r) => {
          const next = { ...(r[p.msgId as string] ?? {}) }
          if (p.kind) next[p.senderKey as string] = p.kind; else delete next[p.senderKey as string]
          return { ...r, [p.msgId as string]: next }
        })
      })
      .on('broadcast', { event: 'hold' }, ({ payload }) => {
        const p = payload as { targetKey?: string }
        if (p.targetKey) setHeld((h) => new Set(h).add(p.targetKey as string))
      })
      .on('broadcast', { event: 'release-hold' }, ({ payload }) => {
        const p = payload as { targetKey?: string }
        if (p.targetKey) setHeld((h) => { const n = new Set(h); n.delete(p.targetKey as string); return n })
      })
      .on('presence', { event: 'sync' }, () => {
        const state = ch.presenceState() as Record<string, Array<Record<string, unknown>>>
        const list: Participant[] = []
        for (const [key, metas] of Object.entries(state)) {
          const meta = metas[0] ?? {}
          list.push({
            key,
            pseudonym: typeof meta.pseudonym === 'string' ? meta.pseudonym : 'A Scout',
            country: typeof meta.country === 'string' ? meta.country : '',
            role: typeof meta.role === 'string' ? meta.role : 'member',
          })
        }
        setParticipants(list)
      })
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          void ch.track({
            pseudonym: member.pseudonym,
            country: member.country,
            role: isModerator ? 'moderator' : 'member',
            joined_at: new Date().toISOString(),
          })
        }
      })
    void supabase.rpc('daily_icebreaker', { p_pool: 'scout' }).then(({ data }) => {
      setIcebreaker(parseIcebreaker(data))
    })
    return () => {
      void supabase?.removeChannel(ch)
      chan.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room?.roomId])

  /* Moderator heartbeat every 30s (server expires presence after 90s);
   * everyone polls server room status so a stale moderator pauses chat. */
  useEffect(() => {
    if (!room || !supabase) return
    let cancelled = false
    async function tick() {
      if (!supabase || !room) return
      try {
        if (isModerator) {
          await supabase.rpc('moderator_heartbeat', { p_room_id: room.roomId })
        }
        const { data, error: err } = await supabase.rpc('scout_room_status', {
          p_room_id: room.roomId,
        })
        if (cancelled || err) return
        const info = parseScoutRoom(data)
        if (info) {
          setRoom((r) => (r ? {
            ...r,
            moderatorPresent: info.moderatorPresent,
            memberCount: info.memberCount ?? r.memberCount,
            active: info.active,
          } : r))
          if (info.active === false) {
            setError('This room has been closed by the moderator or an admin.')
          }
        }
      } catch { /* next tick retries; stale status pauses sending */ }
    }
    void tick()
    const id = window.setInterval(() => void tick(), 30000)
    return () => { cancelled = true; window.clearInterval(id) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room?.roomId, isModerator])

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
  }, [messages])

  async function leave() {
    if (room && supabase) {
      await supabase.rpc(
        isModerator ? 'moderator_close_room' : 'leave_scout_room',
        { p_room_id: room.roomId },
      )
    }
    setRoom(null)
    onBack()
  }

  const scoutCount = participants.length > 0
    ? participants.filter((p) => !/moderator/i.test(p.role)).length
    : (room?.memberCount ?? 0)
  const groupForming = scoutCount < SCOUT_GROUP_MIN
  const groupFull = scoutCount >= SCOUT_GROUP_MAX
  const iAmHeld = SCOUT_REPORT_HOLD_ENABLED && held.has(myKey.current)
  // Adda chat opens at 5 stranger Scouts. Hold blocks everyone.
  const canSend = moderatorHere && room?.active !== false && !iAmHeld
    && (isModerator || !groupForming)

  function applyHold(target: Participant) {
    if (!SCOUT_REPORT_HOLD_ENABLED) return
    setHeld((h) => new Set(h).add(target.key))
    void chan.current?.send({ type: 'broadcast', event: 'hold',
      payload: { targetKey: target.key, pseudonym: target.pseudonym } })
  }
  function releaseHold(target: Participant) {
    setHeld((h) => { const n = new Set(h); n.delete(target.key); return n })
    void chan.current?.send({ type: 'broadcast', event: 'release-hold',
      payload: { targetKey: target.key } })
  }

  const [modNotice, setModNotice] = useState<string | null>(null)
  const [msgReactions, setMsgReactions] = useState<Record<string, Record<string, string>>>({})
  const [pickerFor, setPickerFor] = useState<string | null>(null)
  async function send() {
    const text = draft.trim()
    if (!text || !room || !canSend) return
    // AI moderation validates BEFORE broadcast (rules + Workers AI).
    const mod = await moderateMessage(text)
    if (mod.action !== 'allow') {
      setModNotice(mod.reason ?? 'This message was not sent.')
      if (mod.action === 'hold') setHeld((h) => new Set(h).add(myKey.current))
      return
    }
    setModNotice(mod.aiStatus.startsWith('unavailable')
      ? 'AI moderation unavailable right now — basic safety rules applied.' : null)
    const msg: RoomMsg = {
      id: crypto.randomUUID(), senderKey: myKey.current,
      pseudonym: member.pseudonym, text: text.slice(0, 2000), mine: true, at: Date.now(),
    }
    setMessages((m) => [...m, msg])
    setDraft('')
    void chan.current?.send({
      type: 'broadcast', event: 'msg',
      payload: { id: msg.id, senderKey: msg.senderKey, pseudonym: msg.pseudonym, text: msg.text },
    })
  }

  function reactTo(msgId: string, kind: ReactionKind | null) {
    setMsgReactions((r) => {
      const next = { ...(r[msgId] ?? {}) }
      if (kind) next[myKey.current] = kind; else delete next[myKey.current]
      return { ...r, [msgId]: next }
    })
    setPickerFor(null)
    void chan.current?.send({ type: 'broadcast', event: 'msg-reaction',
      payload: { msgId, senderKey: myKey.current, kind } })
  }

  function toggleBlock(p: Participant) {
    setBlocked((prev) => {
      const next = new Set(prev)
      if (next.has(p.key)) next.delete(p.key); else next.add(p.key)
      return next
    })
  }

  if (!room) {
    return (
      <section className="card" aria-labelledby="scout-lobby-title">
        <div className="chat-topbar">
          <button type="button" className="ghost small" onClick={onBack}>← Back</button>
          {onToggleTheme && (
            <button type="button" className="theme-pill" aria-pressed={theme === 'dark'}
              onClick={onToggleTheme}>{theme === 'dark' ? '☀ Light' : '☾ Dark'}</button>
          )}
        </div>
        <h2 id="scout-lobby-title">{isModerator ? 'Moderate a Scout room' : 'Scout icebreaker rooms'}</h2>
        {isModerator ? (
          <p className="muted">You are a flagged adult <strong>moderator</strong> ({member.pseudonym}).
            Opening a room starts your server heartbeat; Scouts can only join while it stays
            fresh. You moderate a group adda of {SCOUT_GROUP_MIN}–{SCOUT_GROUP_MAX}
            stranger Scouts. Keep this tab open, supervise the group, review any report
            hold, and close the room when you leave. No private messages exist in Scout rooms.</p>
        ) : (
        <p className="muted">You are in the <strong>Scout pool</strong> as{' '}
          <strong>{member.pseudonym}</strong> ({member.country}). Scout Circle is a
          <strong> group adda</strong>: a moderator supervises {SCOUT_GROUP_MIN}–{SCOUT_GROUP_MAX}
          stranger Scouts — no 1:1 chat, no friend requests, no private messages, and
          never matched with the Rover (18–25) pool. A bad comment or rules break can
          be reported; the reported member goes <strong>on hold</strong> and cannot chat
          until moderator/admin review.</p>
        )}
        {error && <p className="notice error" role="alert">{error}</p>}
        {noRoom && (
          <p className="notice" role="alert">
            No group adda is open right now. Groups only open when a moderator
            is present, so please check back later or ask when the next
            session is. We will not put you in an unmoderated room.
          </p>
        )}
        <Turnstile key={widgetKey} onToken={setToken} />
        <button type="button" className="primary big" disabled={!token || joining || !turnstileConfigured}
          onClick={() => void join()}>
          {joining ? (isModerator ? 'Opening…' : 'Joining…')
            : isModerator ? 'Open my group adda' : 'Join a group adda'}
        </button>
        <p className="muted small">Use your pseudonym only. Never share your real name, school,
          address, photos or contact details — in the room or anywhere else.</p>
      </section>
    )
  }

  useEffect(() => {
    const keys = new Set(participants.map((p) => p.key))
    const left = [...prevKeys.current].some((k) => !keys.has(k) && k !== myKey.current)
    if (left && participants.length > 0) { setReplacementPrompt(true); setReplacementVote(null) }
    if (keys.size) prevKeys.current = keys
  }, [participants])
  const visible = messages.filter((m) => !blocked.has(m.senderKey))

  return (
    <section className="chat-shell" aria-labelledby="scout-room-title">
      <div className="chat-head">
        <div>
          <h2 id="scout-room-title">{room.title ?? 'Icebreaker Room'}</h2>
          <p className="muted small">
            Scout Circle · group adda · {scoutCount}/{SCOUT_GROUP_MAX} stranger Scouts
            {groupFull ? ' · group full' : ''}
          </p>
        </div>
        <div className="row tight">
          {onToggleTheme && (
            <button type="button" className="theme-pill" aria-pressed={theme === 'dark'}
              onClick={onToggleTheme}>{theme === 'dark' ? '☀ Light' : '☾ Dark'}</button>
          )}
          <button type="button" className="danger" onClick={() => void leave()}>
            {isModerator ? 'Close room' : 'Leave'}</button>
        </div>
      </div>

      {error && <p className="notice error" role="alert">{error}</p>}
      {moderatorHere ? (
        <p className="notice success" role="status">🛡 {isModerator
          ? 'You are moderating this room. Your heartbeat is live — keep this tab open.'
          : 'A moderator is present in this room. Be kind, use pseudonyms only, and report anything that feels wrong.'}</p>
      ) : (
        <p className="notice error" role="alert">Room paused — moderator presence is not
          confirmed by the server right now, so sending is disabled. Do not share anything
          personal — leave and tell a guardian if anything feels wrong.</p>
      )}

{iAmHeld && (
        <p className="notice error" role="alert">⏸ You are <strong>on hold</strong> after a
          report. You cannot chat until a moderator or an admin reviews
          it. Please wait quietly — leaving and rejoining does not remove the hold.</p>
      )}
      {!isModerator && groupForming && !iAmHeld && (
        <p className="notice" role="status">Group forming — {scoutCount}/{SCOUT_GROUP_MIN}
          stranger Scouts here. Adda chat opens when {SCOUT_GROUP_MIN} Scouts have joined
          (group size {SCOUT_GROUP_MIN}–{SCOUT_GROUP_MAX}, moderator supervising).</p>
      )}
      {icebreaker && <p className="icebreaker-pill">Icebreaker: {icebreaker}</p>}
      <p className="notice" role="status">AI safety status: {AI_MODERATION_ENABLED ? 'rules + Workers AI llama-guard check messages before sending' : 'not integrated yet — human admin review only, no fake AI'}.</p>
      {replacementPrompt && (
        <div className="notice" role="alertdialog" aria-label="Member replacement">
          <h3>Someone has left your group.</h3><p>Would you like to meet someone new?</p>
          {replacementVote ? <p>Your vote: {replacementVote === 'yes' ? 'Yes, add someone' : 'No, keep our group'}.
            Consent policy is {REPLACEMENT_CONSENT_POLICY ?? 'not finalized (configurable)'}, so nobody is added automatically.</p> : (
          <div className="row">
            <button type="button" className="primary" onClick={() => { setReplacementVote('yes'); void chan.current?.send({type:'broadcast',event:'replacement-vote',payload:{vote:'yes'}}) }}>Yes, add someone</button>
            <button type="button" className="ghost" onClick={() => { setReplacementVote('no'); void chan.current?.send({type:'broadcast',event:'replacement-vote',payload:{vote:'no'}}) }}>No, keep our group</button>
          </div>)}
          <button type="button" className="ghost small" onClick={() => setReplacementPrompt(false)}>Dismiss</button>
        </div>)}

      <h3>Who is here</h3>
      {participants.length === 0 ? (
        <p className="muted small">Loading participants…</p>
      ) : (
        <ul className="participants">
          {participants.map((p) => {
            const isMe = p.key === myKey.current
            const isBlocked = blocked.has(p.key)
            return (
              <li key={p.key}>
                <span>
                  <strong>{p.pseudonym}</strong>
                  {p.country ? ` · ${p.country}` : ''}
                  {/moderator/i.test(p.role) ? ' · 🛡 Moderator' : ''}
                  {isMe ? ' · you' : ''}{isBlocked ? ' · blocked (hidden for you)' : ''}
                  {held.has(p.key) ? ' · ⏸ on hold (cannot chat, under review)' : ''}
                </span>
                {!isMe && (
                  <span className="row tight">
                    <button type="button" className="ghost small" onClick={() => toggleBlock(p)}>
                      {isBlocked ? 'Unblock' : 'Block'}
                    </button>
                    <button type="button" className="ghost small"
                      onClick={() => setReportTarget(p)}>Report</button>
                    {isModerator && held.has(p.key) && (
                      <button type="button" className="ghost small"
                        onClick={() => releaseHold(p)}>Release hold (reviewed)</button>
                    )}
                  </span>
                )}
              </li>
            )
          })}
        </ul>
      )}
      <p className="muted small">Blocking hides that person’s messages on your device only.
        Reporting a bad comment / rules break puts that member <strong>on hold</strong> —
        they cannot chat until a moderator or an admin reviews it.</p>

      <div className="messages" aria-live="polite" aria-label="Room messages">
        {visible.length === 0 && (
          <p className="muted">Say hello to the group and answer today’s icebreaker!
            Messages are not stored after the room closes.</p>
        )}
        {visible.map((m) => {
          const summary = reactionSummary(msgReactions[m.id], myKey.current)
          return (
          <div key={m.id} className={m.mine ? 'msg-row mine' : 'msg-row theirs'}>
            <div className={m.mine ? 'bubble mine' : 'bubble theirs tappable'}
              {...(!m.mine && canSend ? {
                role: 'button', tabIndex: 0, title: 'Tap to react',
                'aria-label': `${m.pseudonym}: ${m.text}. Tap to react.`,
                onClick: () => setPickerFor((cur) => (cur === m.id ? null : m.id)),
                onKeyDown: (e: React.KeyboardEvent) => {
                  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPickerFor((cur) => (cur === m.id ? null : m.id)) }
                },
              } : {})}>
              <span className="bubble-who">{m.pseudonym}</span>
              <span>{m.text}</span>
            </div>
            <MessageReactions counts={summary.counts} mine={summary.mine}
              pickerOpen={pickerFor === m.id}
              onPick={(kind) => { if (!m.mine) reactTo(m.id, kind) }} />
            <time className="msg-time" dateTime={new Date(m.at).toISOString()}>
              {new Date(m.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
            </time>
          </div>
          )
        })}
        <div ref={bottomRef} />
      </div>

      {modNotice && <p className="notice" role="alert">{modNotice}</p>}
      <form className="composer" onSubmit={(e) => { e.preventDefault(); void send() }}>
        <label className="sr-only" htmlFor="scout-msg">Message to the room</label>
        <input id="scout-msg" value={draft} maxLength={2000} autoComplete="off"
          placeholder={iAmHeld ? 'On hold — waiting for moderator/admin review'
            : !moderatorHere ? 'Paused — waiting for moderator'
            : groupForming && !isModerator ? `Waiting for ${SCOUT_GROUP_MIN} Scouts to start adda…`
            : 'Type a message...'}
          disabled={!canSend}
          onChange={(e) => setDraft(e.target.value)} />
        <button type="submit" className="primary"
          disabled={!draft.trim() || !canSend}>Send</button>
      </form>

      {reportTarget && (
        <ReportDialog pool="scout" roomId={room.roomId} reportedPseudonym={reportTarget.pseudonym}
          holdOnReport={SCOUT_REPORT_HOLD_ENABLED}
          onSubmitted={() => applyHold(reportTarget)}
          onClose={() => setReportTarget(null)} />
      )}
    </section>
  )
}
