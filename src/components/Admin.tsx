import { useState } from 'react'
import { API_URL, errorMessage, type Pool } from '../lib/supabase'
import { AI_MODERATION_ENABLED, SCOUT_CIRCLE_ENABLED } from '../lib/flags'
import { CIRCLE_API_URL } from './CircleRoom'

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
  const [section, setSection] = useState<'dashboard'|'reports'|'ai'|'groups'|'settings'>('dashboard')
  const [circleReports, setCircleReports] = useState<Array<{id:string;category:string;at:number;resolved:boolean;reported_id:string;reported_pseudonym:string;on_hold:boolean}>>([])
  const [circleHeld, setCircleHeld] = useState<Array<{id:string;pseudonym:string;country:string;held_until:number}>>([])
  const [circleGroups, setCircleGroups] = useState<Array<{id:string;members:number;created_at:number}>>([])
  const [circleQueue, setCircleQueue] = useState(0)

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

  async function circleCall(path: string, body?: unknown): Promise<Record<string, unknown>> {
    if (!CIRCLE_API_URL) throw new Error('Circle backend is not configured in this build.')
    const r = await fetch(`${CIRCLE_API_URL}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', 'x-admin-key': key },
      body: body ? JSON.stringify(body) : undefined,
    })
    const data = (await r.json().catch(() => ({}))) as { error?: string }
    if (!r.ok) throw new Error(data.error ?? `Circle admin request failed (HTTP ${r.status}).`)
    return data as Record<string, unknown>
  }

  async function loadCircle() {
    const d = await circleCall('/circle/admin/reports')
    setCircleReports((d.reports as typeof circleReports) ?? [])
    setCircleHeld((d.held as typeof circleHeld) ?? [])
    setCircleGroups((d.groups as typeof circleGroups) ?? [])
    setCircleQueue(Number(d.queue_count ?? 0))
  }

  async function circleAct(path: string, body: unknown, label: string) {
    setError(null); setNote(null); setBusy(true)
    try { await circleCall(path, body); setNote(label); await loadCircle() }
    catch (e) { setError(errorMessage(e, 'Circle admin action failed.')) }
    finally { setBusy(false) }
  }

  async function load(filter: 'all' | Pool = poolFilter) {
    setError(null); setNote(null); setBusy(true)
    let circleOk = false
    try { await loadCircle(); circleOk = true } catch { /* circle admin may be unconfigured */ }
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
      if (circleOk) { setLoaded(true); setNote('Circle admin connected. Strangers report backend still needs its Worker secrets.') }
      else setError(errorMessage(e, 'Could not load reports. Check the admin key and Worker.'))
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
  const nav: Array<[typeof section, string, string]> = [
    ['dashboard', '▦', 'Dashboard'], ['reports', '⚑', 'Reports'],
    ['ai', '✦', 'AI Moderation'], ['groups', '👥', 'Groups'],
    ['settings', '⚙', 'Settings'],
  ]

  return (
    <div className="admin-layout">
      <aside className="admin-sidebar">
        <div className="admin-brand">
          <img className="brand-logo" src="/logo.png" alt="" width="38" height="38" />
          <div><strong>Scout Connect</strong><span>Admin</span></div>
        </div>
        <nav aria-label="Admin">
          {nav.map(([id, icon, label]) => (
            <button key={id} type="button" aria-current={section === id ? 'page' : undefined}
              className={section === id ? 'admin-nav-item active' : 'admin-nav-item'}
              onClick={() => setSection(id)}>
              <span aria-hidden="true">{icon}</span>{label}
              {id === 'reports' && loaded && shown.length > 0 &&
                <span className="admin-badge">{shown.length}</span>}
            </button>
          ))}
        </nav>
        <p className="admin-side-note">{loaded ? '● Connected' : '○ Not signed in'}</p>
      </aside>

      <main className="admin-main">
        <header className="admin-topbar">
          <h1>{nav.find(([id]) => id === section)?.[2]}</h1>
          <span className="muted small">Admin key is kept in memory only, never stored.</span>
        </header>
        {!API_URL && <p className="notice error" role="alert">Backend Worker is not configured in this build, so admin actions are unavailable.</p>}
        {error && <p className="notice error" role="alert">{error}</p>}
        {note && <p className="notice success" role="status">{note}</p>}

        {!loaded ? (
          <section className="card admin-login" aria-label="Admin sign in">
            <img className="brand-logo" src="/logo.png" alt="" width="64" height="64" />
            <h2>Welcome back</h2>
            <p className="muted">Enter your admin key to load live reports and moderation.</p>
            <form onSubmit={(e) => { e.preventDefault(); void load() }}>
              <label className="field"><span>Admin key</span>
                <input type="password" value={key} autoComplete="off" placeholder="••••••••"
                  onChange={(e) => setKey(e.target.value)} /></label>
              <button type="submit" className="primary big start-btn" disabled={!key || busy || !API_URL}>
                {busy ? 'Loading…' : 'Sign in'}</button>
            </form>
          </section>
        ) : (<>
          {section === 'dashboard' && (<>
            <div className="stat-grid">
              <div className="stat-card"><span>Pending reports</span><strong>{shown.length}</strong><small>needs review</small></div>
              <div className="stat-card"><span>Rooms needing attention</span><strong>{rooms.length}</strong><small>no moderator present</small></div>
              <div className="stat-card"><span>Moderators</span><strong>{moderators.length}</strong><small>flagged adults</small></div>
              <div className="stat-card"><span>AI moderation</span><strong>{aiStatus?.ai_binding ? 'On' : '—'}</strong>
                <small>{aiStatus?.ai_binding ? aiStatus.model : 'binding not confirmed'}</small></div>
              <div className="stat-card"><span>Scout Circle</span><strong>{SCOUT_CIRCLE_ENABLED ? 'On' : 'Off'}</strong><small>exactly 5 · AI controller</small></div>
              <div className="stat-card"><span>Members / active now</span><strong>—</strong><small>metric not connected, never faked</small></div>
            </div>
            <section className="card">
              <h2>Reports per day</h2>
              {daily.length === 0 ? <p className="muted">No daily counts returned.</p> : (
                <div className="table-wrap"><table className="admin-table">
                  <thead><tr><th>Day</th><th>Pool</th><th>Category</th><th>Total</th></tr></thead>
                  <tbody>{daily.map((d, i) => (
                    <tr key={`${d.day}-${i}`}><td>{d.day}</td><td>{d.pool ?? '—'}</td>
                    <td>{d.category ?? '—'}</td><td><strong>{d.total}</strong></td></tr>))}
                  </tbody></table></div>)}
            </section>
          </>)}

          {section === 'reports' && (
            <section className="card">
              <div className="admin-card-head">
                <h2>Unresolved reports ({shown.length})</h2>
                <div className="pill-row" role="group" aria-label="Filter reports by pool">
                  {(['all', 'scout', 'rover'] as const).map((p) => (
                    <button key={p} type="button" aria-pressed={poolFilter === p}
                      className={poolFilter === p ? 'pill active' : 'pill'}
                      onClick={() => { setPoolFilter(p); void load(p) }}>
                      {p === 'all' ? 'All' : p === 'scout' ? 'Circle' : 'Strangers'}
                    </button>))}
                </div>
              </div>
              <p className="muted small">Circle: a report holds the member until review. Strangers: strikes apply after review (3 = banned).</p>
              {shown.length === 0 ? <p className="muted">All clear — no unresolved reports in this view. ✓</p> : (
                <div className="table-wrap"><table className="admin-table">
                  <thead><tr><th>Report</th><th>Member</th><th>Status</th><th>Actions</th></tr></thead>
                  <tbody>{shown.map((r) => (
                    <tr key={r.report_id}>
                      <td><strong>{r.category}</strong><br />
                        <span className="muted small">{new Date(r.created_at).toLocaleString()}{r.pool ? ` · ${r.pool}` : ''}</span>
                        {r.note && <><br />“{r.note}”</>}</td>
                      <td>{r.reported_pseudonym}{r.reported_country ? ` (${r.reported_country})` : ''}
                        <br /><span className="muted small">{r.reported_id}</span></td>
                      <td>{typeof r.reported_strikes === 'number' ? `Strikes ${r.reported_strikes}/3` : '—'}
                        {r.reported_banned_at ? ' · Banned' : ''}{r.reported_on_hold ? ' · ⏸ On hold' : ''}</td>
                      <td><div className="row tight">
                        <button type="button" className="primary small" disabled={busy}
                          onClick={() => void act('/api/admin/strike', r.report_id, 'Strike added and report resolved.')}>Strike + resolve</button>
                        <button type="button" className="ghost small" disabled={busy}
                          onClick={() => void act('/api/admin/resolve', r.report_id, 'Report resolved without a strike.')}>Resolve</button>
                        {r.reported_on_hold && (
                          <button type="button" className="ghost small" disabled={busy}
                            onClick={() => void act('/api/admin/release-hold', r.report_id, 'Hold released after review; member can chat again.')}>Release hold</button>)}
                      </div></td>
                    </tr>))}
                  </tbody></table></div>)}
            </section>
          )}

          {section === 'ai' && (
            <section className="card">
              <h2>AI Moderation — Scout Circle only</h2>
              <p className="muted">Rules filter + Workers AI llama-guard checks every Circle message before it is sent:
                warn → block → hold. AI never permanently bans alone. Strangers 1:1 is not AI-controlled.</p>
              <div className="stat-grid">
                <div className="stat-card"><span>Integrated</span><strong>{AI_MODERATION_ENABLED ? 'Yes' : 'No'}</strong></div>
                <div className="stat-card"><span>Worker binding</span>
                  <strong>{aiStatus ? (aiStatus.ai_binding ? 'Active' : 'Not deployed') : '—'}</strong>
                  <small>{aiStatus?.model ?? ''}</small></div>
                <div className="stat-card"><span>Recent events</span>
                  <strong>{aiStatus?.events_table_migrated ? (aiStatus.events?.length ?? 0) : '—'}</strong>
                  <small>{aiStatus?.events_table_migrated ? 'from backend' : 'events table not migrated yet'}</small></div>
              </div>
            </section>
          )}

          {section === 'groups' && (<>
            <section className="card">
              <h2>Scout Circle groups</h2>
              <p className="muted">Exactly five members per group, AI controller, report = hold until review.
                Live now: {circleGroups.length} group(s), {circleQueue} waiting, {circleHeld.length} on hold.</p>
              <h3>Circle reports ({circleReports.filter((r) => !r.resolved).length} open)</h3>
              {circleReports.length === 0 ? <p className="muted">No Circle reports. ✓</p> : (
                <div className="table-wrap"><table className="admin-table">
                  <thead><tr><th>Report</th><th>Member</th><th>Status</th><th>Actions</th></tr></thead>
                  <tbody>{circleReports.map((r) => (
                    <tr key={r.id}>
                      <td><strong>{r.category}</strong><br /><span className="muted small">{new Date(r.at).toLocaleString()}</span></td>
                      <td>{r.reported_pseudonym}<br /><span className="muted small">{r.reported_id}</span></td>
                      <td>{r.resolved ? 'Resolved' : r.on_hold ? '⏸ On hold' : 'Open'}</td>
                      <td><div className="row tight">
                        {r.on_hold && <button type="button" className="primary small" disabled={busy}
                          onClick={() => void circleAct('/circle/admin/release-hold', { member_id: r.reported_id }, 'Circle hold released; member can chat again.')}>Release hold</button>}
                        {!r.resolved && <button type="button" className="ghost small" disabled={busy}
                          onClick={() => void circleAct('/circle/admin/resolve', { report_id: r.id }, 'Circle report resolved and hold released.')}>Resolve</button>}
                      </div></td>
                    </tr>))}
                  </tbody></table></div>)}
              {circleHeld.length > 0 && (<>
                <h3>Members on hold ({circleHeld.length})</h3>
                <div className="table-wrap"><table className="admin-table">
                  <thead><tr><th>Member</th><th>Held until</th><th>Actions</th></tr></thead>
                  <tbody>{circleHeld.map((m) => (
                    <tr key={m.id}><td>{m.pseudonym} ({m.country})<br /><span className="muted small">{m.id}</span></td>
                    <td>{new Date(m.held_until).toLocaleString()}</td>
                    <td><button type="button" className="primary small" disabled={busy}
                      onClick={() => void circleAct('/circle/admin/release-hold', { member_id: m.id }, 'Circle hold released; member can chat again.')}>Release hold</button></td></tr>))}
                  </tbody></table></div></>)}
              <h3>Rooms needing attention ({rooms.length})</h3>
              {rooms.length === 0 ? <p className="muted">None right now. ✓</p> : (
                <div className="table-wrap"><table className="admin-table">
                  <thead><tr><th>Room</th><th>Pool</th><th>Members</th><th>Opened</th></tr></thead>
                  <tbody>{rooms.map((r) => (
                    <tr key={r.room_id}><td>{r.title ?? r.room_id}</td><td>{r.pool ?? '—'}</td>
                    <td>{r.member_count ?? '—'}</td>
                    <td>{r.created_at ? new Date(r.created_at).toLocaleString() : '—'}</td></tr>))}
                  </tbody></table></div>)}
            </section>
            <section className="card">
              <h2>Moderators ({moderators.length})</h2>
              {moderators.length === 0 ? <p className="muted">No flagged moderators yet.</p> : (
                <div className="table-wrap"><table className="admin-table">
                  <thead><tr><th>Member</th><th>Room</th><th>Actions</th></tr></thead>
                  <tbody>{moderators.map((m) => (
                    <tr key={m.member_id}>
                      <td><strong>{m.pseudonym}</strong>{m.country ? ` · ${m.country}` : ''}{m.banned_at ? ' · Banned' : ''}
                        <br /><span className="muted small">{m.member_id}</span></td>
                      <td>{m.active_room_id ? `${m.active_room_title ?? m.active_room_id}${m.moderator_present ? ' · live ✓' : ' · stale'}` : '—'}</td>
                      <td><div className="row tight">
                        <button type="button" className="ghost small" disabled={busy}
                          onClick={() => void moderatorAct('/api/admin/rooms/create',
                            { moderator_id: m.member_id, title: roomTitle.trim() || 'Icebreaker Room' },
                            'Room created. The moderator must open it in the app.')}>Create room</button>
                        {m.active_room_id && (
                          <button type="button" className="ghost small" disabled={busy}
                            onClick={() => void moderatorAct('/api/admin/rooms/close', { room_id: m.active_room_id }, 'Room closed.')}>Close</button>)}
                        <button type="button" className="ghost small" disabled={busy}
                          onClick={() => void moderatorAct('/api/admin/moderators/set',
                            { member_id: m.member_id, is_moderator: false }, 'Moderator flag removed.')}>Remove</button>
                      </div></td>
                    </tr>))}
                  </tbody></table></div>)}
              <label className="field"><span>Member id to flag (adult Rover only)</span>
                <input value={modMemberId} autoComplete="off" placeholder="member uuid"
                  onChange={(e) => setModMemberId(e.target.value)} /></label>
              <label className="field"><span>New room title</span>
                <input value={roomTitle} maxLength={80} onChange={(e) => setRoomTitle(e.target.value)} /></label>
              <button type="button" className="primary" disabled={busy || !modMemberId.trim()}
                onClick={() => void moderatorAct('/api/admin/moderators/set',
                  { member_id: modMemberId.trim(), is_moderator: true }, 'Moderator flagged.')}>
                Flag as moderator</button>
            </section>
          </>)}

          {section === 'settings' && (
            <section className="card">
              <h2>Event mode</h2>
              <label className="check">
                <input type="checkbox" checked={jamboreeOn} onChange={(e) => setJamboreeOn(e.target.checked)} />
                <span>Show the event banner and Strangers event filter</span>
              </label>
              <label className="field"><span>Event tag</span>
                <input value={eventTag} maxLength={64} placeholder="e.g. JAMBOREE-2026"
                  onChange={(e) => setEventTag(e.target.value)} /></label>
              <button type="button" className="primary" disabled={busy} onClick={() => void saveConfig()}>
                Save event mode</button>
              <h2>Honest gaps</h2>
              <p className="muted">Support email not published yet · security/audit feed not connected ·
                member search not connected. Nothing here is faked.</p>
              <button type="button" className="ghost" disabled={busy} onClick={() => void load()}>↻ Refresh data</button>
            </section>
          )}
        </>)}
      </main>
    </div>
  )
}
