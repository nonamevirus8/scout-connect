import { useEffect, useRef, useState } from 'react'
import Turnstile, { turnstileConfigured, verifyTurnstileToken } from './Turnstile'
import { ReportDialog } from './RoverChat'
import {
  errorMessage, isBannedError, parseIcebreaker, parseScoutRoom, supabase,
  type Member, type ScoutRoomInfo,
} from '../lib/supabase'

/* Scout pool: leader-mediated, moderated GROUP icebreaker rooms only.
 * There is deliberately no 1:1 chat, no friend request and no DM UI here. */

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
  const [blocked, setBlocked] = useState<Set<string>>(new Set())
  const [reportTarget, setReportTarget] = useState<string | null>(null)
  const chan = useRef<ReturnType<NonNullable<typeof supabase>['channel']> | null>(null)
  const myKey = useRef(`${member.id}-${crypto.randomUUID().slice(0, 8)}`)
  const bottomRef = useRef<HTMLDivElement>(null)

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
            p_title: 'Icebreaker Room', p_unit_code: member.unit_code ?? null,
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
    setMessages([]); setParticipants([]); setBlocked(new Set())
    const ch = supabase.channel(`room:${room.roomId}`, {
      config: { broadcast: { self: false }, presence: { key: myKey.current } },
    })
    chan.current = ch
    ch.on('broadcast', { event: 'msg' }, ({ payload }) => {
      const p = payload as { id?: string; senderKey?: string; pseudonym?: string; text?: string }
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

  function send() {
    const text = draft.trim()
    if (!text || !room || !moderatorHere || room.active === false) return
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
              onClick={onToggleTheme}>{theme === 'dark' ? 'Light mode' : 'Dark mode'}</button>
          )}
        </div>
        <h2 id="scout-lobby-title">{isModerator ? 'Moderate a Scout room' : 'Scout icebreaker rooms'}</h2>
        {isModerator ? (
          <p className="muted">You are a flagged adult <strong>moderator</strong> ({member.pseudonym}).
            Opening a room starts your server heartbeat; Scouts can only join while it stays
            fresh. Keep this tab open, supervise the group, and close the room when you leave.
            No private messages exist in Scout rooms.</p>
        ) : (
        <p className="muted">You are in the <strong>Scout pool</strong> as{' '}
          <strong>{member.pseudonym}</strong> ({member.country}). Scouts meet only in
          leader-mediated, moderated <strong>group</strong> rooms — there is no 1:1 chat,
          no friend requests and no private messages in this pool, and you are never
          matched with the Rover (18–25) pool.</p>
        )}
        {error && <p className="notice error" role="alert">{error}</p>}
        {noRoom && (
          <p className="notice" role="alert">
            No moderated room is open right now. Rooms only open when a leader/moderator
            is present, so please check back later or ask your leader when the next
            session is. We will not put you in an unmoderated room.
          </p>
        )}
        <Turnstile key={widgetKey} onToken={setToken} />
        <button type="button" className="primary big" disabled={!token || joining || !turnstileConfigured}
          onClick={() => void join()}>
          {joining ? (isModerator ? 'Opening…' : 'Joining…')
            : isModerator ? 'Open my moderated room' : 'Join an Icebreaker Room'}
        </button>
        <p className="muted small">Use your pseudonym only. Never share your real name, school,
          address, photos or contact details — in the room or anywhere else.</p>
      </section>
    )
  }

  const visible = messages.filter((m) => !blocked.has(m.senderKey))
  const memberCount = participants.length > 0 ? participants.length : room.memberCount

  return (
    <section className="chat-shell" aria-labelledby="scout-room-title">
      <div className="chat-head">
        <div>
          <h2 id="scout-room-title">{room.title ?? 'Icebreaker Room'}</h2>
          <p className="muted small">
            Scout pool · group room{memberCount !== null && memberCount !== undefined
              ? ` · ${memberCount} member${memberCount === 1 ? '' : 's'} here` : ''}
          </p>
        </div>
        <div className="row tight">
          {onToggleTheme && (
            <button type="button" className="theme-pill" aria-pressed={theme === 'dark'}
              onClick={onToggleTheme}>{theme === 'dark' ? 'Light mode' : 'Dark mode'}</button>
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
          personal — leave and tell your leader or guardian if anything feels wrong.</p>
      )}

      {icebreaker && <p className="icebreaker-pill">Icebreaker: {icebreaker}</p>}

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
                  {/moderator|leader/i.test(p.role) ? ' · 🛡 Moderator' : ''}
                  {isMe ? ' · you' : ''}{isBlocked ? ' · blocked (hidden for you)' : ''}
                </span>
                {!isMe && (
                  <span className="row tight">
                    <button type="button" className="ghost small" onClick={() => toggleBlock(p)}>
                      {isBlocked ? 'Unblock' : 'Block'}
                    </button>
                    <button type="button" className="ghost small"
                      onClick={() => setReportTarget(p.pseudonym)}>Report</button>
                  </span>
                )}
              </li>
            )
          })}
        </ul>
      )}
      <p className="muted small">Blocking hides that person’s messages on your device only.
        Reporting sends the concern to an admin for review — you can do both.</p>

      <div className="messages" aria-live="polite" aria-label="Room messages">
        {visible.length === 0 && (
          <p className="muted">Say hello to the group and answer today’s icebreaker!
            Messages are not stored after the room closes.</p>
        )}
        {visible.map((m) => (
          <div key={m.id} className={m.mine ? 'msg-row mine' : 'msg-row theirs'}>
            <div className={m.mine ? 'bubble mine' : 'bubble theirs'}>
              <span className="bubble-who">{m.pseudonym}</span>
              <span>{m.text}</span>
            </div>
            <time className="msg-time" dateTime={new Date(m.at).toISOString()}>
              {new Date(m.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
            </time>
          </div>
        ))}
        <div ref={bottomRef} />
      </div>

      <form className="composer" onSubmit={(e) => { e.preventDefault(); send() }}>
        <label className="sr-only" htmlFor="scout-msg">Message to the room</label>
        <input id="scout-msg" value={draft} maxLength={2000} autoComplete="off"
          placeholder={moderatorHere ? 'Type a message...' : 'Paused — waiting for moderator'}
          disabled={!moderatorHere || room.active === false}
          onChange={(e) => setDraft(e.target.value)} />
        <button type="submit" className="primary"
          disabled={!draft.trim() || !moderatorHere || room.active === false}>Send</button>
      </form>

      {reportTarget && (
        <ReportDialog pool={isModerator ? 'rover' : 'scout'} roomId={room.roomId} reportedPseudonym={reportTarget}
          onClose={() => setReportTarget(null)} />
      )}
    </section>
  )
}
