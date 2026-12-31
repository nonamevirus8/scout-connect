import { useState } from 'react'
import { API_URL, errorMessage, type Pool } from '../lib/supabase'
import { AI_MODERATION_ENABLED, SCOUT_CIRCLE_ENABLED } from '../lib/flags'

/* /admin — separate route, never linked from the public UI.
 * The admin key is typed by the admin and kept in memory only;
 * it is never bundled into the frontend build. */

interface Report {
  report_id: string
  pool?: string | null
  match_id?: string | null
  room_id?: string | null
  category: string
  note: string | null
  created_at: string
  reported_id: string
  reported_pseudonym: string
  reported_country?: string | null
  reported_strikes?: number | null
  reported_banned_at?: string | null
  reported_on_hold?: boolean | null
  reported_hold_at?: string | null
}
interface Daily { day: string; pool?: string | null; category?: string | null; total: number }
interface Moderator {
  member_id: string
  pseudonym: string
  country?: string | null
  unit_code?: string | null
  banned_at?: string | null
  active_room_id?: string | null
  active_room_title?: string | null
  moderator_present?: boolean | null
}
interface RoomAlert {
  room_id: string
  title?: string | null
  pool?: string | null
  member_count?: number | null
  created_at?: string | null
}

export default function Admin() {
  const [key, setKey] = useState('')
  const [poolFilter, setPoolFilter] = useState<'all' | Pool>('all')
  const [reports, setReports] = useState<Report[]>([])
  const [daily, setDaily] = useState<Daily[]>([])
  const [rooms, setRooms] = useState<RoomAlert[]>([])
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [moderators, setModerators] = useState<Moderator[]>([])
  const [modMemberId, setModMemberId] = useState('')
  const [roomTitle, setRoomTitle] = useState('Icebreaker Room')
  const [aiStatus, setAiStatus] = useState<{ai_binding:boolean;model:string|null;events:unknown[]|null;events_table_migrated:boolean}|null>(null)
  const [jamboreeOn, setJamboreeOn] = useState(false)
  const [eventTag, setEventTag] = useState('')

  async function call(path: string, body?: unknown): Promise<Record<string, unknown>> {
    if (!API_URL) throw new Error('VITE_API_URL (Worker) is not configured yet.')
    const r = await fetch(`${API_URL}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', 'x-admin-key': key },
      body: body ? JSON.stringify(body) : undefined,
    })
    const data = (await r.json().catch(() => ({}))) as { error?: string }
    if (!r.ok) throw new Error(data.error ?? `Admin request failed (HTTP ${r.status}).`)
    return data as Record<string, unknown>
  }

  async function load(filter: 'all' | Pool = poolFilter) {
    setError(null); setNote(null); setBusy(true)
    try {
      const qs = filter === 'all' ? '' : `?pool=${filter}`
      const d = await call(`/api/admin/reports${qs}`)
      setReports((d.reports as Report[]) ?? [])
      let dailyRows = (d.daily as Daily[]) ?? []
      let roomRows = ((d.rooms_without_moderator ?? d.rooms) as RoomAlert[]) ?? []
      // Daily counts / unmoderated-room alerts may live on their own endpoints;
      // tolerate either shape without failing the whole dashboard.
      if (dailyRows.length === 0) {
        try {
          const dd = await call('/api/admin/daily')
          dailyRows = ((dd.daily ?? dd.counts) as Daily[]) ?? []
        } catch { /* counts simply stay empty */ }
      }
      if (roomRows.length === 0) {
        try {
          const rr = await call('/api/admin/rooms')
          roomRows = ((rr.rooms_without_moderator ?? rr.rooms) as RoomAlert[]) ?? []
        } catch { /* alert list simply stays empty */ }
      }
      setDaily(dailyRows)
      setRooms(roomRows)
      try {
        const mm = await call('/api/admin/moderators')
        setModerators((mm.moderators as Moderator[]) ?? [])
      } catch { /* moderator list simply stays empty until migration runs */ }
      try {
        try { const a = await call('/api/admin/ai-moderation'); setAiStatus(a as typeof aiStatus) } catch { setAiStatus(null) }
        const c = await call('/api/admin/config')
        setJamboreeOn(Boolean(c.jamboree_mode))
        setEventTag(typeof c.event_tag === 'string' ? c.event_tag : '')
      } catch { /* Jamboree config simply stays as-is */ }
      setLoaded(true)
    } catch (e) {
      setError(errorMessage(e, 'Could not load reports. Check the admin key and Worker.'))
    } finally {
      setBusy(false)
    }
  }

  async function act(path: string, reportId: string, label: string) {
    setError(null); setNote(null); setBusy(true)
    try {
      await call(path, { report_id: reportId })
      setNote(label)
      await load()
    } catch (e) {
      setError(errorMessage(e, 'Action failed.'))
    } finally {
      setBusy(false)
    }
  }

  async function moderatorAct(path: string, body: unknown, label: string) {
    setError(null); setNote(null); setBusy(true)
    try {
      await call(path, body)
      setNote(label)
      await load()
    } catch (e) {
      setError(errorMessage(e, 'Moderator action failed.'))
    } finally { setBusy(false) }
  }

  async function saveConfig() {
    setError(null); setNote(null); setBusy(true)
    try {
      const c = await call('/api/admin/config', {
        jamboree_mode: jamboreeOn, event_tag: eventTag.trim() || null,
      })
      setJamboreeOn(Boolean(c.jamboree_mode))
      setNote(c.jamboree_mode ? 'Jamboree Mode is ON — banner + event filter are live.' : 'Jamboree Mode is off.')
    } catch (e) {
      setError(errorMessage(e, 'Could not save Jamboree config.'))
    } finally { setBusy(false) }
  }

  const shown = poolFilter === 'all' ? reports : reports.filter((r) => !r.pool || r.pool === poolFilter)

  return (
    <main className="page">
      <section className="card admin" aria-labelledby="admin-title">
        <h1 id="admin-title">Scout Connect Admin</h1>
        <p className="tagline">Report review — admin only. The admin key is never stored in this page.</p>
        {!API_URL && (
          <p className="notice error" role="alert">
            Backend Worker is not configured yet (VITE_API_URL), so admin actions are unavailable.
          </p>
        )}
        {error && <p className="notice error" role="alert">{error}</p>}
        {note && <p className="notice success" role="status">{note}</p>}
        <form onSubmit={(e) => { e.preventDefault(); void load() }}>
          <label className="field">
            <span>Admin key</span>
            <input type="password" value={key} autoComplete="off"
              onChange={(e) => setKey(e.target.value)} />
          </label>
          <button type="submit" className="primary" disabled={!key || busy || !API_URL}>
            {busy ? 'Loading…' : 'Load reports'}
          </button>
        </form>


        <nav className="admin-tabs" aria-label="Admin sections">
          {['Dashboard','Reports','Users','Restrictions','AI Moderation','Group Management','Matching Management','Invites','Security','Audit Logs','Feature Flags','Settings'].map((t) => (
            <a key={t} className="pill" href={`#admin-${t.toLowerCase().replace(/ /g,'-')}`}>{t}</a>
          ))}
        </nav>
        <h2 id="admin-dashboard">Dashboard</h2>
        <div className="stat-grid" aria-label="Dashboard metrics">
          <div className="stat-card">Total Members<strong>{loaded ? '—' : '—'}</strong><span className="muted">backend metric not connected</span></div>
          <div className="stat-card">Active Now<strong>—</strong><span className="muted">never faked</span></div>
          <div className="stat-card">Strangers<strong>—</strong><span className="muted">active sessions not connected</span></div>
          <div className="stat-card">Groups<strong>{rooms.length}</strong><span className="muted">rooms needing attention</span></div>
          <div className="stat-card">Pending Reports<strong>{loaded ? shown.length : '—'}</strong></div>
        </div>
        <h2 id="admin-users">Users</h2><p className="muted">No public profiles. Internal user search is not connected yet; reported members appear in Reports.</p>
        <h2 id="admin-ai-moderation">AI Moderation</h2>
        <p className="muted">Rules filter + Cloudflare Workers AI
          (@cf/meta/llama-guard-3-8b, free tier 10,000 neurons/day; quota
          exhaustion falls back to rules, never billed on Workers Free).
          Integrated in code: <strong>{AI_MODERATION_ENABLED ? 'yes' : 'no'}</strong>.
          Live binding + recent events load from the Worker after sign-in;
          if the events table is not migrated yet this says so honestly.</p>
        {aiStatus && <p className="muted">Worker AI binding: <strong>{aiStatus.ai_binding ? `active (${aiStatus.model})` : 'not deployed yet'}</strong>
          {' · '}events table: <strong>{aiStatus.events_table_migrated ? `${aiStatus.events?.length ?? 0} recent events` : 'not migrated yet'}</strong></p>}
        <h2 id="admin-group-management">Group Management</h2><p className="muted">Scout Circle target: exactly 5 members/group. Live group allocation is not connected until the additive Circle queue migration runs on staging.</p>
        <h2 id="admin-matching-management">Matching Management</h2><p className="muted">Queue/session health metrics are not connected yet; existing matching RPCs are preserved.</p>
        <h2 id="admin-invites">Invites</h2><p className="muted">Invite creation UI is not connected yet. Raw invite hashes are never shown.</p>
        <p className="muted">Unresolved reports, moderators and unmoderated-room alerts load below after sign-in.
          Scout Circle: <strong>{SCOUT_CIRCLE_ENABLED ? 'on' : 'off (default)'}</strong>.</p>
        <h2 id="admin-restrictions">Restrictions</h2>
        <p className="muted">Strikes are applied from Reports (3 strikes = banned, enforced server-side).
          Scout Circle: a report puts the reported member <strong>on hold</strong> (cannot
          chat) until review — resolve or strike below to end the hold, or release the
          hold without resolving. A dedicated restrictions list is not connected yet.</p>
        <h2 id="admin-feature-flags">Feature flags</h2>
        <p className="muted">Scout Circle target is exactly 5/group, no roster/moderator role, AI controller — gated until real AI moderation + safeguarding pass (report = temporary hold) and cannot be
          enabled from this page in Phase 1. Jamboree event mode is managed below after sign-in.</p>
        <h2 id="admin-security">Security</h2>
        <p className="muted">Not connected yet — no security-event feed exists in the Worker. Phase 2+.</p>
        <h2 id="admin-audit-logs">Audit logs</h2>
        <p className="muted">Not connected yet — admin actions are not audit-logged in the current backend. Known gap.</p>
        <h2 id="admin-settings">Settings</h2>
        <p className="muted">Support email is still a placeholder; a real address is required before public pilot.</p>
        <h2 id="admin-reports">Reports</h2>
        {loaded && (
          <>
            <h2>Jamboree Mode (event mode)</h2>
            <label className="check">
              <input type="checkbox" checked={jamboreeOn}
                onChange={(e) => setJamboreeOn(e.target.checked)} />
              <span>Show the Jamboree banner and Rover event filter</span>
            </label>
            <label className="field">
              <span>Event tag</span>
              <input value={eventTag} maxLength={64} placeholder="e.g. JAMBOREE-2026"
                onChange={(e) => setEventTag(e.target.value)} />
            </label>
            <button type="button" className="primary" disabled={busy} onClick={() => void saveConfig()}>
              Save event mode
            </button>

            <h2>Moderators ({moderators.length})</h2>
            <p className="muted">Flag only verified adult Rovers you trust to supervise
              Scout rooms. Unflagging closes their active room immediately. A room
              accepts Scouts only while the moderator heartbeat is live in the app.</p>
            {moderators.length === 0 ? (
              <p className="muted">No flagged moderators yet.</p>
            ) : (
              <ul className="daily">
                {moderators.map((m) => (
                  <li key={m.member_id}>
                    <strong>{m.pseudonym}</strong>
                    {m.country ? ` · ${m.country}` : ''}
                    {m.unit_code ? ` · ${m.unit_code}` : ''}
                    {m.banned_at ? ' · BANNED' : ''}
                    {m.active_room_id
                      ? ` · room: ${m.active_room_title ?? m.active_room_id}` +
                        (m.moderator_present ? ' (moderator live ✓)' : ' (heartbeat stale)')
                      : ' · no active room'}
                    <br /><span className="muted">{m.member_id}</span>
                    <span className="row tight">
                      <button type="button" className="ghost small" disabled={busy || !SCOUT_CIRCLE_ENABLED}
                        title={SCOUT_CIRCLE_ENABLED ? undefined : 'Scout Circle is off'}
                        onClick={() => void moderatorAct('/api/admin/rooms/create',
                          { moderator_id: m.member_id, title: roomTitle.trim() || 'Icebreaker Room' },
                          'Scout room created. The moderator must open it in the app before Scouts can join.')}>
                        Create room
                      </button>
                      {m.active_room_id && (
                        <button type="button" className="ghost small" disabled={busy}
                          onClick={() => void moderatorAct('/api/admin/rooms/close',
                            { room_id: m.active_room_id }, 'Scout room closed.')}>
                          Close room
                        </button>
                      )}
                      <button type="button" className="ghost small" disabled={busy}
                        onClick={() => void moderatorAct('/api/admin/moderators/set',
                          { member_id: m.member_id, is_moderator: false },
                          'Moderator flag removed; any active room was closed.')}>
                        Remove moderator
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <label className="field">
              <span>Member id to flag as moderator (adult Rover only)</span>
              <input value={modMemberId} autoComplete="off" placeholder="member uuid"
                onChange={(e) => setModMemberId(e.target.value)} />
            </label>
            <label className="field">
              <span>New room title</span>
              <input value={roomTitle} maxLength={80}
                onChange={(e) => setRoomTitle(e.target.value)} />
            </label>
            <button type="button" className="primary" disabled={busy || !modMemberId.trim()}
              onClick={() => void moderatorAct('/api/admin/moderators/set',
                { member_id: modMemberId.trim(), is_moderator: true },
                'Moderator flagged. They can now open a moderated Scout room.')}>
              Flag as moderator
            </button>

            <h2>Rooms without a moderator ({rooms.length})</h2>
            {rooms.length === 0 ? (
              <p className="muted">No unmoderated rooms right now. ✓</p>
            ) : (
              <ul className="alert-list">
                {rooms.map((r) => (
                  <li key={r.room_id} role="alert">
                    ⚠ Room <strong>{r.title ?? r.room_id}</strong>
                    {r.pool ? ` · ${r.pool} pool` : ''}
                    {typeof r.member_count === 'number' ? ` · ${r.member_count} members` : ''}
                    {r.created_at ? ` · opened ${new Date(r.created_at).toLocaleString()}` : ''}
                    {' '}— no moderator present. Join or close it now.
                  </li>
                ))}
              </ul>
            )}

            <h2>Reports per day</h2>
            {daily.length === 0 ? (
              <p className="muted">No daily counts returned.</p>
            ) : (
              <ul className="daily">
                {daily.map((d, i) => (
                  <li key={`${d.day}-${d.pool ?? ''}-${d.category ?? ''}-${i}`}>
                    {d.day}{d.pool ? ` · ${d.pool}` : ''}{d.category ? ` · ${d.category}` : ''}:{' '}
                    <strong>{d.total}</strong>
                  </li>
                ))}
              </ul>
            )}

            <h2>Unresolved reports ({shown.length})</h2>
            <div className="pill-row" role="group" aria-label="Filter reports by pool">
              {(['all', 'scout', 'rover'] as const).map((p) => (
                <button key={p} type="button" aria-pressed={poolFilter === p}
                  className={poolFilter === p ? 'pill active' : 'pill'}
                  onClick={() => { setPoolFilter(p); void load(p) }}>
                  {p === 'all' ? 'All pools' : p === 'scout' ? 'Scout pool' : 'Rover pool'}
                </button>
              ))}
            </div>
            {shown.length === 0 && <p className="muted">All clear — no unresolved reports in this view.</p>}
            {shown.map((r) => (
              <article key={r.report_id} className="report-card">
                <p>
                  <strong>{r.category}</strong> · {new Date(r.created_at).toLocaleString()}
                  {r.pool ? ` · ${r.pool} pool` : ''}
                </p>
                <p className="muted">
                  {r.match_id ? <>Chat {r.match_id}<br /></> : null}
                  {r.room_id ? <>Room {r.room_id}<br /></> : null}
                  Reported: {r.reported_pseudonym}
                  {r.reported_country ? ` (${r.reported_country})` : ''}
                  {typeof r.reported_strikes === 'number' ? <> · strikes: <strong>{r.reported_strikes}/3</strong></> : null}
                  {r.reported_banned_at ? ' · BANNED' : ''}{r.reported_on_hold ? ' · ⏸ ON HOLD (cannot chat)' : ''}
                  <br />Member {r.reported_id}
                </p>
                {r.note && <p>“{r.note}”</p>}
                <div className="row">
                  <button type="button" className="primary" disabled={busy}
                    onClick={() => void act('/api/admin/strike', r.report_id, 'Strike added and report resolved.')}>
                    Add strike + resolve
                  </button>
                  <button type="button" className="ghost" disabled={busy}
                    onClick={() => void act('/api/admin/resolve', r.report_id, 'Report resolved without a strike.')}>
                    Mark resolved
                  </button>
                    {r.reported_on_hold && (
                      <button type="button" className="ghost small" disabled={busy}
                        onClick={() => void act('/api/admin/release-hold', r.report_id, 'Hold released after review; member can chat again.')}>
                        Release hold</button>
                    )}
                </div>
              </article>
            ))}
          </>
        )}
      </section>
    </main>
  )
}
