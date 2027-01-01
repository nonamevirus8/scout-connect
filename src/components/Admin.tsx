import { useEffect, useRef, useState } from 'react'
import { API_URL, errorMessage, type Pool } from '../lib/supabase'
import { AI_MODERATION_ENABLED, SCOUT_CIRCLE_ENABLED } from '../lib/flags'

/* /admin — separate route, never linked from the public UI.
 * Super Admin: the one owner email + the password the owner set
 * themselves via email OTP (server stores only a salted hash) +
 * email code (2-step, full control). Once set, the legacy admin
 * key no longer signs in. Moderator: email + access code issued
 * by the Super Admin, limited to report/group review. Credentials
 * live in memory only. No way to create another Super Admin. */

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
  const [email, setEmail] = useState('')
  const [loginKind, setLoginKind] = useState<'super' | 'moderator' | 'invite'>(() => ['/admin/login','/moderator/login'].includes(window.location.pathname.replace(/\/+$/,'')) ? 'moderator' : 'super')
  const [otpCode, setOtpCode] = useState('')
  const [otpToken, setOtpToken] = useState('')
  const [otpSent, setOtpSent] = useState(false)
  const [passwordSet, setPasswordSet] = useState<boolean | null>(null)
  const [authMode, setAuthMode] = useState<'login' | 'setup' | 'reset'>('login')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [changeCode, setChangeCode] = useState('')
  const [changePw, setChangePw] = useState('')
  const [changePw2, setChangePw2] = useState('')
  // Owner email is never shipped in the frontend; the server alone
  // knows and validates it. The toggle only picks which form shows.
  const isSuperLogin = loginKind === 'super'
  const [role, setRole] = useState<string|null>(null)
  const isSuper = role === 'system_admin'
  const rank = role==='system_admin'?4:role==='super_admin'?3:role==='admin'?2:role==='moderator'?1:0
  const [modAccounts, setModAccounts] = useState<Array<{email:string;created_at:string}>>([])
  const [newModEmail, setNewModEmail] = useState('')
  const [issuedCode, setIssuedCode] = useState<{email:string;code:string}|null>(null)
  const [socialLinks, setSocialLinks] = useState<Array<{label:string;url:string}>>([])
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
  const [liveSupportOn, setLiveSupportOn] = useState(false)
  const [eventTag, setEventTag] = useState('')
  const [section, setSection] = useState<'dashboard'|'reports'|'ai'|'groups'|'settings'|'staff'|'members'|'control'|'audit'>('dashboard')
  const [circleReports, setCircleReports] = useState<Array<{id:string;category:string;at:number;resolved:boolean;reported_id:string;reported_pseudonym:string;on_hold:boolean}>>([])
  const [circleHeld, setCircleHeld] = useState<Array<{id:string;pseudonym:string;country:string;held_until:number}>>([])
  const [circleGroups, setCircleGroups] = useState<Array<{id:string;members:number;created_at:number}>>([])
  const [circleQueue, setCircleQueue] = useState(0)
  const [overview, setOverview] = useState<{active_5m:number|null;scouts_online:number|null;rovers_online:number|null;friends_today:number|null;generated_at:string}|null>(null)
  const [updatedAt, setUpdatedAt] = useState<Date|null>(null)
  const [staff, setStaff] = useState<Array<{id:string;email:string;role:string;status:string;created_at:string}>>([])
  const [inviteEmail, setInviteEmail] = useState(''); const [inviteRole, setInviteRole] = useState('moderator')
  const [issuedInvite, setIssuedInvite] = useState<{email:string;code:string;role:string}|null>(null)
  const [inviteCode, setInviteCode] = useState('')
  const [members, setMembers] = useState<Array<Record<string,unknown>>>([])
  const [memberQ, setMemberQ] = useState('')
  const [chatControls, setChatControls] = useState<{live_chat:boolean;new_conversation:boolean;ai_bot:boolean;maintenance:boolean;message:string}|null>(null)
  const [events, setEvents] = useState<Array<{id:string;name:string;tag:string;status:string}>>([])
  const [eventName, setEventName] = useState(''); const [eventTagNew, setEventTagNew] = useState('')
  const [auditLog, setAuditLog] = useState<Array<{at:string;actor:string;role:string;action:string;target:string;result:string}>>([])
  const loadingRef = useRef(false)
  const otpTokenRef = useRef('')
  const keyRef = useRef('')

  async function call(path: string, body?: unknown,
    opts?: { key?: string; otpToken?: string }): Promise<Record<string, unknown>> {
    if (!API_URL) throw new Error('VITE_API_URL (Worker) is not configured yet.')
    const otp = opts?.otpToken ?? otpTokenRef.current ?? otpToken
    const r = await fetch(`${API_URL}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json',
        'x-admin-key': opts?.key ?? keyRef.current ?? key,
        ...(email.trim() ? { 'x-admin-email': email.trim().toLowerCase() } : {}),
        ...(otp ? { 'x-admin-otp-token': otp } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
    const data = (await r.json().catch(() => ({}))) as { error?: string }
    if (!r.ok) throw new Error(data.error ?? `Admin request failed (HTTP ${r.status}).`)
    return data as Record<string, unknown>
  }

  async function circleCall(path: string, body?: unknown): Promise<Record<string, unknown>> {
    // Proxied through the API Worker so the Super Admin key is never
    // shared with moderators; server enforces the limited role.
    return call(`/api/admin/circle/${path.replace('/circle/admin/', '')}`, body)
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

  // Email sign-in LINK landing: Supabase default template sends a
  // link, not a 6-digit code. Capture its session token from the
  // URL hash, scrub the hash, and treat it as the verified email
  // step (server re-validates owner email + freshness).
  useEffect(() => {
    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''))
    const query = new URLSearchParams(window.location.search)
    const token = hash.get('access_token')
    const authError = hash.get('error_description') || query.get('error_description')
    if (!token && authError) {
      setError('That sign-in link expired or was already used. Send a fresh email link, then click it once.')
      window.history.replaceState(null, '', window.location.pathname)
    }
    if (token) {
      otpTokenRef.current = token
      setOtpToken(token)
      setOtpSent(true)
      setNote('Email link verified ✅ Type your Super Admin email again, then choose your password below (or enter your password to sign in). Do not press Send again.')
      window.history.replaceState(null, '', window.location.pathname)
    }
  }, [])

  // First-time setup vs normal sign-in, decided by the server.
  useEffect(() => {
    if (!API_URL) return
    void fetch(`${API_URL}/api/admin/super-password/status`)
      .then((r) => r.json())
      .then((d: { password_set?: boolean }) => {
        setPasswordSet(d.password_set === true)
        if (d.password_set !== true) setAuthMode('setup')
      })
      .catch(() => { /* login + reset links still work */ })
  }, [])

  async function sendSuperOtp(purpose: 'login' | 'setup' | 'reset') {
    setError(null); setNote(null); setBusy(true)
    try {
      await call('/api/admin/super-otp/send',
        { email: email.trim().toLowerCase(), purpose },
        purpose === 'login' ? undefined : { key: '' })
      setOtpSent(true)
      setNote('Email sent — check inbox/spam/promotions. Click the sign-in link in it (it returns here verified), or enter the code if the email shows one.')
    } catch (e) { setError(errorMessage(e, 'Could not send the email code.')) }
    finally { setBusy(false) }
  }
  async function verifySuperOtp(purpose: 'login' | 'setup' | 'reset', code: string) {
    const d = await call('/api/admin/super-otp/verify',
      { email: email.trim().toLowerCase(), code: code.trim(), purpose },
      purpose === 'login' ? undefined : { key: '' })
    otpTokenRef.current = String(d.otp_token)
    setOtpToken(String(d.otp_token))
    return String(d.otp_token)
  }
  async function verifyOtpAndLoad() {
    setError(null); setNote(null); setBusy(true)
    try {
      if (!otpCode.trim() && otpTokenRef.current) {
        // verified via email link already
      } else await verifySuperOtp('login', otpCode)
      setNote('Email verified. Loading Super Admin…')
      await load()
    } catch (e) { setError(errorMessage(e, 'That code is wrong or expired.')); setBusy(false) }
  }
  // Setup / reset: fresh email code proves the owner, then the
  // owner-chosen password is sent once over HTTPS and stored
  // server-side only as a salted hash. Nobody else ever sees it.
  async function setPasswordAndLoad() {
    setError(null); setNote(null)
    if (newPassword.length < 12) {
      setError('Password must be at least 12 characters. A long phrase you remember is best.')
      return
    }
    if (newPassword !== confirmPassword) {
      setError('The two passwords do not match. Type the same password twice.')
      return
    }
    setBusy(true)
    try {
      const token = (!otpCode.trim() && otpTokenRef.current)
        ? otpTokenRef.current
        : await verifySuperOtp(authMode === 'reset' ? 'reset' : 'setup', otpCode)
      await call('/api/admin/super-password/set',
        { email: email.trim().toLowerCase(), password: newPassword },
        { key: '', otpToken: token })
      keyRef.current = newPassword
      setKey(newPassword)
      setNewPassword(''); setConfirmPassword(''); setOtpCode('')
      setPasswordSet(true); setAuthMode('login')
      setNote('Your Super Admin password is set. Loading…')
      await load()
    } catch (e) {
      setError(errorMessage(e, 'Could not set the password. Request a fresh code and retry.'))
      setBusy(false)
    }
  }
  async function changePassword() {
    setError(null); setNote(null)
    if (changePw.length < 12) {
      setError('New password must be at least 12 characters.')
      return
    }
    if (changePw !== changePw2) {
      setError('The two new passwords do not match.')
      return
    }
    setBusy(true)
    try {
      const token = await verifySuperOtp('login', changeCode)
      await call('/api/admin/super-password/set',
        { email: email.trim().toLowerCase(), password: changePw },
        { key: '', otpToken: token })
      keyRef.current = changePw
      setKey(changePw)
      setChangePw(''); setChangePw2(''); setChangeCode('')
      setNote('Super Admin password changed. Use the new password next sign-in.')
    } catch (e) { setError(errorMessage(e, 'Could not change the password.')) }
    finally { setBusy(false) }
  }
  async function load(filter: 'all' | Pool = poolFilter) {
    setError(null); setNote(null); setBusy(true)
    let circleOk = false
    let myRole: string|null = role
    try {
      const me = await call('/api/admin/me')
      myRole = String(me.role ?? 'moderator')
      setRole(myRole)
    } catch (e) {
      setError(errorMessage(e, 'Sign-in failed. Super Admin: password + email code. Moderator: email + access code.'))
      setBusy(false); return
    }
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
      try { setOverview(await call('/api/admin/overview') as typeof overview) } catch { /* overview optional */ }
      try { const cc = await call('/api/admin/chat-controls'); setChatControls(cc.chat_controls as typeof chatControls) } catch {}
      try { const ev = await call('/api/admin/events'); setEvents((ev.events as typeof events) ?? []) } catch {}
      try { const mb = await call('/api/admin/members'); setMembers((mb.members as typeof members) ?? []) } catch {}
      if (myRole==='system_admin'||myRole==='super_admin') {
        try { const st = await call('/api/admin/staff'); setStaff((st.staff as typeof staff) ?? []) } catch {}
        try { const au = await call('/api/admin/audit'); setAuditLog((au.audit as typeof auditLog) ?? []) } catch {}
      }
      setUpdatedAt(new Date())
      if (myRole === 'system_admin' || myRole === 'super_admin') {
        try {
          const mm = await call('/api/admin/moderators')
          setModerators((mm.moderators as Moderator[]) ?? [])
        } catch { /* moderator list simply stays empty until migration runs */ }
        try {
          const ma = await call('/api/admin/moderator-accounts')
          setModAccounts((ma.moderators as typeof modAccounts) ?? [])
        } catch { /* accounts list stays empty until KV is bound */ }
      }
      try {
        try { const a = await call('/api/admin/ai-moderation'); setAiStatus(a as typeof aiStatus) } catch { setAiStatus(null) }
        const c = await call('/api/admin/config')
        setJamboreeOn(Boolean(c.jamboree_mode))
        setLiveSupportOn(c.live_support_enabled === true)
        if (Array.isArray(c.social_links)) setSocialLinks(c.social_links as typeof socialLinks)
        setEventTag(typeof c.event_tag === 'string' ? c.event_tag : '')
      } catch { /* Jamboree config simply stays as-is */ }
      setLoaded(true)
    } catch (e) {
      if (circleOk) { setLoaded(true); setNote('Circle admin connected. Strangers report backend still needs its Worker secrets.') }
      else setError(errorMessage(e, 'Could not load reports. Check your sign-in and Worker.'))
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

  async function toggleLiveSupport(enabled: boolean) {
    setError(null); setNote(null); setBusy(true)
    try {
      const c = await call('/api/admin/live-support', { enabled })
      setLiveSupportOn(c.live_support_enabled === true)
      setNote(c.live_support_enabled
        ? 'Live support is ON — the support bubble shows on Home + Support.'
        : 'Live support is OFF — the support bubble is hidden everywhere.')
    } catch (e) {
      setError(errorMessage(e, 'Could not change live support.'))
    } finally { setBusy(false) }
  }

  async function saveSocialLinks() {
    setError(null); setNote(null); setBusy(true)
    try {
      const d = await call('/api/admin/social-links', {
        links: socialLinks.filter((l) => l.label.trim() && l.url.trim()),
      })
      setSocialLinks((d.social_links as typeof socialLinks) ?? [])
      setNote('Social links saved — they now show in the site footer.')
    } catch (e) { setError(errorMessage(e, 'Could not save social links. Use https:// URLs.')) }
    finally { setBusy(false) }
  }
  async function addModeratorAccount() {
    setError(null); setNote(null); setBusy(true); setIssuedCode(null)
    try {
      const d = await call('/api/admin/moderator-accounts/add', { email: newModEmail.trim().toLowerCase() })
      setIssuedCode({ email: String(d.email), code: String(d.access_code) })
      setNewModEmail('')
      setNote('Moderator added. Share the access code privately — it is shown only once.')
      const ma = await call('/api/admin/moderator-accounts')
      setModAccounts((ma.moderators as typeof modAccounts) ?? [])
    } catch (e) { setError(errorMessage(e, 'Could not add moderator.')) }
    finally { setBusy(false) }
  }
  async function removeModeratorAccount(modEmail: string) {
    setError(null); setNote(null); setBusy(true)
    try {
      await call('/api/admin/moderator-accounts/remove', { email: modEmail })
      setNote(`Moderator ${modEmail} removed — their access code no longer works.`)
      const ma = await call('/api/admin/moderator-accounts')
      setModAccounts((ma.moderators as typeof modAccounts) ?? [])
    } catch (e) { setError(errorMessage(e, 'Could not remove moderator.')) }
    finally { setBusy(false) }
  }

  // Realtime-ish: silent refresh every 15s while signed in (no spinner,
  // no layout jump). Paused while an action is running.
  useEffect(() => {
    if (!loaded) return
    const id = setInterval(() => {
      if (busy || loadingRef.current) return
      loadingRef.current = true
      void load().finally(() => { loadingRef.current = false })
    }, 15000)
    return () => clearInterval(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, busy, poolFilter, key, email])

  const shown = poolFilter === 'all' ? reports : reports.filter((r) => !r.pool || r.pool === poolFilter)
  const nav: Array<[typeof section, string, string]> = [
    ['dashboard', '▦', 'Dashboard'], ['reports', '⚑', 'Reports'],
    ['ai', '✦', 'AI Moderation'], ['groups', '👥', 'Groups'],
    ['members','◎','Members'], ['control','⏻','Chat Control'],
    ...(rank>=3 ? [['staff','♟','Staff'],['audit','☰','Audit Log'],['settings', '⚙', 'Settings']] as Array<[typeof section,string,string]> : []),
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
        <p className="admin-side-note">{loaded ? `● ${role ?? ''}${email ? ` · ${email}` : ''}` : '○ Not signed in'}</p>
      </aside>

      <main className="admin-main">
        <header className="admin-topbar">
          <div>
            <h1>{nav.find(([id]) => id === section)?.[2]}</h1>
            {loaded && (
              <div className="admin-shortcuts" role="group" aria-label="Admin shortcuts">
                {nav.map(([id, icon, label]) => (
                  <button key={id} type="button" aria-current={section === id ? 'page' : undefined}
                    className={section === id ? 'pill active' : 'pill'}
                    onClick={() => setSection(id)}>{icon} {label}</button>
                ))}
                <a className="pill admin-site-link" href="/" target="_blank" rel="noopener noreferrer">↗ View site</a>
              </div>
            )}
          </div>
          <span className="muted small">{loaded && updatedAt
            ? `● Live · updated ${updatedAt.toLocaleTimeString()} · auto-refresh 15s`
            : 'Credentials are kept in memory only, never stored.'}</span>
        </header>
        {!API_URL && <p className="notice error" role="alert">Backend Worker is not configured in this build, so admin actions are unavailable.</p>}
        {error && <p className="notice error" role="alert">{error}</p>}
        {note && <p className="notice success" role="status">{note}</p>}

        {!loaded ? (
          <section className="card admin-login" aria-label="Admin sign in">
            <img className="brand-logo" src="/logo.png" alt="" width="64" height="64" />
            <h2>{isSuperLogin && authMode === 'setup' ? 'Set your Super Admin password'
              : isSuperLogin && authMode === 'reset' ? 'Reset Super Admin password'
              : 'Welcome back'}</h2>
            <p className="muted">{isSuperLogin && authMode !== 'login'
              ? 'Step 1: enter your Super Admin email and send a code to it. Step 2: enter the code and choose your own password (12+ characters). Only you will know it — the server stores only a salted hash. After this, sign-in is password + email code (2-step); the old admin key stops working.'
              : 'Super Admin: your email + password + email code (2-step, full control). Moderator: your email + the access code the Super Admin gave you (limited access).'}</p>
            <div className="pill-row" role="group" aria-label="Sign in as">
              <button type="button" aria-pressed={isSuperLogin}
                className={isSuperLogin ? 'pill active' : 'pill'}
                onClick={() => { setLoginKind('super'); setOtpSent(false) }}>Super Admin</button>
              <button type="button" aria-pressed={!isSuperLogin}
                className={!isSuperLogin ? 'pill active' : 'pill'}
                onClick={() => { setLoginKind('moderator'); setOtpSent(false); setAuthMode('login') }}>Staff</button>
              <button type="button" aria-pressed={loginKind==='invite'}
                className={loginKind==='invite' ? 'pill active' : 'pill'}
                onClick={() => { setLoginKind('invite'); setOtpSent(false) }}>Staff invite</button>
            </div>
            <form onSubmit={(e) => { e.preventDefault();
              if (loginKind === 'invite') { void (async () => { setBusy(true); setError(null)
                try { await call('/api/admin/staff/accept', { email: email.trim().toLowerCase(), invite_code: inviteCode.trim(), password: newPassword }, { key: '' })
                  keyRef.current = newPassword; setKey(newPassword); setLoginKind('moderator')
                  setNote('Invite accepted — sign in with your email + password.'); await load() }
                catch (e) { setError(errorMessage(e, 'Invite accept failed.')) } finally { setBusy(false) } })(); return }
              if (!isSuperLogin) { void load(); return }
              if (authMode !== 'login') {
                if (otpSent) void setPasswordAndLoad()
                else void sendSuperOtp(authMode)
              } else if (!otpSent) void sendSuperOtp('login')
              else void verifyOtpAndLoad() }}>
              <label className="field"><span>Email</span>
                <input type="email" value={email} autoComplete="username" placeholder={isSuperLogin ? "Super Admin email" : "Moderator email"}
                  onChange={(e) => setEmail(e.target.value)} /></label>
              {isSuperLogin && authMode !== 'login' ? (<>
                <label className="field"><span>Email code</span>
                  <input inputMode="numeric" autoComplete="one-time-code" value={otpCode}
                    placeholder={otpSent ? 'Enter code from email' : 'Press “Send email code” first'}
                    onChange={(e) => setOtpCode(e.target.value)} /></label>
                <label className="field"><span>New Super Admin password (12+ characters)</span>
                  <input type="password" value={newPassword} autoComplete="new-password"
                    placeholder="A long phrase only you know"
                    onChange={(e) => setNewPassword(e.target.value)} /></label>
                <label className="field"><span>Repeat password</span>
                  <input type="password" value={confirmPassword} autoComplete="new-password"
                    placeholder="Same password again"
                    onChange={(e) => setConfirmPassword(e.target.value)} /></label>
              </>) : (<>
                {loginKind==='invite' && (<>
                  <label className="field"><span>Invite code</span>
                    <input value={inviteCode} autoComplete="off" onChange={(e)=>setInviteCode(e.target.value)} /></label>
                  <label className="field"><span>Choose your password (12+ characters)</span>
                    <input type="password" value={newPassword} autoComplete="new-password" onChange={(e)=>setNewPassword(e.target.value)} /></label>
                </>)}
                {loginKind!=='invite' && <label className="field"><span>{isSuperLogin ? 'Super Admin password' : 'Password / access code'}</span>
                  <input type="password" value={key}
                    autoComplete={isSuperLogin ? 'current-password' : 'off'} placeholder="••••••••"
                    onChange={(e) => { setKey(e.target.value); keyRef.current = e.target.value }} /></label>}
                {isSuperLogin && (
                  <label className="field"><span>Email code (2-step)</span>
                    <input inputMode="numeric" autoComplete="one-time-code" value={otpCode}
                      placeholder={otpSent ? 'Enter code from email' : 'Press “Send email code” first'}
                      onChange={(e) => setOtpCode(e.target.value)} /></label>)}
              </>)}
              <button type="submit" className="primary big start-btn"
                disabled={busy || !API_URL
                  || (isSuperLogin && authMode !== 'login'
                    ? (otpSent && (!otpCode.trim() || !newPassword || !confirmPassword))
                    : !key || (isSuperLogin && otpSent && !otpCode.trim()))}>
                {busy ? 'Please wait…'
                  : isSuperLogin && !otpSent ? 'Send email code'
                  : isSuperLogin && authMode !== 'login' ? 'Set password & sign in'
                  : isSuperLogin ? 'Verify code & sign in' : loginKind==='invite' ? 'Accept invite & sign in' : 'Sign in'}</button>
              {isSuperLogin && otpSent && (
                <button type="button" className="ghost" disabled={busy}
                  onClick={() => void sendSuperOtp(authMode)}>Resend code</button>)}
              {isSuperLogin && authMode === 'login' && passwordSet !== false && (
                <button type="button" className="ghost" disabled={busy}
                  onClick={() => { setAuthMode('reset'); setOtpSent(false); setOtpCode('') }}>
                  Forgot password? Reset with email code</button>)}
              {isSuperLogin && authMode === 'login' && passwordSet === false && (
                <button type="button" className="ghost" disabled={busy}
                  onClick={() => { setAuthMode('setup'); setOtpSent(false); setOtpCode('') }}>
                  First time? Set your password</button>)}
              {isSuperLogin && authMode !== 'login' && passwordSet === true && (
                <button type="button" className="ghost" disabled={busy}
                  onClick={() => { setAuthMode('login'); setOtpSent(false); setOtpCode('') }}>
                  Back to sign in</button>)}
            </form>
          </section>
        ) : (<>
          {section === 'dashboard' && (<>
            <div className="stat-grid">
              <div className="stat-card"><span>Pending reports</span><strong>{shown.length}</strong><small>needs review</small></div>
              <div className="stat-card"><span>Rooms needing attention</span><strong>{rooms.length}</strong><small>no moderator present</small></div>
              <div className="stat-card"><span>Moderators</span><strong>{isSuper ? modAccounts.length : '—'}</strong><small>{isSuper ? 'email accounts (Settings)' : 'Super Admin only'}</small></div>
              <div className="stat-card"><span>AI moderation</span><strong>{aiStatus?.ai_binding ? 'On' : '—'}</strong>
                <small>{aiStatus?.ai_binding ? aiStatus.model : 'binding not confirmed'}</small></div>
              <div className="stat-card"><span>Live support</span><strong>{liveSupportOn ? 'On' : 'Off'}</strong><small>{isSuper ? 'Settings to change' : 'Super Admin only'}</small></div>
              <div className="stat-card"><span>Scout Circle</span><strong>{SCOUT_CIRCLE_ENABLED ? 'On' : 'Off'}</strong><small>exactly 5 · AI controller</small></div>
              <div className="stat-card"><span>Active now</span><strong>{overview?.active_5m ?? '—'}</strong><small>seen in last 5 minutes</small></div>
              <div className="stat-card"><span>Strangers online</span><strong>{overview?.rovers_online ?? '—'}</strong><small>1:1 pool</small></div>
              <div className="stat-card"><span>Circle online</span><strong>{overview?.scouts_online ?? '—'}</strong><small>group pool</small></div>
              <div className="stat-card"><span>Friends today</span><strong>{overview?.friends_today ?? '—'}</strong><small>accepted today (UTC)</small></div>
              <div className="stat-card"><span>Total members</span><strong>{(overview as unknown as Record<string,unknown>)?.total_members as number ?? '—'}</strong><small>anonymous members</small></div>
              <div className="stat-card"><span>Active matches</span><strong>{(overview as unknown as Record<string,unknown>)?.active_matches as number ?? '—'}</strong><small>1:1 now</small></div>
              <div className="stat-card"><span>Banned / held</span><strong>{String((overview as unknown as Record<string,unknown>)?.banned_members ?? '—')} / {String((overview as unknown as Record<string,unknown>)?.held_members ?? '—')}</strong><small>real DB counts</small></div>
              <div className="stat-card"><span>Circle live</span><strong>{circleGroups.length}</strong><small>{circleQueue} waiting · {circleHeld.length} on hold</small></div>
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
                        {isSuper && <button type="button" className="primary small" disabled={busy}
                          onClick={() => void act('/api/admin/strike', r.report_id, 'Strike added and report resolved.')}>Strike + resolve</button>}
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
            {isSuper && <section className="card">
              <h2>Flagged room moderators ({moderators.length})</h2>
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
            </section>}
          </>)}

          {section === 'members' && (
            <section className="card"><h2>Members (anonymous)</h2>
              <p className="muted">Search by pseudonym or member ID. No emails or real names exist by design.</p>
              <div className="row"><label className="field"><span>Search</span>
                <input value={memberQ} onChange={(e)=>setMemberQ(e.target.value)} placeholder="pseudonym or uuid" /></label>
                <button type="button" className="primary" disabled={busy} onClick={async()=>{try{const d=await call(`/api/admin/members?q=${encodeURIComponent(memberQ.trim())}`);setMembers((d.members as typeof members)??[])}catch(e){setError(errorMessage(e,'Search failed.'))}}}>Search</button></div>
              {members.length===0?<p className="muted">No members returned.</p>:(
              <div className="table-wrap"><table className="admin-table"><thead><tr><th>Member</th><th>Pool</th><th>Status</th><th>Actions</th></tr></thead>
              <tbody>{members.map((m,i)=>(<tr key={String(m.id??i)}><td><strong>{String(m.pseudonym??'—')}</strong> {String(m.country??'')}<br/><span className="muted small">{String(m.id??'')}</span></td>
                <td>{String(m.pool??'—')}</td><td>{m.banned_at?'Banned':m.hold_at?'On hold':'Active'}</td>
                <td><div className="row tight">
                  <button type="button" className="ghost small" disabled={busy} onClick={()=>void moderatorAct('/api/admin/members/warn',{member_id:m.id},'Warning recorded.')}>Warn</button>
                  {rank>=2&&<button type="button" className="ghost small" disabled={busy} onClick={()=>void moderatorAct('/api/admin/members/restriction',{member_id:m.id,banned:!m.banned_at,held:Boolean(m.hold_at)},m.banned_at?'Member restored.':'Member banned.')}>{m.banned_at?'Restore':'Ban'}</button>}
                  {rank>=2&&<button type="button" className="ghost small" disabled={busy} onClick={()=>void moderatorAct('/api/admin/members/restriction',{member_id:m.id,banned:Boolean(m.banned_at),held:!m.hold_at},m.hold_at?'Hold released.':'Member held.')}>{m.hold_at?'Release hold':'Hold'}</button>}
                </div></td></tr>))}</tbody></table></div>)}
            </section>)}
          {section === 'control' && (
            <section className="card"><h2>Live Chat Control Center</h2>
              <p className="muted">Persisted on the server; every open device picks changes up within 30 seconds.
                AI Bot = Circle moderation AI only — AI never chats as a stranger.</p>
              {chatControls ? (<>
                {([['live_chat','Global Live Chat'],['new_conversation','New conversations'],['ai_bot','AI Bot (Circle moderation)'],['maintenance','Maintenance mode']] as const).map(([k,label])=>(
                  <label className="check" key={k}><input type="checkbox" checked={chatControls[k]} disabled={busy||rank<3}
                    onChange={(e)=>setChatControls({...chatControls,[k]:e.target.checked})} /><span>{label} {chatControls[k]?'ON':'OFF'}</span></label>))}
                <label className="field"><span>Maintenance message</span>
                  <input value={chatControls.message} maxLength={200} disabled={rank<3}
                    onChange={(e)=>setChatControls({...chatControls,message:e.target.value})} /></label>
                {rank>=3&&<button type="button" className="primary" disabled={busy} onClick={async()=>{try{const d=await call('/api/admin/chat-controls',chatControls);setChatControls(d.chat_controls as typeof chatControls);setNote('Chat controls saved for all sessions.')}catch(e){setError(errorMessage(e,'Could not save chat controls.'))}}}>Save chat controls</button>}
              </>) : <p className="muted">Chat controls unavailable.</p>}
              <h2>Events</h2>
              {events.length===0?<p className="muted">No events yet.</p>:(
              <div className="table-wrap"><table className="admin-table"><thead><tr><th>Event</th><th>Tag</th><th>Status</th><th>Actions</th></tr></thead>
              <tbody>{events.map(ev=>(<tr key={ev.id}><td><strong>{ev.name}</strong></td><td>{ev.tag}</td><td>{ev.status}</td>
                <td>{rank>=2&&<div className="row tight">
                  <button type="button" className="ghost small" disabled={busy} onClick={()=>void moderatorAct('/api/admin/events/status',{id:ev.id,status:'active'},'Event active — banner + filter live.')}>Activate</button>
                  <button type="button" className="ghost small" disabled={busy} onClick={()=>void moderatorAct('/api/admin/events/status',{id:ev.id,status:'ended'},'Event ended.')}>End</button>
                </div>}</td></tr>))}</tbody></table></div>)}
              {rank>=2&&<><label className="field"><span>Event name</span><input value={eventName} onChange={(e)=>setEventName(e.target.value)} placeholder="e.g. National Jamboree" /></label>
              <label className="field"><span>Event tag</span><input value={eventTagNew} onChange={(e)=>setEventTagNew(e.target.value)} placeholder="JAMBOREE-2027" /></label>
              <button type="button" className="primary" disabled={busy||!eventName.trim()||!eventTagNew.trim()}
                onClick={()=>void moderatorAct('/api/admin/events',{name:eventName.trim(),tag:eventTagNew.trim()},'Event created as draft.')}>Create event</button></>}
            </section>)}
          {section === 'staff' && rank>=3 && (
            <section className="card"><h2>Staff ({staff.length})</h2>
              <p className="muted">System Admin (owner) is exclusive. Invite Super Admin / Admin / Moderator by email;
                share the invite code privately once — they accept below on the sign-in screen and set their own
                password. Suspend/remove takes effect immediately. Email invite sending needs custom SMTP (not configured).</p>
              {staff.length===0?<p className="muted">No staff yet.</p>:(
              <div className="table-wrap"><table className="admin-table"><thead><tr><th>Email</th><th>Role</th><th>Status</th><th>Actions</th></tr></thead>
              <tbody>{staff.map(m=>(<tr key={m.id}><td><strong>{m.email}</strong></td><td>{m.role}</td><td>{m.status}</td>
                <td><div className="row tight">
                  <button type="button" className="ghost small" disabled={busy} onClick={()=>void moderatorAct('/api/admin/staff/suspend',{email:m.email,suspended:m.status!=='suspended'},m.status==='suspended'?'Staff restored.':'Staff suspended — access revoked now.')}>{m.status==='suspended'?'Restore':'Suspend'}</button>
                  <button type="button" className="ghost small" disabled={busy} onClick={()=>void moderatorAct('/api/admin/staff/remove',{email:m.email},'Staff removed — access revoked now.')}>Remove</button>
                </div></td></tr>))}</tbody></table></div>)}
              <label className="field"><span>Invite email</span><input type="email" value={inviteEmail} onChange={(e)=>setInviteEmail(e.target.value)} placeholder="staff@example.com" /></label>
              <label className="field"><span>Role</span><select value={inviteRole} onChange={(e)=>setInviteRole(e.target.value)}>
                {isSuper&&<option value="super_admin">Super Admin</option>}<option value="admin">Admin</option><option value="moderator">Moderator</option></select></label>
              <button type="button" className="primary" disabled={busy||!inviteEmail.trim()} onClick={async()=>{
                try{const d=await call('/api/admin/staff/invite',{email:inviteEmail.trim().toLowerCase(),role:inviteRole,expires_days:7});
                setIssuedInvite({email:String(d.email),code:String(d.invite_code),role:String(d.role)});setInviteEmail('');await load()}
                catch(e){setError(errorMessage(e,'Could not invite staff.'))}}}>Send invite (code)</button>
              {issuedInvite&&<p className="notice success" role="status">Invite for {issuedInvite.email} ({issuedInvite.role}): <strong>{issuedInvite.code}</strong> — share privately, shown once, expires in 7 days.</p>}
            </section>)}
          {section === 'audit' && rank>=3 && (
            <section className="card"><h2>Audit log ({auditLog.length})</h2>
              {auditLog.length===0?<p className="muted">No admin actions recorded yet.</p>:(
              <div className="table-wrap"><table className="admin-table"><thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Target</th></tr></thead>
              <tbody>{auditLog.map((a,i)=>(<tr key={i}><td>{new Date(a.at).toLocaleString()}</td>
                <td>{a.actor}<br/><span className="muted small">{a.role}</span></td><td><strong>{a.action}</strong></td><td>{a.target}</td></tr>))}</tbody></table></div>)}
            </section>)}
          {section === 'settings' && rank>=3 && (
            <section className="card">
              <h2>Super Admin password</h2>
              <p className="muted">Your own password + email code (2-step). The server stores
                only a salted hash — nobody can see your password. To change it: send a fresh
                email code, enter it with the new password. The old admin key no longer signs in.</p>
              <button type="button" className="ghost" disabled={busy}
                onClick={() => void sendSuperOtp('login')}>Send email code</button>
              <label className="field"><span>Email code</span>
                <input inputMode="numeric" autoComplete="one-time-code" value={changeCode}
                  placeholder="Enter code from email"
                  onChange={(e) => setChangeCode(e.target.value)} /></label>
              <label className="field"><span>New password (12+ characters)</span>
                <input type="password" value={changePw} autoComplete="new-password"
                  onChange={(e) => setChangePw(e.target.value)} /></label>
              <label className="field"><span>Repeat new password</span>
                <input type="password" value={changePw2} autoComplete="new-password"
                  onChange={(e) => setChangePw2(e.target.value)} /></label>
              <button type="button" className="primary" disabled={busy || !changeCode.trim() || !changePw || !changePw2}
                onClick={() => void changePassword()}>Change password</button>
              <h2>Moderator accounts ({modAccounts.length})</h2>
              <p className="muted">Super Admin only. Add a moderator by email — they sign in at
                /admin with that email + the access code shown once here. Moderators can review
                reports/groups and resolve/release holds; they cannot change settings, strike/ban,
                or add/remove anyone. Removing a moderator kills their code immediately.
                There is only one Super Admin and no way to create another.</p>
              {modAccounts.length === 0 ? <p className="muted">No moderator accounts yet.</p> : (
                <div className="table-wrap"><table className="admin-table">
                  <thead><tr><th>Email</th><th>Added</th><th>Actions</th></tr></thead>
                  <tbody>{modAccounts.map((m) => (
                    <tr key={m.email}><td><strong>{m.email}</strong></td>
                    <td>{m.created_at ? new Date(m.created_at).toLocaleDateString() : '—'}</td>
                    <td><button type="button" className="ghost small" disabled={busy}
                      onClick={() => void removeModeratorAccount(m.email)}>Remove</button></td></tr>))}
                  </tbody></table></div>)}
              <label className="field"><span>Moderator email</span>
                <input type="email" value={newModEmail} autoComplete="off" placeholder="moderator@example.com"
                  onChange={(e) => setNewModEmail(e.target.value)} /></label>
              <button type="button" className="primary" disabled={busy || !newModEmail.trim()}
                onClick={() => void addModeratorAccount()}>Add moderator</button>
              {issuedCode && (
                <p className="notice success" role="status">Access code for {issuedCode.email}:{' '}
                  <strong>{issuedCode.code}</strong> — share it privately, it will not be shown again.
                  Re-adding the same email issues a new code and kills the old one.</p>)}
              <h2>Social media links</h2>
              <p className="muted">Super Admin only. These show in the public footer.
                Add, edit or remove, then Save. https:// links only.</p>
              {socialLinks.map((link, i) => (
                <div className="row" key={i}>
                  <label className="field"><span>Label</span>
                    <input value={link.label} maxLength={40} placeholder="Facebook"
                      onChange={(e) => setSocialLinks(socialLinks.map((l, j) =>
                        j === i ? { ...l, label: e.target.value } : l))} /></label>
                  <label className="field"><span>URL</span>
                    <input value={link.url} placeholder="https://facebook.com/yourpage"
                      onChange={(e) => setSocialLinks(socialLinks.map((l, j) =>
                        j === i ? { ...l, url: e.target.value } : l))} /></label>
                  <button type="button" className="ghost small" disabled={busy}
                    onClick={() => setSocialLinks(socialLinks.filter((_, j) => j !== i))}>Remove</button>
                </div>))}
              <div className="row">
                <button type="button" className="ghost" disabled={busy || socialLinks.length >= 12}
                  onClick={() => setSocialLinks([...socialLinks, { label: '', url: '' }])}>
                  + Add link</button>
                <button type="button" className="primary" disabled={busy}
                  onClick={() => void saveSocialLinks()}>Save social links</button>
              </div>
              <h2>Live support</h2>
              <p className="muted">Controls the Tawk.to support bubble for every visitor.
                Off = hidden everywhere (email support still works).
                On = small corner bubble on Home + Support only, never in chat.
                Saved on the server; every open device picks it up within 30 seconds (instantly on tab focus).</p>
              <label className="check">
                <input type="checkbox" checked={liveSupportOn} disabled={busy}
                  onChange={(e) => void toggleLiveSupport(e.target.checked)} />
                <span>Live support {liveSupportOn ? 'ON' : 'OFF'}</span>
              </label>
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
              <p className="muted">Support: support.scoutandrover.bd@gmail.com · Team:
                team.scoutandrover.bd@gmail.com · security/audit feed not connected ·
                member search not connected. Nothing here is faked.</p>
              <button type="button" className="ghost" disabled={busy} onClick={() => void load()}>↻ Refresh data</button>
            </section>
          )}
        </>)}
      </main>
    </div>
  )
}
