import { useCallback, useEffect, useState } from 'react'
import RoverChat from './components/RoverChat'
import ScoutRoom from './components/ScoutRoom'
import { Button, Card, Checkbox, EmptyState, Footer, Header, Notice, ParticipantRow } from './components/ui'
import { getDeviceToken } from './lib/deviceToken'
import { ensureRealtimeAuth } from './lib/realtimeAuth'
import { AI_MODERATION_ENABLED, SAFEGUARDING_GATE_PASSED, SCOUT_CIRCLE_ENABLED, SUPPORT_PLACEHOLDER } from './lib/flags'
import {
  backendConnected, errorMessage, firstRow, parseMatch, parseMember,
  parsePublicStats, supabase,
  type Friend, type LeaderRow, type MatchInfo, type Member, type PublicStats, type Streak,
} from './lib/supabase'

/* Scout Connect 2.0.
 * Entry (user direction 2026-12-31): no name / unit code / invite code
 * fields. Pseudonym is auto-generated; the form only asks country +
 * age/guardian confirmation + guidelines. Rover uses the existing
 * ensure_direct_member() RPC (age-confirmed direct entry). The server
 * invite architecture (ensure_member) is preserved but unused by the UI.
 * Scout Circle: exactly five per group, AI-controlled, and stays gated
 * until the safeguarding gate passes. Pools never cross (DB RLS/RPC).
 * Production unchanged; staging preview only. */

const PROFILE_KEY = 'scout-connect.profile'
const THEME_KEY = 'scout-connect.theme'
const COUNTRIES: Array<[string, string]> = [
  ['BD', 'Bangladesh'], ['IN', 'India'], ['PK', 'Pakistan'], ['NP', 'Nepal'],
  ['LK', 'Sri Lanka'], ['GB', 'United Kingdom'], ['US', 'United States'],
  ['AU', 'Australia'], ['CA', 'Canada'], ['MY', 'Malaysia'], ['ID', 'Indonesia'],
  ['PH', 'Philippines'], ['KE', 'Kenya'], ['NG', 'Nigeria'], ['EG', 'Egypt'],
  ['AE', 'UAE'], ['SA', 'Saudi Arabia'], ['DE', 'Germany'], ['FR', 'France'],
  ['JP', 'Japan'], ['KR', 'South Korea'], ['BR', 'Brazil'], ['MX', 'Mexico'],
]

interface SavedProfile { id?: string; pseudonym: string; country: string; unit_code: string | null }
function loadProfile(): SavedProfile | null {
  try {
    const p = JSON.parse(localStorage.getItem(PROFILE_KEY) ?? 'null') as SavedProfile | null
    return p?.pseudonym ? p : null
  } catch { return null }
}

/** Anonymous display name, generated for the member — never typed in. */
function autoPseudonym(): string {
  const first = ['River', 'Forest', 'Trail', 'Camp', 'Summit', 'Ember', 'Willow', 'Stone', 'Cloud', 'Maple']
  const second = ['Fox', 'Owl', 'Bear', 'Wolf', 'Hawk', 'Deer', 'Lynx', 'Crane', 'Badger', 'Finch']
  const pick = (a: string[]) => a[Math.floor(Math.random() * a.length)]
  return `${pick(first)}${pick(second)}${Math.floor(100 + Math.random() * 900)}`
}

function useRoute() {
  const [path, setPath] = useState(() => window.location.pathname.replace(/\/+$/, '') || '/')
  useEffect(() => {
    const onPop = () => setPath(window.location.pathname.replace(/\/+$/, '') || '/')
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  const navigate = useCallback((p: string) => {
    window.history.pushState(null, '', p)
    setPath(p.replace(/\/+$/, '') || '/')
    window.scrollTo(0, 0)
  }, [])
  return { path, navigate }
}

const PAGES: Record<string, { title: string; body: React.ReactNode }> = {
  '/how-it-works': { title: 'How It Works', body: <>
    <div className="steps">
      <Card><h3>1. Pick your country</h3><p>Rovers (18–25) join anonymously — no name, no code to type. There is no public profile.</p></Card>
      <Card><h3>2. Confirm &amp; accept</h3><p>Confirm you are 18+ and accept the Community Guidelines. An anonymous pseudonym is generated for you automatically.</p></Card>
      <Card><h3>3. Chat anonymously</h3><p>Timed 1:1 chats with another Rover. Report, block or end at any time. Messages are never stored.</p></Card>
    </div>
    <Notice>Scout Circle: exactly five members per group, private group conversation, no 1:1 chat and no DMs. AI moderation (rules + Workers AI) checks messages before sending; Circle stays gated until safeguarding review passes.</Notice>
  </> },
  '/safety': { title: 'Safety', body: <>
    <p><strong>Anonymous, age-separated.</strong> Rovers only ever meet Rovers. No district-based matching, no public profiles.</p>
    <p><strong>Pseudonyms only.</strong> Never share your real name, birthdate, school, address, photos or contact details, and never move a conversation to another app.</p>
    <p><strong>Report / Block / End</strong> are in every chat. In Scout Circle a report puts the reported member on temporary hold (cannot chat) until admin review. Reports are reviewed by a person; confirmed violations earn strikes and repeat offenders are restricted or banned.</p>
    <p><strong>No fake people.</strong> Counters and matches are real or shown as unavailable.</p>
    <p>If you ever feel unsafe, leave and tell your leader, guardian, or local emergency services.</p>
  </> },
  '/guidelines': { title: 'Community Guidelines', body: <>
    <ul>
      <li>Be kind. No harassment, hate, threats or sexual content.</li>
      <li>Stay anonymous: no personal details, photos, or off-platform contact.</li>
      <li>No spam, advertising, or impersonation.</li>
      <li>Respect a block or an ended chat — do not try to re-contact.</li>
      <li>Report behaviour that breaks these rules.</li>
    </ul>
    <p>In Scout Circle, being reported puts you on temporary hold — you cannot chat until an admin reviews the report. Breaking the guidelines can also lead to strikes, restriction, or a ban.</p>
  </> },
  '/privacy': { title: 'Privacy', body: <>
    <p><strong>Stored:</strong> auto-generated pseudonym, country, pool, a random device token in your browser, reports/strikes, streaks and friend links.</p>
    <p><strong>Never collected:</strong> real name, birthdate, email, phone or contact details. No accounts, no passwords, no public profiles.</p>
    <p><strong>Chat messages are not stored</strong> on our servers; they exist only during the live conversation.</p>
    <p><strong>Deletion:</strong> support contact is not yet published ({SUPPORT_PLACEHOLDER}). Clearing browser storage removes your device token from this device.</p>
  </> },
  '/terms': { title: 'Terms', body: <>
    <p>Scout Connect is an anonymous community chat for Rovers aged 18–25 who confirm their age. Scout Circle is five-member group rooms only, gated until safeguarding review passes.</p>
    <p>By entering you confirm your age, accept the Community Guidelines, and agree to stay anonymous. We may restrict or ban members who break the rules.</p>
    <p>The service is provided as-is during pilot. Support contact: {SUPPORT_PLACEHOLDER} (not yet published).</p>
  </> },
  '/contact': { title: 'Contact', body: <>
    <Notice kind="info"><strong>Support contact is not yet available.</strong> {SUPPORT_PLACEHOLDER} — a real support address is required before public pilot, and none has been published yet. Nothing is sent from this page.</Notice>
    <p>For urgent safety concerns, contact your leader, guardian, or local emergency services.</p>
  </> },
  '/status': { title: 'Status', body: <>
    <p>Live service status is not published yet, so we show no uptime figure rather than invent one.</p>
    <p>Backend configured in this build: <strong>{backendConnected ? 'yes' : 'no'}</strong>. Scout Circle: <strong>gated</strong> — exactly five per group; AI moderation integrated (staging deploy pending); safeguarding gate not passed.</p>
  </> },
}

export default function App() {
  const { path, navigate } = useRoute()
  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light')
  const [stats, setStats] = useState<PublicStats>({ friendsMadeToday: null, scoutsOnline: null })
  const [member, setMember] = useState<Member | null>(null)
  const [savedProfile, setSavedProfile] = useState<SavedProfile | null>(() => loadProfile())
  const [friendMatch, setFriendMatch] = useState<MatchInfo | null>(null)
  const [friends, setFriends] = useState<Friend[]>([])
  const [streak, setStreak] = useState<Streak | null>(null)
  const [leaderboard, setLeaderboard] = useState<LeaderRow[]>([])
  const [jamboree, setJamboree] = useState<{ on: boolean; tag: string | null }>({ on: false, tag: null })
  const [inLobby, setInLobby] = useState(false)
  const [inScoutRoom, setInScoutRoom] = useState(false)
  const [inModeratorRoom, setInModeratorRoom] = useState(false)

  // Entry form state — country + confirmations only. The pseudonym is
  // auto-generated (kept stable for a returning device via saved profile).
  const [pseudonym] = useState(() => savedProfile?.pseudonym ?? autoPseudonym())
  const [country, setCountry] = useState(savedProfile?.country ?? '')
  const [ageConfirmed, setAgeConfirmed] = useState(false)
  const [guidelines, setGuidelines] = useState(false)
  const [entryError, setEntryError] = useState<string | null>(null)
  const [verifying, setVerifying] = useState(false)

  useEffect(() => { getDeviceToken() }, [])
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try { localStorage.setItem(THEME_KEY, theme) } catch { /* ignore */ }
  }, [theme])
  const toggleTheme = () => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))

  const loadHome = useCallback(async () => {
    if (!supabase) return
    const [statsRes, cfgRes, boardRes] = await Promise.all([
      supabase.rpc('public_stats'),
      supabase.from('app_config').select('jamboree_mode,event_tag').eq('id', true).maybeSingle(),
      supabase.rpc('unit_leaderboard'),
    ])
    if (!statsRes.error) setStats(parsePublicStats(statsRes.data))
    if (cfgRes.data) {
      const c = cfgRes.data as { jamboree_mode: boolean; event_tag: string | null }
      setJamboree({ on: Boolean(c.jamboree_mode), tag: c.event_tag ?? null })
    }
    if (!boardRes.error && Array.isArray(boardRes.data)) {
      setLeaderboard((boardRes.data as LeaderRow[]).slice(0, 10))
    }
    if (member?.pool === 'rover') {
      const [stk, fr, rooms] = await Promise.all([
        supabase.rpc('my_streak'), supabase.rpc('list_friends'), supabase.rpc('list_friend_rooms'),
      ])
      const s = firstRow(stk.data)
      if (s) setStreak({
        current_streak: typeof s.current_streak === 'number' ? s.current_streak : 0,
        countries_matched: Array.isArray(s.countries_matched) ? (s.countries_matched as string[]) : [],
        last_active_date: typeof s.last_active_date === 'string' ? s.last_active_date : null,
      })
      const byId = new Map<string, Friend>()
      for (const list of [fr.data, rooms.data]) {
        if (Array.isArray(list)) for (const r of list as Array<Record<string, unknown>>) {
          const m = parseMatch(r)
          if (m) byId.set(m.matchId, { match_id: m.matchId, partner_pseudonym: m.partnerPseudonym, partner_country: m.partnerCountry, started_at: m.startedAt })
        }
      }
      setFriends([...byId.values()])
    }
  }, [member])
  useEffect(() => { if (path === '/') void loadHome() }, [path, loadHome])

  async function enterDirect(e: React.FormEvent, pool: 'rover' | 'scout' = 'rover') {
    e.preventDefault()
    setEntryError(null)
    if (!country) { setEntryError('Choose your country.'); return }
    if (!ageConfirmed) { setEntryError(pool === 'rover' ? 'Rovers must confirm they are 18 or older.' : 'Please confirm your leader/guardian knows you are joining.'); return }
    if (!guidelines) { setEntryError('Please accept the Community Guidelines.'); return }
    if (pool === 'scout' && !SAFEGUARDING_GATE_PASSED) {
      setEntryError('Scout Circle is gated until the safeguarding review passes. Nothing was submitted.')
      return
    }
    if (!supabase || !backendConnected) {
      setEntryError('This is a preview build and the chat backend is not connected here yet, so entry is paused. Nothing was submitted.')
      return
    }
    setVerifying(true)
    try {
      // Direct age-confirmed entry with the auto-generated pseudonym.
      // Server invite architecture (ensure_member) stays preserved, unused.
      const { data, error } = await supabase.rpc('ensure_direct_member', {
        p_pseudonym: pseudonym, p_country: country, p_age_confirmed: pool === 'rover',
      })
      if (error) throw error
      const verified = parseMember(data, { pseudonym, country, unit_code: null, pool })
      if (!verified) throw new Error('Entry did not return a member. Please try again.')
      const profile: SavedProfile = { id: verified.id, pseudonym: verified.pseudonym, country: verified.country, unit_code: null }
      try { localStorage.setItem(PROFILE_KEY, JSON.stringify(profile)) } catch { /* ignore */ }
      setSavedProfile(profile); setMember(verified); setFriendMatch(null)
      if (verified.banned_at || verified.banned) { navigate('/restricted'); return }
      // Private Realtime (flag-gated, no-op by default): anonymous Auth
      // sign-in + link_auth_user() before any channel subscribes. Never
      // throws; if unavailable, entry continues on the device-token flow
      // and private channels fail closed at RLS.
      await ensureRealtimeAuth()
      if (pool === 'scout') setInScoutRoom(true); else setInLobby(true)
    } catch (err) {
      setEntryError(errorMessage(err, 'Entry failed. Please try again.'))
    } finally { setVerifying(false) }
  }

  const shell = (body: React.ReactNode, chat = false) => (
    <div className="shell">
      {!chat && <Header theme={theme} onToggleTheme={toggleTheme} navigate={navigate}
        stats={{ friends: stats.friendsMadeToday, online: stats.scoutsOnline }} />}
      <main className={chat ? 'page chat-page' : 'page'}>{body}</main>
      {!chat && <Footer navigate={navigate} />}
    </div>
  )

  if ((inScoutRoom || inModeratorRoom) && member) {
    return shell(
      <ScoutRoom member={member} mode={inModeratorRoom ? 'moderator' : 'scout'}
        theme={theme} onToggleTheme={toggleTheme}
        onBack={() => { setInScoutRoom(false); setInModeratorRoom(false); navigate('/') }}
        onBanned={() => { setInScoutRoom(false); setInModeratorRoom(false); navigate('/restricted') }} />, true)
  }
  if (inLobby && member) {
    return shell(
      <RoverChat member={member} initialMatch={friendMatch} jamboree={jamboree}
        theme={theme} onToggleTheme={toggleTheme}
        onBack={() => { setFriendMatch(null); setInLobby(false); navigate('/') }}
        onBanned={() => { setInLobby(false); navigate('/restricted') }} />, true)
  }

  if (path === '/scout' || path === '/scout-circle') {
    return shell(<>
      <section className="hero"><h1>Scout Circle</h1>
        <p className="hero-sub">Join a small group and share an adda — exactly five
          members in each group, private group conversation, no 1:1 chat, no DMs.</p>
        <div className="queue-card" role="status"><span className="spinner" aria-hidden="true" />
          <h2>Matching You with a Group…</h2>
          <p>Looking for 5 Scouts to join together. Please wait patiently.</p>
          <p className="muted">A group will be created automatically when 5 members are available.</p></div></section>
      <Card label="Scout Circle entry">
        <h2>Join Scout Circle</h2>
        <Notice kind="error"><strong>Scout Circle is gated right now.</strong> AI moderation
          is {AI_MODERATION_ENABLED ? 'on' : 'not integrated yet'} and the safeguarding gate
          has {SAFEGUARDING_GATE_PASSED ? 'passed' : 'not passed'}, so no group is created
          and nothing is submitted. We never fake AI moderation.</Notice>
        {!backendConnected && <Notice><strong>Preview build.</strong>{' '}
          The chat backend is not connected here yet, so entry is paused — nothing was submitted.</Notice>}
        {entryError && <Notice kind="error">{entryError}</Notice>}
        <form onSubmit={(e) => enterDirect(e, 'scout')} noValidate>
          <div className="field"><label htmlFor="scout-country">Country</label>
            <select id="scout-country" value={country} onChange={(e) => setCountry(e.target.value)}>
              <option value="">Choose your country</option>
              {COUNTRIES.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
            </select></div>
          <Checkbox label="My leader/guardian knows I am joining Scout Circle."
            checked={ageConfirmed} onChange={(e) => setAgeConfirmed(e.target.checked)} />
          <Checkbox label={<>I accept the{' '}
            <button type="button" className="inline-link" onClick={(e) => { e.preventDefault(); navigate('/guidelines') }}>
              Community Guidelines</button> — pseudonyms only, never share personal details.</>}
            checked={guidelines} onChange={(e) => setGuidelines(e.target.checked)} />
          <Button type="submit" className="big" disabled={verifying || !AI_MODERATION_ENABLED || !SAFEGUARDING_GATE_PASSED} aria-busy={verifying}>
            {verifying ? 'Joining…' : 'Join a group →'}
          </Button>
        </form>
      </Card>
    </>)
  }

  if (path === '/moderator') {
    // Unlinked route. Only a flagged, verified adult moderator member can open
    // a room; ScoutRoom + RPCs enforce heartbeat/capacity/pool separation.
    return shell(<Card label="Moderator">
      <h1>Moderator</h1>
      {member?.is_moderator ? <>
        <p>You are a flagged adult moderator. Legacy supervised room (preserved during transition; new Circle is exactly five, AI-controlled and gated)
          and keep the tab open — Scouts can join only while your heartbeat is live.</p>
        <Button onClick={() => setInModeratorRoom(true)}>Open moderated Scout room</Button>
      </> : <>
        <Notice>Moderator access requires a verified adult Rover member flagged by an
          admin. Enter through Scout Strangers first; if you are flagged, room controls
          appear here. No room can be opened without that verification.</Notice>
        <Button onClick={() => navigate('/rover')}>Scout Strangers entry</Button>
      </>}
      <EmptyState title="Room lifecycle"><p>Open → heartbeat → participants (max 8) →
        moderation actions → close. Rooms without a live moderator accept no Scouts.</p></EmptyState>
      <Button variant="ghost" onClick={() => navigate('/')}>Back home</Button>
    </Card>)
  }

  if (path === '/restricted') {
    return shell(<Card label="Restricted">
      <h1>Your access is restricted</h1>
      <p>Your account reached the strike limit, so you can no longer join a queue or a chat.
        Reports and strikes are reviewed by an admin.</p>
      <p>Your member id (safe to share — not personally identifying):</p>
      <code className="member-id">{member?.id ?? savedProfile?.id ?? 'unknown'}</code>
      <p className="muted">Appeals need a support contact, which is not yet published ({SUPPORT_PLACEHOLDER}).</p>
      <Button variant="ghost" onClick={() => navigate('/')}>Home</Button>
    </Card>)
  }

  if (path === '/rover' || path === '/scout-strangers') {
    return shell(<>
      <section className="hero">
        <h1>Scout Strangers</h1>
        <p className="hero-sub">Meet one new Scout for a private conversation. Anonymous, Rovers aged 18–25.</p>
      </section>
      <Card label="Entry">
        <h2>Join Scout Strangers</h2>
        {!backendConnected && <Notice><strong>Preview build.</strong>{' '}
          The chat backend is not connected here yet, so entry is paused — nothing was submitted.</Notice>}
        {entryError && <Notice kind="error">{entryError}</Notice>}
        <form onSubmit={enterDirect} noValidate>
          <div className="field">
            <label htmlFor="country">Country</label>
            <select id="country" value={country} onChange={(e) => setCountry(e.target.value)}>
              <option value="">Choose your country</option>
              {COUNTRIES.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
            </select>
          </div>
          <Checkbox label="I confirm I am 18 or older (Rover pool, 18–25)."
            checked={ageConfirmed} onChange={(e) => setAgeConfirmed(e.target.checked)} />
          <Checkbox label={<>I accept the{' '}
            <button type="button" className="inline-link" onClick={(e) => { e.preventDefault(); navigate('/guidelines') }}>
              Community Guidelines</button> — pseudonyms only, never share personal details.</>}
            checked={guidelines} onChange={(e) => setGuidelines(e.target.checked)} />
          <Button type="submit" className="big" disabled={verifying} aria-busy={verifying}>
            {verifying ? 'Joining…' : 'Start chatting →'}
          </Button>
        </form>
        <p className="muted small">You join with an auto-generated anonymous pseudonym — no name
          or code needed. Entry state: {member ? 'entered' : 'not entered yet'}.</p>
      </Card>
    </>)
  }

  const page = PAGES[path]
  if (page) {
    return shell(<article className="prose"><h1>{page.title}</h1>{page.body}</article>)
  }

  if (path !== '/') {
    return shell(<EmptyState title="Page not found">
      <p>That page does not exist.</p><Button onClick={() => navigate('/')}>Back home</Button>
    </EmptyState>)
  }

  return shell(<>
    <section className="hero home-hero">
      <p className="eyebrow">SCOUT CONNECT COMMUNITY</p>
      <h1>Meet Scouts. <span className="accent-text">Make connections.</span></h1>
      <p className="hero-sub">Choose how you want to connect today.</p>
      {jamboree.on && <p className="jamboree-banner" role="status">Jamboree Mode is on
        {jamboree.tag ? ` — event: ${jamboree.tag}` : ''}.</p>}
      {!backendConnected && <Notice><strong>Preview build.</strong>{' '}
        The chat backend is not connected here yet, so entry and chat are paused.
        We never display fake numbers or fake peers.</Notice>}
      <div className="match-cards">
        <Card label="Scout Strangers">
          <div className="match-icon" aria-hidden="true">💬</div>
          <h2>Scout Strangers</h2>
          <p>Meet one new Scout for a private conversation.</p>
          <ul className="check-list">
            <li>Random anonymous matching</li><li>Private one-to-one chat</li>
            <li>Skip or end anytime</li></ul>
          <Button className="big" onClick={() => navigate('/scout-strangers')}>Start chatting →</Button>
        </Card>
        {SCOUT_CIRCLE_ENABLED && (
        <Card label="Scout Circle">
          <div className="match-icon gold" aria-hidden="true">👥</div>
          <h2>Scout Circle</h2>
          <p>Join a small group and share an adda.</p>
          <ul className="check-list gold-checks">
            <li>Five members in each group</li><li>AI-assisted group matching</li>
            <li>Private group conversation</li></ul>
          <Button className="big gold-btn" onClick={() => navigate('/scout-circle')}>Join a group →</Button>
          {!AI_MODERATION_ENABLED && <p className="muted small">AI moderation not integrated yet — Circle is gated, never faked.</p>}
        </Card>)}
      </div>
      <div className="trust-row"><span>🔒 Privacy-minded</span><span>🛡 Community guidelines</span><span>⚠ Report &amp; block</span></div>
    </section>

    <section className="feature-grid" aria-label="Features">
      <Card><h2>Safe by design</h2><p>Age-separated pools, pseudonyms only, report/block/end in every chat, messages never stored.</p>
        <Button variant="ghost" onClick={() => navigate('/safety')}>Read Safety</Button></Card>
      <Card><h2>Become Friends</h2><p>Rover pool only: after 5 minutes, mutual friend requests open a persistent room. No public profiles.</p></Card>
    </section>

    {member?.pool === 'rover' && (
      <Card label="Your Scout Connect">
        <h2>Your Scout Connect</h2>
        {streak
          ? <div className="badges"><span className="badge">{streak.current_streak}-day streak</span>
              <span className="badge">Connected with Rovers from {streak.countries_matched.length} countries</span></div>
          : <p className="muted">Your streak appears after your first chat.</p>}
        <h3>Friends</h3>
        {friends.length === 0
          ? <EmptyState title="No friends yet"><p>Chat for 5 minutes and send a friend request.</p></EmptyState>
          : <ul className="rooms">{friends.map((f) => (
              <ParticipantRow key={f.match_id} name={f.partner_pseudonym} detail={f.partner_country}
                action={<Button variant="ghost" className="small" onClick={() => {
                  setFriendMatch({ matchId: f.match_id, partnerPseudonym: f.partner_pseudonym, partnerCountry: f.partner_country, startedAt: f.started_at ?? new Date().toISOString(), status: 'friended', friended: true })
                  setInLobby(true)
                }}>Open chat</Button>} />
            ))}</ul>}
        <Button onClick={() => { setFriendMatch(null); setInLobby(true) }}>Back to Rover lobby</Button>
      </Card>
    )}

    <Card label="Unit leaderboard">
      <h2>Unit leaderboard</h2>
      {!backendConnected
        ? <p className="muted">Unavailable until the backend is connected — no invented rankings.</p>
        : leaderboard.length === 0
          ? <EmptyState title="No unit activity yet this week" />
          : <ol className="leaderboard">{leaderboard.map((r) => (
              <li key={r.unit_code}><span>{r.unit_code}</span>
                <span className="muted">{r.active_members} active · {r.chats} chats</span></li>))}</ol>}
    </Card>
  </>)
}
