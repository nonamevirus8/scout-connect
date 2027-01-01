import { useCallback, useEffect, useRef, useState } from 'react'
import Turnstile, { turnstileConfigured } from './Turnstile'
import { getDeviceToken } from '../lib/deviceToken'
import { errorMessage } from '../lib/supabase'
import { MatchingWait } from './ui'
import { MessageReactions, reactionSummary, type ReactionKind } from './Reactions'

/* Scout Circle — owner decision 2026-12-31: exactly five members per
 * group, AI controller. Staging Circle Worker owns
 * the atomic queue/group (Durable Object); AI moderation checks every
 * message server-side before it is stored (warn/block/hold), a report
 * puts the member on hold, replacement needs configurable consent
 * (majority by default). No 1:1 chat, no DMs, pseudonyms only. */

export const CIRCLE_API_URL = (import.meta.env.VITE_CIRCLE_API_URL as string | undefined)?.replace(/\/+$/, '')

interface CircleMember { id: string; pseudonym: string; country: string; on_hold: boolean }
interface CircleMsg { id: string; memberId: string; pseudonym: string; text: string; at: number; reactions?: Record<string, string> }
interface CircleView {
  status: 'waiting' | 'group'; queue_count: number; queue_position: number | null; online_count?: number | null
  me: { id: string; pseudonym: string; on_hold: boolean }
  group: null | {
    id: string; members: CircleMember[]; messages: CircleMsg[]
    departed: { id: string } | null; my_vote: 'yes' | 'no' | null
    votes: { yes: number; no: number }; replacement_pending: boolean; consent_policy: string
  }
}

async function circleApi(path: string, body?: Record<string, unknown>): Promise<CircleView & { error?: string; action?: string }> {
  const r = await fetch(`${CIRCLE_API_URL}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', 'x-device-token': getDeviceToken() },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  })
  const data = await r.json().catch(() => ({}))
  if (!r.ok) throw Object.assign(new Error(data.error ?? 'Scout Circle is unavailable right now.'), { action: data.action })
  return data
}

export default function CircleRoom({ pseudonym, country, meetPref = 'worldwide', interests = [], theme, onToggleTheme, onBack }: {
  pseudonym: string; country: string; meetPref?: string; interests?: string[]
  theme?: 'light' | 'dark'; onToggleTheme?: () => void; onBack: () => void
}) {
  const [view, setView] = useState<CircleView | null>(null)
  const [token, setToken] = useState<string | null>(null)
  const [widgetKey, setWidgetKey] = useState(0)
  const [joined, setJoined] = useState(false)
  const [checkedToday, setCheckedToday] = useState(() => {
    try { return localStorage.getItem('scout-connect.circle-check') === new Date().toDateString() } catch { return false }
  })
  const [joining, setJoining] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [blocked, setBlocked] = useState<Set<string>>(new Set())
  const [menuOpen, setMenuOpen] = useState(false)
  const [over, setOver] = useState(false)
  const [savedNote, setSavedNote] = useState<string | null>(null)
  const [pickerFor, setPickerFor] = useState<string | null>(null)
  const bottomRef = useRef<HTMLDivElement>(null)

  const refresh = useCallback(async () => {
    try { setView(await circleApi('/circle/status')) } catch { /* next poll retries */ }
  }, [])
  useEffect(() => {
    if (!joined) return
    void refresh()
    // Fast group pairing: poll 1s while waiting for the group to
    // fill, 2.5s once chatting (message refresh).
    const id = window.setInterval(() => void refresh(),
      view?.status === 'group' ? 2500 : 1000)
    return () => window.clearInterval(id)
  }, [joined, refresh, view?.status])
  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }) },
    [view?.group?.messages.length])

  const joiningRef = useRef(false)
  const attemptsRef = useRef(0)
  const [autoBlocked, setAutoBlocked] = useState(false)
  const [retrying, setRetrying] = useState(false)
  // Owner flow: Join a group -> verification -> matching. No extra page:
  // join automatically once the quick check passes (or was done today).
  // A fresh token always triggers the join; never show an error while
  // verification is still running.
  useEffect(() => {
    if (!joined && !autoBlocked && (token || checkedToday)) void join(token)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, checkedToday, joined, autoBlocked])

  async function join(tok: string | null) {
    if (joiningRef.current) return
    if (!CIRCLE_API_URL) { setError('Scout Circle is unavailable right now. Please try again soon.'); setAutoBlocked(true); return }
    if (!tok && !checkedToday) return // still verifying — wait for the token
    joiningRef.current = true
    setJoining(true)
    try {
      const v = await circleApi('/circle/join', {
        pseudonym, country, meet_preference: meetPref, interests, guardian_confirmed: true, guidelines_accepted: true,
        turnstile_token: tok,
      })
      try { localStorage.setItem('scout-connect.circle-check', new Date().toDateString()) } catch { /* ignore */ }
      setCheckedToday(true)
      setError(null); setRetrying(false)
      setView(v); setJoined(true)
    } catch (e) {
      attemptsRef.current += 1
      // The once-a-day skip was rejected or the token did not verify:
      // forget "checked today", get a fresh widget, and auto-retry when
      // its token arrives. Only after repeated failures ask the user.
      setCheckedToday(false)
      try { localStorage.removeItem('scout-connect.circle-check') } catch { /* ignore */ }
      if (attemptsRef.current < 2) {
        setError(null); setRetrying(true)
      } else {
        setRetrying(false)
        setError(errorMessage(e, 'Could not join. Please try again.'))
        setAutoBlocked(true)
      }
      setToken(null); setWidgetKey((k) => k + 1)
    } finally { joiningRef.current = false; setJoining(false) }
  }

  function tryAgain() {
    attemptsRef.current = 0
    setError(null); setAutoBlocked(false); setRetrying(true)
    setToken(null); setWidgetKey((k) => k + 1)
  }

  async function send() {
    const text = draft.trim()
    if (!text) return
    setNotice(null)
    try {
      setView(await circleApi('/circle/message', { text }))
      setDraft('')
    } catch (e) {
      setNotice(errorMessage(e, 'Message was not sent.'))
      void refresh()
    }
  }
  async function reactTo(messageId: string, kind: ReactionKind | null) {
    setPickerFor(null)
    // Optimistic: show my reaction instantly; server view confirms.
    setView((v) => {
      if (!v?.group) return v
      const messages = v.group.messages.map((m) => {
        if (m.id !== messageId) return m
        const reactions = { ...(m.reactions ?? {}) }
        if (kind) reactions[v.me.id] = kind; else delete reactions[v.me.id]
        return { ...m, reactions }
      })
      return { ...v, group: { ...v.group, messages } }
    })
    try { setView(await circleApi('/circle/react', { message_id: messageId, kind })) }
    catch (e) { setNotice(errorMessage(e, 'Reaction was not sent.')); void refresh() }
  }
  async function leave() {
    try { await circleApi('/circle/leave', {}) } catch { /* leaving locally regardless */ }
    if (view?.group) { setOver(true); setJoined(false) } else onBack()
  }
  function saveChatLocal() {
    if (!view?.group) return
    const text = `Scout Circle ${view.group.id.slice(0, 8)} — ${new Date().toLocaleString()}\n\n` +
      view.group.messages.map((m) => `${m.pseudonym}: ${m.text}`).join('\n')
    try { localStorage.setItem(`scout-connect.saved-circle.${view.group.id}`, text) } catch { /* ignore */ }
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }))
    a.download = `scout-circle-${view.group.id.slice(0, 8)}.txt`
    a.click(); URL.revokeObjectURL(a.href)
    setSavedNote('Chat saved on this phone.'); setMenuOpen(false)
  }
  async function vote(v: 'yes' | 'no') {
    try { setView(await circleApi('/circle/vote', { vote: v })) } catch (e) { setNotice(errorMessage(e, 'Vote failed.')) }
  }
  async function report(m: CircleMember) {
    try {
      await circleApi('/circle/report', { member_id: m.id, category: 'other' })
      setNotice(`${m.pseudonym} is now on hold and cannot chat until admin review. Thank you for reporting.`)
      void refresh()
    } catch (e) { setNotice(errorMessage(e, 'Report failed.')) }
  }

  const topbar = (
    <div className="chat-topbar">
      <button type="button" className="ghost small" onClick={() => void leave()}>← Leave</button>
      {onToggleTheme && (
        <button type="button" className="theme-pill" aria-pressed={theme === 'dark'}
          onClick={onToggleTheme}>{theme === 'dark' ? '☀ Light' : '☾ Dark'}</button>
      )}
    </div>
  )

  if (over) {
    return (
      <section className="card" aria-labelledby="circle-over-title">
        <p className="stranger-left" role="status">You left the group.</p>
        <div className="chat-over-card">
          <h3 id="circle-over-title">Chat over. Talk to someone new?</h3>
          <div className="row">
            <button type="button" className="ghost" onClick={onBack}>Home</button>
            <button type="button" className="primary" onClick={() => { setOver(false); setView(null) }}>New group</button>
          </div>
          <p><button type="button" className="ghost small" onClick={saveChatLocal}>⬇ Save chat on this phone</button></p>
          {savedNote && <p className="notice success" role="status">{savedNote}</p>}
        </div>
      </section>
    )
  }
  if (!joined) {
    return (
      <section aria-label="Finding your group">
        {topbar}
        <MatchingWait title="Finding your group..." online={view?.online_count ?? null}
          onlineLabel="in Circle now" onCancel={() => void leave()}>
          <div className="matching-verify">
            {error && <p className="notice error" role="alert">{error}</p>}
            {checkedToday
              ? <p className="notice success" role="status">✓ Quick check done for today — finding your group…</p>
              : <><p className="muted small">Quick verification — keeps bots out, once a day. Matching starts automatically.</p>
                  <Turnstile key={widgetKey} onToken={setToken} /></>}
            {joining && <p className="muted" role="status">Finding your group…</p>}
            {retrying && !joining && !error && (
              <p className="muted" role="status">Verification is running again — you will join automatically when it passes.</p>
            )}
            {autoBlocked && (
              <button type="button" className="primary big" disabled={joining || !turnstileConfigured}
                onClick={tryAgain}>Try again</button>
            )}
          </div>
        </MatchingWait>
      </section>
    )
  }

  if (!view || view.status === 'waiting') {
    return (
      <section className="card" aria-labelledby="circle-queue-title">
        {topbar}
        <MatchingWait title="Finding your group..." onCancel={() => void leave()}
          online={view?.online_count ?? null} onlineLabel="in Circle now">
          <p>Looking for 5 Scouts to join together. Please wait patiently.</p>
          <p className="muted">{view
            ? `${view.queue_count} Scout${view.queue_count === 1 ? '' : 's'} waiting — you are #${view.queue_position ?? '–'} in line. A group is created automatically when 5 members are available.`
            : 'Connecting…'}</p>
        </MatchingWait>
      </section>
    )
  }

  const g = view.group!
  const visible = g.messages.filter((m) => !blocked.has(m.memberId))
  return (
    <section className="chat-shell" aria-labelledby="circle-room-title">
      <div className="chat-head">
        <div>
          <h2 id="circle-room-title">Scout Circle</h2>
          <p className="muted small">Group adda · {g.members.length}/5 members · safety checks on · no DMs</p>
        </div>
        <div className="chat-menu-wrap">
          <button type="button" className="chat-menu-btn" aria-label="Group menu" aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}>⋮</button>
          {menuOpen && (
            <div className="chat-menu" role="menu">
              <button type="button" onClick={() => void leave()}>⌂ Back to home</button>
              <button type="button" onClick={saveChatLocal}>⬇ Save chat on this phone</button>
              <button type="button" onClick={() => { setMenuOpen(false); setNotice('Use Report or Block next to a member below.') }}>⚠ Report / Block member</button>
              <button type="button" className="danger-item" onClick={() => { if (window.confirm('Leave this group?')) void leave() }}>Leave group</button>
            </div>
          )}
        </div>
      </div>
      <p className="chat-meta">Group ID {g.id.slice(0, 8)} · {new Date().toLocaleDateString()}</p>
      <p className="chat-hello">You are now in a group of five Scouts. Say hi!</p>
      {savedNote && <p className="notice success" role="status">{savedNote}</p>}
      {g.departed && <p className="stranger-left" role="status">A member left the group.</p>}
      {view.me.on_hold && (
        <p className="notice error" role="alert">⏸ You are <strong>on hold</strong>. You cannot
          chat until an admin reviews it. Leaving and rejoining does not remove the hold.</p>
      )}
      {g.departed && !g.replacement_pending && (
        <div className="notice" role="alertdialog" aria-label="Member replacement">
          <h3>Someone has left your group.</h3><p>Would you like to meet someone new?</p>
          {g.my_vote
            ? <p>Your vote: {g.my_vote === 'yes' ? 'Yes, add someone' : 'No, keep our group'} ({g.votes.yes} yes · {g.votes.no} no, {g.consent_policy} consent).</p>
            : <div className="row">
                <button type="button" className="primary" onClick={() => void vote('yes')}>Yes, add someone</button>
                <button type="button" className="ghost" onClick={() => void vote('no')}>No, keep our group</button>
              </div>}
        </div>
      )}
      {g.replacement_pending && <p className="notice" role="status">Your group voted to add someone new — the next Scout in the queue will join you.</p>}
      <h3>Who is here</h3>
      <ul className="participants">
        {g.members.map((m) => (
          <li key={m.id}>
            <span><strong>{m.pseudonym}</strong>{m.country ? ` · ${m.country}` : ''}
              {m.id === view.me.id ? ' · you' : ''}{m.on_hold ? ' · ⏸ on hold' : ''}
              {blocked.has(m.id) ? ' · blocked (hidden for you)' : ''}</span>
            {m.id !== view.me.id && (
              <span className="row tight">
                <button type="button" className="ghost small" onClick={() =>
                  setBlocked((prev) => { const n = new Set(prev); if (n.has(m.id)) n.delete(m.id); else n.add(m.id); return n })}>
                  {blocked.has(m.id) ? 'Unblock' : 'Block'}</button>
                <button type="button" className="ghost small" onClick={() => { if (window.confirm(`Report ${m.pseudonym}? They will be put on hold for review.`)) void report(m) }}>Report</button>
              </span>
            )}
          </li>
        ))}
      </ul>
      <div className="messages" aria-live="polite" aria-label="Group messages">
        {visible.length === 0 && <p className="muted">Say hello to your group! Keep personal details out of chat.</p>}
        {visible.map((m) => {
          const mineMsg = m.memberId === view.me.id
          const summary = reactionSummary(m.reactions, view.me.id)
          return (
          <div key={m.id} className={mineMsg ? 'msg-row mine' : 'msg-row theirs'}>
            <div className={mineMsg ? 'bubble mine' : 'bubble theirs tappable'}
              {...(!mineMsg && !view.me.on_hold ? {
                role: 'button', tabIndex: 0, title: 'Tap to react',
                'aria-label': `${m.pseudonym}: ${m.text}. Tap to react.`,
                onClick: () => setPickerFor((cur) => (cur === m.id ? null : m.id)),
                onKeyDown: (e: React.KeyboardEvent) => {
                  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setPickerFor((cur) => (cur === m.id ? null : m.id)) }
                },
              } : {})}>
              <span className="bubble-who">{m.pseudonym}</span><span>{m.text}</span>
            </div>
            <MessageReactions counts={summary.counts} mine={summary.mine}
              pickerOpen={pickerFor === m.id}
              onPick={(kind) => { if (!mineMsg) void reactTo(m.id, kind) }} />
            <time className="msg-time" dateTime={new Date(m.at).toISOString()}>
              {new Date(m.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time>
          </div>
          )
        })}
        <div ref={bottomRef} />
      </div>
      {notice && <p className="notice" role="alert">{notice}</p>}
      <form className="composer" onSubmit={(e) => { e.preventDefault(); void send() }}>
        <label className="sr-only" htmlFor="circle-msg">Message to your group</label>
        <input id="circle-msg" value={draft} maxLength={2000} autoComplete="off"
          placeholder={view.me.on_hold ? 'On hold — waiting for admin review' : 'Type a message...'}
          disabled={view.me.on_hold} onChange={(e) => setDraft(e.target.value)} />
        <button type="submit" className="primary" disabled={!draft.trim() || view.me.on_hold}>Send</button>
      </form>
    </section>
  )
}
