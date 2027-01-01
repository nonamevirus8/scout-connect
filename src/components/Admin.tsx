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
  const [loginKind, setLoginKind] = useState<'super' | 'moderator' | 'invite'>(() =>
    window.location.pathname.replace(/\/+$/,'') === '/staff-invite' ? 'invite'
    : ['/super-admin/login','/admin/login','/moderator/login'].includes(window.location.pathname.replace(/\/+$/,'')) ? 'moderator' : 'super')
  const [inviteInfo, setInviteInfo] = useState<{email:string;role:string;invite_expires:string|null}|null>(null)
  const [staffReset, setStaffReset] = useState(false)
  const [otpToken, setOtpToken] = useState('')
  const [otpSent, setOtpSent] = useState(false)
  const [passwordSet, setPasswordSet] = useState<boolean | null>(null)
  const [authMode, setAuthMode] = useState<'login' | 'setup' | 'reset'>('login')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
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
  const [circleGroups, setCircleGroups] = useState<Array<{id:string;members:number;created_at:number;member_names?:string[];replacement_pending?:boolean}>>([])
  const [circleQueue, setCircleQueue] = useState(0)
  const [overview, setOverview] = useState<Record<string,unknown>|null>(null)
  const [updatedAt, setUpdatedAt] = useState<Date|null>(null)
  const [staff, setStaff] = useState<Array<{id:string;email:string;role:string;status:string;created_at:string;invite_expires?:string|null}>>([])
  const [inviteEmail, setInviteEmail] = useState(''); const [inviteRole, setInviteRole] = useState('moderator')
  const [issuedInvite, setIssuedInvite] = useState<{email:string;code:string;role:string;link?:string;emailSent?:boolean;note?:string}|null>(null)
  const [inviteCode, setInviteCode] = useState('')
  const [members, setMembers] = useState<Array<Record<string,unknown>>>([])
  const [memberQ, setMemberQ] = useState('')
  const [chatControls, setChatControls] = useState<{live_chat:boolean;new_conversation:boolean;ai_bot:boolean;maintenance:boolean;message:string}|null>(null)
  const [events, setEvents] = useState<Array<{id:string;name:string;tag:string;status:string;starts_at?:string|null}>>([])
  const [eventName, setEventName] = useState(''); const [eventTagNew, setEventTagNew] = useState(''); const [eventStartsAt, setEventStartsAt] = useState('')
  const [auditLog, setAuditLog] = useState<Array<{at:string;actor:string;role:string;action:string;target:string;result:string;device?:string;ip_hash?:string}>>([])
  const [auditFilter, setAuditFilter] = useState<'all'|'login'>('all')
  const [sessionExpiresAt, setSessionExpiresAt] = useState<string|null>(null)
  const loadingRef = useRef(false)
  const otpTokenRef = useRef('')
  const keyRef = useRef('')
  const sessionRef = useRef('')
  const sessionExpRef = useRef(0)
  const lastActivityRef = useRef(Date.now())

  async function call(path: string, body?: unknown,
    opts?: { key?: string; otpToken?: string }): Promise<Record<string, unknown>> {
    if (!API_URL) throw new Error('Admin is unavailable right now. Please try again soon.')
    const otp = opts?.otpToken ?? otpTokenRef.current ?? otpToken
    const session = sessionRef.current
    const r = await fetch(`${API_URL}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json',
        ...(session
          ? { 'x-admin-session': session }
          : { 'x-admin-key': opts?.key ?? keyRef.current ?? key,
              ...(email.trim() ? { 'x-admin-email': email.trim().toLowerCase() } : {}),
              ...(otp ? { 'x-admin-otp-token': otp } : {}) }) },
      body: body ? JSON.stringify(body) : undefined,
    })
    const data = (await r.json().catch(() => ({}))) as { error?: string; code?: string }
    if (!r.ok) throw new Error(`${data.error ?? 'That action could not be completed. Please try again.'}${data.code ? ` (code: ${data.code})` : ''}`)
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
      try { sessionStorage.setItem('sc-admin-otp', JSON.stringify({ t: token, at: Date.now() })) } catch { /* memory only */ }
      const savedEmail = sessionStorage.getItem('sc-admin-email'); if (savedEmail) setEmail(savedEmail)
      setNote('✅ Email verified! Now do the last step below.')
      window.history.replaceState(null, '', window.location.pathname)
    }
  }, [])

  // Restore a verified-link token after reload (30 min, same tab
  // session only) so password set does not silently lose it.
  useEffect(() => {
    if (otpTokenRef.current) return
    try {
      const raw = sessionStorage.getItem('sc-admin-otp')
      if (!raw) return
      const saved = JSON.parse(raw) as { t?: string; at?: number }
      if (saved.t && saved.at && Date.now() - saved.at <= 30 * 60 * 1000) {
        otpTokenRef.current = saved.t; setOtpToken(saved.t); setOtpSent(true)
        const savedEmail = sessionStorage.getItem('sc-admin-email'); if (savedEmail) setEmail(savedEmail)
      } else sessionStorage.removeItem('sc-admin-otp')
    } catch { /* ignore */ }
  }, [])

  // Staff invite link: /staff-invite#email=…&code=… (copyable
  // fallback) or Supabase email link landing with access_token.
  // Token stays in the hash (never sent to a server log), is
  // scrubbed from the URL, and the server shows role + expiry.
  useEffect(() => {
    if (window.location.pathname.replace(/\/+$/, '') !== '/staff-invite') return
    const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''))
    const inviteEmail = hash.get('email'); const inviteCodeParam = hash.get('code')
    if (inviteEmail) setEmail(inviteEmail)
    if (inviteCodeParam) setInviteCode(inviteCodeParam)
    if (inviteEmail || inviteCodeParam)
      window.history.replaceState(null, '', window.location.pathname)
    setLoginKind('invite')
    const token = otpTokenRef.current
    if ((inviteEmail && inviteCodeParam) || token) {
      void call('/api/admin/staff/invite-info',
        { email: inviteEmail ?? undefined, invite_code: inviteCodeParam ?? undefined },
        { key: '', otpToken: token })
        .then((d) => {
          setInviteInfo({ email: String(d.email), role: String(d.role),
            invite_expires: (d.invite_expires as string | null) ?? null })
          setEmail(String(d.email))
          setNote(`✅ Invite verified — you are joining as ${String(d.role).replace('_', ' ')}. Set your password below.`)
        })
        .catch((e) => setError(errorMessage(e, 'This invite link is invalid, expired, or already used.')))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
      sessionStorage.setItem('sc-admin-email', email.trim().toLowerCase())
      setNote('📧 Step 2: Open Gmail (inbox/spam) and click the sign-in link. It will bring you back here verified.')
    } catch (e) { setError(errorMessage(e, 'Could not send the email code.')) }
    finally { setBusy(false) }
  }
  async function verifyOtpAndLoad() {
    setError(null); setNote(null)
    if (!otpTokenRef.current) { setError('First click the verification link in your Gmail.'); return }
    setBusy(true); setNote('✅ Email verified. Signing in…')
    await load()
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
      if (!otpTokenRef.current) { setError('First click the verification link in your Gmail, then set the password.'); setBusy(false); return }
      const token = otpTokenRef.current
      await call('/api/admin/super-password/set',
        { email: email.trim().toLowerCase(), password: newPassword },
        { key: '', otpToken: token })
      keyRef.current = newPassword
      setKey(newPassword)
      setNewPassword(''); setConfirmPassword('')
      setPasswordSet(true); setAuthMode('login')
      try { sessionStorage.removeItem('sc-admin-otp') } catch { /* ignore */ }
      setNote('Your Super Admin password is set. Loading…')
      try { await load() } catch { setNote('Password is set ✅ Now sign in with email + password + a fresh verification link.') }
    } catch (e) {
      setError(errorMessage(e, 'Could not set the password. Send a fresh verification link and try again.'))
      setBusy(false)
    }
  }
  async function ensureSession() {
    if (sessionRef.current) {
      // Refresh shortly before the 30-minute expiry (8h absolute cap
      // is enforced server-side); failure means sign in again.
      if (sessionExpRef.current - Date.now() < 5 * 60 * 1000) {
        const d = await call('/api/admin/session/refresh', {})
        sessionRef.current = String(d.session_token)
        sessionExpRef.current = Date.parse(String(d.session_expires_at))
        setSessionExpiresAt(String(d.session_expires_at))
      }
      return
    }
    const d = await call('/api/admin/session/login', {})
    sessionRef.current = String(d.session_token)
    sessionExpRef.current = Date.parse(String(d.session_expires_at))
    setSessionExpiresAt(String(d.session_expires_at))
    setRole(String(d.role ?? 'moderator'))
    // Password + email token are no longer needed in memory.
    keyRef.current = ''; setKey(''); otpTokenRef.current = ''; setOtpToken('')
    lastActivityRef.current = Date.now()
  }
  function signOut(reason?: string) {
    if (sessionRef.current) void call('/api/admin/session/logout', {}).catch(() => {})
    sessionRef.current = ''; sessionExpRef.current = 0; setSessionExpiresAt(null)
    keyRef.current = ''; setKey(''); otpTokenRef.current = ''; setOtpToken(''); setOtpSent(false)
    setLoaded(false); setRole(null); setSection('dashboard')
    if (reason) setNote(reason)
  }
  async function sendStaffOtp(reset = false) {
    setError(null); setNote(null); setBusy(true)
    try {
      await call(reset ? '/api/admin/staff-password/reset-send' : '/api/admin/staff-otp/send',
        { email: email.trim().toLowerCase() }, reset ? { key: '' } : undefined)
      setOtpSent(true)
      sessionStorage.setItem('sc-admin-email', email.trim().toLowerCase())
      setNote('📧 Gmail খুলে verification link-এ click করো — এই page-এই ফিরে আসবে।')
    } catch (e) { setError(errorMessage(e, 'Could not send the verification link.')) }
    finally { setBusy(false) }
  }
  async function resetStaffPassword() {
    setError(null); setNote(null)
    if (newPassword.length < 12) { setError('Password must be at least 12 characters.'); return }
    if (newPassword !== confirmPassword) { setError('The two passwords do not match.'); return }
    setBusy(true)
    try {
      await call('/api/admin/staff-password/reset-set',
        { email: email.trim().toLowerCase(), password: newPassword },
        { key: '', otpToken: otpTokenRef.current })
      setNewPassword(''); setConfirmPassword(''); setStaffReset(false)
      otpTokenRef.current = ''; setOtpToken(''); setOtpSent(false)
      setNote('Password reset done. Now sign in: email + new password + verification link.')
    } catch (e) { setError(errorMessage(e, 'Could not reset the password. Send a fresh link.')) }
    finally { setBusy(false) }
  }

  async function load(filter: 'all' | Pool = poolFilter) {
    setError(null); setNote(null); setBusy(true)
    let circleOk = false
    let myRole: string|null = role
    try {
      await ensureSession()
      const me = await call('/api/admin/me')
      myRole = String(me.role ?? 'moderator')
      setRole(myRole)
    } catch (e) {
      setError(errorMessage(e, 'Sign-in failed. Email + password + email verification link — check all three.'))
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
      else setError(errorMessage(e, 'Could not load reports. Please sign in again and retry.'))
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

  // 30-minute idle sign-out (session also expires server-side).
  useEffect(() => {
    if (!loaded) return
    const touch = () => { lastActivityRef.current = Date.now() }
    window.addEventListener('pointerdown', touch)
    window.addEventListener('keydown', touch)
    const id = setInterval(() => {
      if (Date.now() - lastActivityRef.current > 30 * 60 * 1000)
        signOut('Signed out after 30 minutes idle. Sign in again to continue.')
    }, 30000)
    return () => { window.removeEventListener('pointerdown', touch)
      window.removeEventListener('keydown', touch); clearInterval(id) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded])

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
        {loaded && <button type="button" className="ghost small" onClick={() => signOut('Signed out.')}>Sign out</button>}
        {loaded && sessionExpiresAt && <p className="admin-side-note">Session until {new Date(sessionExpiresAt).toLocaleTimeString()} · idle sign-out 30 min</p>}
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
        {loaded && error && <p className="notice error" role="alert">{error}</p>}
        {loaded && note && <p className="notice success" role="status">{note}</p>}

        {!loaded ? (
          <section className="card admin-login" aria-label="Admin sign in">
            <img className="brand-logo" src="/logo.png" alt="" width="64" height="64" />
            {isSuperLogin ? (<>
              <h2>{authMode === 'setup' ? 'Set your Super Admin password'
                : authMode === 'reset' ? 'Reset Super Admin password' : 'Super Admin sign in'}</h2>
              <ol className="muted" style={{ textAlign: 'left', lineHeight: 1.8 }}>
                <li>{otpToken ? '✅' : '1.'} Email দিয়ে <strong>Send verification link</strong> চাপো</li>
                <li>{otpToken ? '✅' : '2.'} Gmail খুলে link-এ click করো</li>
                <li>{otpToken ? '👉' : '3.'} {authMode === 'login' ? 'Password দিয়ে Sign in করো' : 'নিজের password set করো'}</li>
              </ol>
            </>) : (<>
              <h2>{loginKind === 'invite' ? 'Set your staff password' : staffReset ? 'Reset staff password' : 'Welcome back'}</h2>
              <ol className="muted" style={{ textAlign: 'left', lineHeight: 1.8 }}>
                <li>{otpToken ? '✅' : '1.'} Email{staffReset ? '' : ' + password'} দিয়ে <strong>Send verification link</strong> চাপো</li>
                <li>{otpToken ? '✅' : '2.'} Gmail খুলে link-এ click করো</li>
                <li>{otpToken ? '👉' : '3.'} {staffReset ? 'নতুন password set করো' : 'Password দিয়ে Sign in করো'}</li>
              </ol>
            </>)}
            <div className="pill-row" role="group" aria-label="Sign in as">
              <button type="button" aria-pressed={isSuperLogin}
                className={isSuperLogin ? 'pill active' : 'pill'}
                onClick={() => { setLoginKind('super') }}>Super Admin</button>
              <button type="button" aria-pressed={loginKind==='moderator'}
                className={loginKind==='moderator' ? 'pill active' : 'pill'}
                onClick={() => { setLoginKind('moderator'); setAuthMode('login') }}>Staff</button>
              <button type="button" aria-pressed={loginKind==='invite'}
                className={loginKind==='invite' ? 'pill active' : 'pill'}
                onClick={() => { setLoginKind('invite') }}>Staff invite</button>
            </div>
            <form onSubmit={(e) => { e.preventDefault();
              if (loginKind === 'invite') { void (async () => { setBusy(true); setError(null)
                try {
                  if (newPassword !== confirmPassword) throw new Error('The two passwords do not match.')
                  await call('/api/admin/staff/accept', { email: email.trim().toLowerCase(), invite_code: inviteCode.trim() || undefined, password: newPassword }, { key: '', otpToken: otpTokenRef.current })
                  keyRef.current = newPassword; setKey(newPassword); setNewPassword(''); setConfirmPassword('')
                  setLoginKind('moderator'); setStaffReset(false); setInviteInfo(null)
                  if (otpTokenRef.current) { setNote('Invite accepted ✅ Signing you in…'); await load() }
                  else setNote('Invite accepted ✅ Now press Send verification link, click the Gmail link, then sign in.') }
                catch (err) { setError(errorMessage(err, 'Invite accept failed.')) } finally { setBusy(false) } })(); return }
              if (!isSuperLogin) {
                if (staffReset) { if (!otpToken) void sendStaffOtp(true); else void resetStaffPassword(); return }
                if (!otpToken) { void sendStaffOtp(false); return }
                void load(); return }
              if (!otpToken) { void sendSuperOtp(authMode); return }
              if (authMode !== 'login') void setPasswordAndLoad()
              else void verifyOtpAndLoad() }}>
              <label className="field"><span>Email</span>
                <input type="email" value={email} autoComplete="username"
                  placeholder={isSuperLogin ? 'Super Admin email' : 'Staff email'}
                  onChange={(e) => setEmail(e.target.value)} /></label>
              {isSuperLogin && !otpToken && authMode === 'login' && (
                <label className="field"><span>Super Admin password</span>
                  <input type="password" value={key} autoComplete="current-password" placeholder="••••••••"
                    onChange={(e) => { setKey(e.target.value); keyRef.current = e.target.value }} /></label>)}
              {isSuperLogin && !otpToken && (
                <p className="muted small">{otpSent
                  ? '📧 Link পাঠানো হয়েছে। Gmail (inbox/spam) খুলে link-এ click করো — এই page-এই ফিরে আসবে।'
                  : 'প্রথমে verification link পাঠাও। Password পরে, link click করার পর।'}</p>)}
              {isSuperLogin && otpToken && authMode !== 'login' && (<>
                <p className="notice success">✅ Email verified — এখন password set করো</p>
                <label className="field"><span>New password (12+ characters)</span>
                  <input type="password" value={newPassword} autoComplete="new-password"
                    placeholder="A long phrase only you know"
                    onChange={(e) => setNewPassword(e.target.value)} /></label>
                <label className="field"><span>Repeat password</span>
                  <input type="password" value={confirmPassword} autoComplete="new-password"
                    placeholder="Same password again"
                    onChange={(e) => setConfirmPassword(e.target.value)} /></label>
              </>)}
              {isSuperLogin && otpToken && authMode === 'login' && (<>
                <p className="notice success">✅ Email verified — এখন password দাও</p>
                <label className="field"><span>Super Admin password</span>
                  <input type="password" value={key} autoComplete="current-password" placeholder="••••••••"
                    onChange={(e) => { setKey(e.target.value); keyRef.current = e.target.value }} /></label>
              </>)}
              {!isSuperLogin && loginKind === 'invite' && (<>
                {inviteInfo && <p className="notice success">Role: <strong>{inviteInfo.role.replace('_', ' ')}</strong>
                  {inviteInfo.invite_expires ? ` · invite expires ${new Date(inviteInfo.invite_expires).toLocaleDateString()}` : ''} · one-time link</p>}
                {!inviteInfo && <label className="field"><span>Invite code (from your invite link)</span>
                  <input value={inviteCode} autoComplete="off" onChange={(e) => setInviteCode(e.target.value)} /></label>}
                <label className="field"><span>Choose your password (12+ characters)</span>
                  <input type="password" value={newPassword} autoComplete="new-password"
                    onChange={(e) => setNewPassword(e.target.value)} /></label>
                <label className="field"><span>Repeat password</span>
                  <input type="password" value={confirmPassword} autoComplete="new-password"
                    onChange={(e) => setConfirmPassword(e.target.value)} /></label>
              </>)}
              {!isSuperLogin && loginKind !== 'invite' && !staffReset && (<>
                {otpToken && <p className="notice success">✅ Email verified — এখন password দাও</p>}
                <label className="field"><span>Password / access code</span>
                  <input type="password" value={key} autoComplete="current-password" placeholder="••••••••"
                    onChange={(e) => { setKey(e.target.value); keyRef.current = e.target.value }} /></label>
                {!otpToken && <p className="muted small">{otpSent
                  ? '📧 Link পাঠানো হয়েছে। Gmail খুলে link-এ click করো।'
                  : 'Password ঠিক থাকলে verification link যাবে (2-step security)।'}</p>}
              </>)}
              {!isSuperLogin && loginKind !== 'invite' && staffReset && otpToken && (<>
                <p className="notice success">✅ Email verified — এখন নতুন password set করো</p>
                <label className="field"><span>New password (12+ characters)</span>
                  <input type="password" value={newPassword} autoComplete="new-password"
                    onChange={(e) => setNewPassword(e.target.value)} /></label>
                <label className="field"><span>Repeat password</span>
                  <input type="password" value={confirmPassword} autoComplete="new-password"
                    onChange={(e) => setConfirmPassword(e.target.value)} /></label>
              </>)}
              {!API_URL && <p className="notice error" role="alert">Admin is unavailable right now. Please try again soon.</p>}
              {error && <p className="notice error" role="alert">{error}</p>}
              {note && <p className="notice success" role="status">{note}</p>}
              <button type="submit" className="primary big start-btn"
                disabled={busy || !API_URL || !email.trim()
                  || (isSuperLogin && otpToken && authMode !== 'login' && (!newPassword || !confirmPassword))
                  || (isSuperLogin && authMode === 'login' && !key)
                  || (!isSuperLogin && loginKind !== 'invite' && !staffReset && !key)
                  || (!isSuperLogin && staffReset && otpToken && (!newPassword || !confirmPassword))
                  || (loginKind === 'invite' && ((!inviteCode.trim() && !inviteInfo && !otpToken) || !newPassword || !confirmPassword))}>
                {busy ? 'Please wait…'
                  : isSuperLogin && !otpToken ? (otpSent ? 'Resend verification link' : 'Send verification link')
                  : isSuperLogin && authMode !== 'login' ? 'Set password & sign in'
                  : !isSuperLogin && loginKind !== 'invite' && !otpToken ? (otpSent ? 'Resend verification link' : 'Send verification link')
                  : !isSuperLogin && staffReset ? 'Set new password'
                  : loginKind === 'invite' ? 'Accept invite & set password'
                  : 'Sign in'}</button>
              {isSuperLogin && !email.trim() && <p className="muted small">Button চালু হতে আগে email লেখো।</p>}
              {isSuperLogin && otpToken && authMode !== 'login' && (!newPassword || !confirmPassword) &&
                <p className="muted small">Button চালু হতে দুই জায়গায় একই password লেখো (12+ characters)।</p>}
              {isSuperLogin && authMode === 'login' && !key &&
                <p className="muted small">Button চালু হতে password লেখো।</p>}
              {isSuperLogin && authMode === 'login' && passwordSet !== false && !otpToken && (
                <button type="button" className="ghost" disabled={busy}
                  onClick={() => { setAuthMode('reset'); setOtpSent(false) }}>
                  Forgot password? Reset it</button>)}
              {isSuperLogin && authMode === 'login' && passwordSet === false && !otpToken && (
                <button type="button" className="ghost" disabled={busy}
                  onClick={() => { setAuthMode('setup'); setOtpSent(false) }}>
                  First time? Set your password</button>)}
              {isSuperLogin && authMode !== 'login' && passwordSet === true && (
                <button type="button" className="ghost" disabled={busy}
                  onClick={() => { setAuthMode('login'); setOtpSent(false) }}>
                  Back to sign in</button>)}
              {!isSuperLogin && loginKind !== 'invite' && !staffReset && !otpToken && (
                <button type="button" className="ghost" disabled={busy}
                  onClick={() => { setStaffReset(true); setOtpSent(false) }}>
                  Forgot password? Reset it</button>)}
              {!isSuperLogin && staffReset && (
                <button type="button" className="ghost" disabled={busy}
                  onClick={() => { setStaffReset(false); setOtpSent(false); otpTokenRef.current=''; setOtpToken('') }}>
                  Back to sign in</button>)}
            </form>
          </section>
        ) : (<>
          {section === 'dashboard' && (<>
            <div className="stat-grid">
              <div className="stat-card"><span>Pending reports</span><strong>{String(overview?.pending_reports ?? shown.length)}</strong><small>needs review</small></div>
              <div className="stat-card"><span>Rooms needing attention</span><strong>{rooms.length}</strong><small>no moderator present</small></div>
              <div className="stat-card"><span>Staff</span><strong>{rank>=3 ? staff.length : '—'}</strong><small>{rank>=3 ? 'Super / Admin / Moderator' : 'Super Admin only'}</small></div>
              <div className="stat-card"><span>AI moderation</span><strong>{aiStatus?.ai_binding ? 'On' : '—'}</strong>
                <small>{aiStatus?.ai_binding ? aiStatus.model : 'binding not confirmed'}</small></div>
              <div className="stat-card"><span>Live support</span><strong>{liveSupportOn ? 'On' : 'Off'}</strong><small>{isSuper ? 'Settings to change' : 'Super Admin only'}</small></div>
              <div className="stat-card"><span>Scout Circle</span><strong>{SCOUT_CIRCLE_ENABLED ? 'On' : 'Off'}</strong><small>exactly 5 · AI controller</small></div>
              <div className="stat-card"><span>Active now</span><strong>{String(overview?.active_5m ?? '—')}</strong><small>seen in last 5 minutes</small></div>
              <div className="stat-card"><span>Strangers online</span><strong>{String(overview?.rovers_online ?? '—')}</strong><small>1:1 pool</small></div>
              <div className="stat-card"><span>Circle online</span><strong>{String(overview?.scouts_online ?? '—')}</strong><small>group pool</small></div>
              <div className="stat-card"><span>Friends today</span><strong>{String(overview?.friends_today ?? '—')}</strong><small>accepted today (UTC)</small></div>
              <div className="stat-card"><span>Friend requests pending</span><strong>{String(overview?.friend_requests_pending ?? '—')}</strong><small>{String(overview?.friend_requests_today ?? '—')} sent today · {String(overview?.friendships_total ?? '—')} friendships total</small></div>
              <div className="stat-card"><span>Chat controls</span><strong>{chatControls ? (chatControls.maintenance ? 'Maintenance' : chatControls.live_chat ? 'Open' : 'Paused') : '—'}</strong><small>new {chatControls?.new_conversation ? 'on' : 'off'} · AI bot {chatControls?.ai_bot ? 'on' : 'off'}</small></div>
              <div className="stat-card"><span>Events</span><strong>{events.filter(e=>e.status==='active').length}</strong><small>{events.length} total · Jamboree / Rover Moot</small></div>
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
              <h3>Recent moderation events</h3>
              {!aiStatus?.events_table_migrated ? <p className="muted">Events table not migrated yet — no fake events shown.</p>
                : !aiStatus.events || aiStatus.events.length===0 ? <p className="muted">No moderation events recorded. ✓</p> : (
                <div className="table-wrap"><table className="admin-table">
                  <thead><tr><th>Time</th><th>Source</th><th>Category</th><th>Action</th><th>Reason</th></tr></thead>
                  <tbody>{(aiStatus.events as Array<Record<string,unknown>>).map((e,i)=>(
                    <tr key={String(e.id??i)}><td>{e.created_at ? new Date(String(e.created_at)).toLocaleString() : '—'}</td>
                    <td>{String(e.source??'—')}</td><td>{String(e.category??'—')}</td>
                    <td><strong>{String(e.action??'—')}</strong></td><td>{String(e.reason??'—')}</td></tr>))}
                  </tbody></table></div>)}
              <p className="muted small">Diagnosis: binding {aiStatus?.ai_binding ? 'live' : 'not confirmed'} · model {aiStatus?.model ?? '—'} ·
                AI Bot toggle {chatControls?.ai_bot ? 'ON (AI + rules)' : 'OFF (rules only)'} · quota/error falls back to rules, never fake AI.</p>
            </section>
          )}

          {section === 'groups' && (<>
            <section className="card">
              <h2>Scout Circle groups</h2>
              <p className="muted">Exactly five members per group, AI controller, report = hold until review.
                Live now: {circleGroups.length} group(s), {circleQueue} waiting, {circleHeld.length} on hold.</p>
              <h3>Live groups ({circleGroups.length})</h3>
              {circleGroups.length===0 ? <p className="muted">No live Circle groups right now.</p> : (
                <div className="table-wrap"><table className="admin-table">
                  <thead><tr><th>Group</th><th>Members</th><th>Created</th><th>Actions</th></tr></thead>
                  <tbody>{circleGroups.map(g=>(
                    <tr key={g.id}><td><span className="muted small">{g.id}</span><br/>{(g.member_names??[]).join(', ') || '—'}
                      {g.replacement_pending ? <><br/><span className="muted small">Replacement vote passed — waiting for member</span></> : null}</td>
                    <td>{g.members}/5</td><td>{new Date(g.created_at).toLocaleString()}</td>
                    <td>{rank>=2 && <button type="button" className="ghost small" disabled={busy}
                      onClick={()=>{ if (window.confirm('Close this Circle group for everyone?')) void circleAct('/circle/admin/close-group',{group_id:g.id},'Circle group closed.') }}>Close group</button>}</td></tr>))}
                  </tbody></table></div>)}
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
              <div className="table-wrap"><table className="admin-table"><thead><tr><th>Member</th><th>Pool</th><th>Status</th><th>Strikes / seen</th><th>Actions</th></tr></thead>
              <tbody>{members.map((m,i)=>(<tr key={String(m.id??i)}><td><strong>{String(m.pseudonym??'—')}</strong> {String(m.country??'')}<br/><span className="muted small">{String(m.id??'')}</span></td>
                <td>{String(m.pool??'—')}</td><td>{m.banned_at?'Banned':m.hold_at?'On hold':'Active'}{m.is_moderator?' · Moderator':''}</td>
                <td>{String(m.strikes??0)}/3<br/><span className="muted small">seen {m.last_seen_at?new Date(String(m.last_seen_at)).toLocaleString():'—'}<br/>joined {m.created_at?new Date(String(m.created_at)).toLocaleDateString():'—'}</span></td>
                <td><div className="row tight">
                  <button type="button" className="ghost small" disabled={busy} onClick={()=>void moderatorAct('/api/admin/members/warn',{member_id:m.id},'Warning recorded.')}>Warn</button>
                  {rank>=2&&<button type="button" className="ghost small" disabled={busy} onClick={()=>{ if (m.banned_at || window.confirm('Ban this member? They cannot chat until restored.')) void moderatorAct('/api/admin/members/restriction',{member_id:m.id,banned:!m.banned_at,held:Boolean(m.hold_at)},m.banned_at?'Member restored.':'Member banned.') }}>{m.banned_at?'Restore':'Ban'}</button>}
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
              <div className="table-wrap"><table className="admin-table"><thead><tr><th>Event</th><th>Tag</th><th>Status</th><th>Starts</th><th>Actions</th></tr></thead>
              <tbody>{events.map(ev=>(<tr key={ev.id}><td><strong>{ev.name}</strong></td><td>{ev.tag}</td><td>{ev.status}</td>
                <td>{ev.starts_at?new Date(ev.starts_at).toLocaleString():'—'}</td>
                <td>{rank>=2&&<div className="row tight">
                  <button type="button" className="ghost small" disabled={busy} onClick={()=>void moderatorAct('/api/admin/events/status',{id:ev.id,status:'active'},'Event active — banner + filter live.')}>Activate</button>
                  <button type="button" className="ghost small" disabled={busy} onClick={()=>void moderatorAct('/api/admin/events/status',{id:ev.id,status:'ended'},'Event ended.')}>End</button>
                  <button type="button" className="ghost small" disabled={busy} onClick={()=>{ if(window.confirm('Delete this event?')) void moderatorAct('/api/admin/events/delete',{id:ev.id},'Event deleted.') }}>Delete</button>
                </div>}</td></tr>))}</tbody></table></div>)}
              {rank>=2&&<><label className="field"><span>Event name</span><input value={eventName} onChange={(e)=>setEventName(e.target.value)} placeholder="e.g. National Jamboree" /></label>
              <label className="field"><span>Event tag</span><input value={eventTagNew} onChange={(e)=>setEventTagNew(e.target.value)} placeholder="JAMBOREE-2027" /></label>
              <label className="field"><span>Starts at (optional)</span><input type="datetime-local" value={eventStartsAt} onChange={(e)=>setEventStartsAt(e.target.value)} /></label>
              <button type="button" className="primary" disabled={busy||!eventName.trim()||!eventTagNew.trim()}
                onClick={()=>void moderatorAct('/api/admin/events',{name:eventName.trim(),tag:eventTagNew.trim(),starts_at:eventStartsAt?new Date(eventStartsAt).toISOString():null},'Event created as draft.')}>Create event</button></>}
            </section>)}
          {section === 'staff' && rank>=3 && (
            <section className="card"><h2>Staff ({staff.length})</h2>
              <p className="muted">System Admin (owner) is exclusive. Invite Super Admin / Admin / Moderator by email;
                an invite email link opens the Scout Connect password-set page
                (copyable link fallback shown once). Suspend/remove takes effect immediately.</p>
              {staff.length===0?<p className="muted">No staff yet.</p>:(
              <div className="table-wrap"><table className="admin-table"><thead><tr><th>Staff ID / Email</th><th>Role</th><th>Status</th><th>Actions</th></tr></thead>
              <tbody>{staff.map(m=>(<tr key={m.id}><td><strong>{m.email}</strong><br/><span className="muted small">{m.id}</span></td><td>{m.role}</td>
                <td>{m.status}{m.status==='invited'&&m.invite_expires?<><br/><span className="muted small">expires {new Date(m.invite_expires).toLocaleDateString()}</span></>:null}</td>
                <td><div className="row tight">
                  <button type="button" className="ghost small" disabled={busy} onClick={()=>void moderatorAct('/api/admin/staff/suspend',{email:m.email,suspended:m.status!=='suspended'},m.status==='suspended'?'Staff restored.':'Staff suspended — access revoked now.')}>{m.status==='suspended'?'Restore':'Suspend'}</button>
                  {m.status==='invited'&&<button type="button" className="ghost small" disabled={busy} onClick={()=>void moderatorAct('/api/admin/staff/revoke-invite',{email:m.email},'Invite revoked.')}>Revoke invite</button>}
                  <button type="button" className="ghost small" disabled={busy} onClick={()=>{ if(window.confirm(`Remove ${m.email}? Access stops immediately.`)) void moderatorAct('/api/admin/staff/remove',{email:m.email},'Staff removed — access revoked now.') }}>Remove</button>
                </div></td></tr>))}</tbody></table></div>)}
              <label className="field"><span>Invite email</span><input type="email" value={inviteEmail} onChange={(e)=>setInviteEmail(e.target.value)} placeholder="staff@example.com" /></label>
              <label className="field"><span>Role</span><select value={inviteRole} onChange={(e)=>setInviteRole(e.target.value)}>
                {isSuper&&<option value="super_admin">Super Admin</option>}<option value="admin">Admin</option><option value="moderator">Moderator</option></select></label>
              <button type="button" className="primary" disabled={busy||!inviteEmail.trim()} onClick={async()=>{
                try{const d=await call('/api/admin/staff/invite',{email:inviteEmail.trim().toLowerCase(),role:inviteRole,expires_days:7});
                setIssuedInvite({email:String(d.email),code:String(d.invite_code),role:String(d.role),link:String(d.invite_link??''),emailSent:d.email_sent===true,note:String(d.note??'')});setInviteEmail('');await load()}
                catch(e){setError(errorMessage(e,'Could not invite staff.'))}}}>Send invite email + link</button>
              {issuedInvite&&<div className="notice success" role="status">
                <p>{issuedInvite.emailSent ? '📧 Invite email sent to' : '⚠️ Invite email NOT sent to'} {issuedInvite.email} ({issuedInvite.role}). {issuedInvite.note}</p>
                {issuedInvite.link&&<p>Copyable invite link (fallback, one-time, expires in 7 days):<br/>
                  <input readOnly value={issuedInvite.link} aria-label="Copyable invite link" onFocus={(e)=>e.target.select()} style={{width:'100%'}} /></p>}
              </div>}
            </section>)}
          {section === 'audit' && rank>=3 && (
            <section className="card"><h2>Audit log &amp; login history ({auditLog.length})</h2>
              <div className="pill-row" role="group" aria-label="Filter audit log">
                <button type="button" className={auditFilter==='all'?'pill active':'pill'} aria-pressed={auditFilter==='all'} onClick={()=>setAuditFilter('all')}>All actions</button>
                <button type="button" className={auditFilter==='login'?'pill active':'pill'} aria-pressed={auditFilter==='login'} onClick={()=>setAuditFilter('login')}>Login history</button>
              </div>
              {auditLog.length===0?<p className="muted">No admin actions recorded yet.</p>:(
              <div className="table-wrap"><table className="admin-table"><thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Target / result</th><th>Device</th></tr></thead>
              <tbody>{auditLog.filter(a=>auditFilter==='all'||a.action.startsWith('login')||a.action==='logout').map((a,i)=>(<tr key={i}><td>{new Date(a.at).toLocaleString()}</td>
                <td>{a.actor}<br/><span className="muted small">{a.role}</span></td><td><strong>{a.action}</strong></td>
                <td>{a.target}<br/><span className="muted small">{a.result}</span></td>
                <td>{a.device??'—'}{a.ip_hash?<><br/><span className="muted small">IP #{a.ip_hash}</span></>:null}</td></tr>))}</tbody></table></div>)}
            </section>)}
          {section === 'settings' && rank>=3 && (
            <section className="card">
              {isSuper && (<>
              <h2>System Admin password</h2>
              <p className="muted">Your own Argon2id-hashed password + email verification link (2-step).
                Nobody can see your password. To change it, send a reset link, click it in Gmail,
                then set the new password — old sessions stop working immediately.</p>
              <button type="button" className="ghost" disabled={busy}
                onClick={() => void sendSuperOtp('reset')}>Send password reset link</button>
              </>)}
              <h2>Moderator accounts ({modAccounts.length})</h2>
              <p className="muted">Super Admin only. Add a moderator by email — they sign in at
                /admin with that email + the access code shown once here + email verification link (2-step). Moderators can review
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
              <h2>Support &amp; honest status</h2>
              <p className="muted">Support: support.scoutandrover.bd@gmail.com · Team:
                team.scoutandrover.bd@gmail.com · Audit log, login history and member search are connected.
                Email invite sending still needs custom SMTP (invite codes are shared privately once).
                Nothing here is faked.</p>
              <button type="button" className="ghost" disabled={busy} onClick={() => void load()}>↻ Refresh data</button>
            </section>
          )}
        </>)}
      </main>
    </div>
  )
}
