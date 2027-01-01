import { useCallback, useEffect, useState } from 'react'
import RoverChat from './components/RoverChat'
import ScoutRoom from './components/ScoutRoom'
import CircleRoom from './components/CircleRoom'
import { BeforeYouStart, MeetPreferencePicker, type MeetPreference } from './components/EntryPrefs'
import { Button, Card, Checkbox, EmptyState, Footer, Header, Notice } from './components/ui'
import { getDeviceToken } from './lib/deviceToken'
import { ensureRealtimeAuth } from './lib/realtimeAuth'
import { loadActiveChat, saveActiveChat } from './lib/chatStore'
import { initTawkControl, setTawkVisible } from './lib/tawk'
import { AI_MODERATION_ENABLED, SCOUT_CIRCLE_ENABLED, SUPPORT_EMAIL, TEAM_EMAIL } from './lib/flags'
import {
  API_URL, backendConnected, errorMessage, firstRow, parseMatch, parseMember,
  parsePublicStats, supabase,
  type Friend, type MatchInfo, type Member, type PublicStats, type Streak,
} from './lib/supabase'

/* Scout Connect 2.0.
 * Entry (user direction 2026-12-31): no name or code fields. Pseudonym is auto-generated; the form only asks country +
 * age/guardian confirmation + guidelines. Rover uses the existing
 * ensure_direct_member() RPC (age-confirmed direct entry). The server
 * Scout Strangers 1:1 random chat STAYS (owner correction 2026-12-31).
 * AI control / report-hold applies ONLY to Scout Circle group adda
 * (exactly five, AI controller) — never a reason to remove 1:1.
 * Pools never cross (DB RLS/RPC).
 * Production unchanged; staging only. */

const PROFILE_KEY = 'scout-connect.profile'
const THEME_KEY = 'scout-connect.theme'

interface SavedProfile { id?: string; pseudonym: string; country: string }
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
  '/about': { title: 'About Scout Connect', body: <>
    <p className="about-lede"><strong>Strangers Today. Scouts Forever.</strong>{' '}
      Scout Connect is a simple, anonymous place for Scouts and Rovers to meet,
      talk and make new connections — no account, no public profile, no real
      name needed.</p>
    <div className="steps">
      <Card><h3>Meet a Scout</h3><p>Random anonymous 1:1 chat for Rovers aged
        18–25. You are matched with one new Scout for a private conversation,
        and you can skip, report, block or end at any time.</p></Card>
      <Card><h3>Campfire Circle</h3><p>A small private group of exactly five
        Scouts sharing an adda. AI moderation checks Circle messages before
        they are sent, and a report puts a member on hold until admin review.</p></Card>
      <Card><h3>Anonymous by design</h3><p>An anonymous pseudonym is generated
        for you automatically. Chat messages are never stored, counters are
        real or shown as unavailable, and there are no fake people.</p></Card>
    </div>
    <h2>Our purpose</h2>
    <p>To help every Scout find a friend beyond their own troop — safely, anonymously, and in seconds. That is the whole purpose of Scout Connect: one good conversation at a time.</p>
    <h2>Why we built it</h2>
    <p>Scouting connects people across troops, districts and countries, but
      meeting a new Scout online should still feel safe and simple. Scout
      Connect keeps the first step small: pick how you want to meet, confirm
      the rules, pass one quick check, and start chatting in seconds.</p>
    <h2>Safety first</h2>
    <p>Pools never cross, personal details stay out of chat, and Report /
      Block / End are available in every conversation. Read our{' '}
      <a href="/safety">Safety</a> page and{' '}
      <a href="/guidelines">Community Guidelines</a> before you join, and see{' '}
      <a href="/privacy">Privacy</a> for exactly what is — and is not — stored.</p>
    <h2>Talk to us</h2>
    <p>Customer Support &amp; Help Desk:{' '}
      <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a><br />
      Official &amp; Team Inquiries:{' '}
      <a href={`mailto:${TEAM_EMAIL}`}>{TEAM_EMAIL}</a></p>
    <Notice kind="info">Two Strangers. One Scout Connection.</Notice>
  </> },
  '/how-it-works': { title: 'How It Works', body: <>
    <div className="steps">
      <Card><h3>1. Pick your country</h3><p>Rovers (18–25) join anonymously — no name, no code to type. There is no public profile.</p></Card>
      <Card><h3>2. Confirm &amp; accept</h3><p>Confirm you are 18+ and accept the Community Guidelines. An anonymous pseudonym is generated for you automatically.</p></Card>
      <Card><h3>3. Chat anonymously</h3><p>Meet a Scout 1:1, or join a Campfire Circle of exactly five. Report, block or end at any time. Messages are never stored.</p></Card>
    </div>
    <Notice>Scout Circle: exactly five members per group, private group conversation, no DMs inside the group. AI moderation (rules + Workers AI) checks Circle messages before sending; a Circle report puts a member on hold. Scout Strangers 1:1 is separate and stays.</Notice>
  </> },
  '/safety': { title: 'Safety', body: <>
    <p><strong>Anonymous, age-separated.</strong> Rovers only ever meet Rovers. No district-based matching, no public profiles.</p>
    <p><strong>Pseudonyms only.</strong> Never share your real name, birthdate, school, address, photos or contact details, and never move a conversation to another app.</p>
    <p><strong>Report / Block / End</strong> are in every chat. Only in Scout Circle does AI control the group and a report put the reported member on temporary hold until admin review. In Scout Strangers 1:1, reports are reviewed by a person; confirmed violations earn strikes and repeat offenders are restricted or banned.</p>
    <p><strong>No fake people.</strong> Counters and matches are real or shown as unavailable.</p>
    <p>If you ever feel unsafe, leave and tell a guardian or local emergency services.</p>
  </> },
  '/guidelines': { title: 'Community Guidelines', body: <>
    <ul>
      <li>Be kind. No harassment, hate, threats or sexual content.</li>
      <li>Stay anonymous: no personal details, photos, or off-platform contact.</li>
      <li>No spam, advertising, or impersonation.</li>
      <li>Respect a block or an ended chat — do not try to re-contact.</li>
      <li>Report behaviour that breaks these rules.</li>
    </ul>
    <p>Only in Scout Circle (AI-controlled group adda) does being reported put you on temporary hold until an admin reviews it. In Scout Strangers 1:1, breaking the guidelines can lead to strikes, restriction, or a ban after review.</p>
  </> },
  '/privacy': { title: 'Privacy Policy', body: <>
    <p><strong>Stored:</strong> auto-generated pseudonym, country, pool, a random device token in your browser, reports/strikes, streaks and friend links.</p>
    <p><strong>Never collected:</strong> real name, birthdate, email, phone or contact details. No accounts, no passwords, no public profiles.</p>
    <p><strong>Chat messages are not stored</strong> on our servers; they exist only during the live conversation.</p>
    <p><strong>Moderation:</strong> Scout Circle messages are checked by AI moderation before sending. Reports keep only the minimum record an admin needs to review safety.</p>
    <p><strong>Your device:</strong> clearing browser storage removes your device token and saved pseudonym from this device.</p>
    <p><strong>Deletion / questions:</strong> email <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a> — see the Support page. We do not sell personal data; there is no advertising profile.</p>
  </> },
  '/terms': { title: 'Terms & Conditions', body: <>
    <p>Scout Connect is an anonymous community chat: Scout Strangers 1:1 random chat for Rovers aged 18–25 who confirm their age, plus Scout Circle five-member group rooms, AI-moderated, with guardian confirmation required.</p>
    <p>By ticking the acceptance box and entering, you confirm your age/guardian confirmation, accept the Community Guidelines, Privacy Policy and these Terms, and agree to stay anonymous — pseudonyms only, never share personal details or move a chat off-platform.</p>
    <p>No harassment, hate, threats, sexual content, spam or impersonation. We may warn, hold (Scout Circle), restrict or ban members who break the rules, after review.</p>
    <p>The service is provided as-is during pilot and may change or pause. Support: <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a> · Team: <a href={`mailto:${TEAM_EMAIL}`}>{TEAM_EMAIL}</a>.</p>
  </> },
  '/support': { title: 'Support', body: <>
    <Notice kind="info"><strong>Customer Support &amp; Help Desk:</strong> <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a><br /><strong>Official &amp; Team Inquiries:</strong> <a href={`mailto:${TEAM_EMAIL}`}>{TEAM_EMAIL}</a></Notice>
    <h2>Staying safe</h2>
    <p>Never share your real name, birthdate, school, address, photos or contact details. Use Report / Block / End in any chat if someone makes you uncomfortable.</p>
    <h2>Reports &amp; appeals</h2>
    <p>Scout Circle reports put the reported member on temporary hold until admin review; Scout Strangers 1:1 reports are reviewed by a person. For appeals, email support above and keep your member id from the restricted page if you see one.</p>
    <h2>Common problems</h2>
    <ul>
      <li><strong>Matching takes long:</strong> matching is real — it depends on another member waiting. Try again later; we never show fake people.</li>
      <li><strong>Quick check stuck:</strong> reload once and complete the one quick check; it is asked once a day.</li>
      <li><strong>Access restricted:</strong> your strike limit was reached; see Reports &amp; appeals above.</li>
    </ul>
    <p>For urgent safety concerns, contact a guardian or local emergency services.</p>
  </> },
  '/contact': { title: 'Contact', body: <>
    <Notice kind="info"><strong>Customer Support &amp; Help Desk:</strong> <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a><br /><strong>Official &amp; Team Inquiries:</strong> <a href={`mailto:${TEAM_EMAIL}`}>{TEAM_EMAIL}</a></Notice>
    <p>For urgent safety concerns, contact a guardian or local emergency services.</p>
  </> },
  '/status': { title: 'Status', body: <>
    <p>Meet a Scout (1:1) and Campfire Circle (exactly five per group, AI-moderated) are live. We show no uptime figure rather than invent one.</p>
    <p>Backend configured in this build: <strong>{backendConnected ? 'yes' : 'no'}</strong>. Online counters are real or shown as unavailable — never faked.</p>
  </> },
}

export default function App() {
  const { path, navigate } = useRoute()
  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light')
  const [, setStats] = useState<PublicStats>({ friendsMadeToday: null, scoutsOnline: null })
  const [member, setMember] = useState<Member | null>(null)
  const [savedProfile, setSavedProfile] = useState<SavedProfile | null>(() => loadProfile())
  const [friendMatch, setFriendMatch] = useState<MatchInfo | null>(null)
  const [, setFriends] = useState<Friend[]>([])
  const [, setStreak] = useState<Streak | null>(null)
  const [jamboree, setJamboree] = useState<{ on: boolean; tag: string | null }>({ on: false, tag: null })
  const [inLobby, setInLobby] = useState(false)
  const [inScoutRoom, setInScoutRoom] = useState(false)
  const [inCircle, setInCircle] = useState(false)
  const [inModeratorRoom, setInModeratorRoom] = useState(false)

  // Entry form state — country + confirmations only. The pseudonym is
  // auto-generated (kept stable for a returning device via saved profile).
  const [pseudonym] = useState(() => savedProfile?.pseudonym ?? autoPseudonym())
  const [country] = useState(savedProfile?.country ?? 'BD')
  const [meetPref, setMeetPref] = useState<MeetPreference>(() =>
    localStorage.getItem('scout-connect.meet-pref') === 'bangladesh' ? 'bangladesh' : 'worldwide')
  const [interests, setInterests] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem('scout-connect.interests') ?? '[]') } catch { return [] }
  })
  const savePrefs = (p: MeetPreference, i: string[]) => {
    try {
      localStorage.setItem('scout-connect.meet-pref', p)
      localStorage.setItem('scout-connect.interests', JSON.stringify(i))
    } catch { /* ignore */ }
  }
  const [ageConfirmed, setAgeConfirmed] = useState(false)
  const [guidelines, setGuidelines] = useState(false)
  const [privacyTerms, setPrivacyTerms] = useState(false)
  const [entryError, setEntryError] = useState<string | null>(null)
  const [verifying, setVerifying] = useState(false)
  const [chatGate, setChatGate] = useState<string | null>(null)
  useEffect(() => {
    if (!API_URL) return
    const check = () => fetch(`${API_URL}/api/public-config`, { cache: 'no-store' })
      .then((r) => r.json()).then((d: { chat_controls?: {live_chat?:boolean;new_conversation?:boolean;maintenance?:boolean;message?:string} }) => {
        const c = d.chat_controls
        setChatGate(c && (c.maintenance || c.live_chat === false || c.new_conversation === false)
          ? (c.message || 'Chat is briefly paused. Please try again soon.') : null)
      }).catch(() => {})
    check(); const id = setInterval(check, 30000)
    const onFocus = () => check(); window.addEventListener('focus', onFocus)
    return () => { clearInterval(id); window.removeEventListener('focus', onFocus) }
  }, [])

  useEffect(() => { getDeviceToken(); initTawkControl(API_URL) }, [])
  // Support bubble: corner only on Home + Support, minimized (no popup).
  // Hidden in entry, matching and every chat so it never disturbs.
  useEffect(() => {
    const inChat = inCircle || inLobby || inScoutRoom || inModeratorRoom
    setTawkVisible(!inChat && (path === '/' || path === '/support'))
  }, [path, inCircle, inLobby, inScoutRoom, inModeratorRoom])
  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try { localStorage.setItem(THEME_KEY, theme) } catch { /* ignore */ }
  }, [theme])
  const toggleTheme = () => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))

  const loadHome = useCallback(async () => {
    if (!supabase) return
    const [statsRes, cfgRes] = await Promise.all([
      supabase.rpc('public_stats'),
      supabase.from('app_config').select('jamboree_mode,event_tag').eq('id', true).maybeSingle(),
    ])
    if (!statsRes.error) setStats(parsePublicStats(statsRes.data))
    if (cfgRes.data) {
      const c = cfgRes.data as { jamboree_mode: boolean; event_tag: string | null }
      setJamboree({ on: Boolean(c.jamboree_mode), tag: c.event_tag ?? null })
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

  /* Resume the same 1:1 conversation after refresh / leave-and-return.
   * The match id + local history survive on this device; the server
   * still verifies the match is ours and not ended (match_partner). */
  const resumeActiveChat = useCallback(async (): Promise<boolean> => {
    const active = loadActiveChat()
    if (!active || !supabase || !savedProfile) return false
    try {
      const { data, error } = await supabase.rpc('ensure_direct_member', {
        p_pseudonym: savedProfile.pseudonym, p_country: savedProfile.country, p_age_confirmed: true,
      })
      if (error) return false
      const verified = parseMember(data, { pseudonym: savedProfile.pseudonym, country: savedProfile.country, pool: 'rover' })
      if (!verified || verified.banned_at || verified.banned) return false
      await ensureRealtimeAuth()
      const { data: partner } = await supabase.rpc('match_partner', { p_match_id: active.matchId })
      const info = parseMatch(partner)
      if (!info || (info.status && /ended|closed/i.test(info.status))) {
        saveActiveChat(null)
        return false
      }
      setMember(verified)
      setFriendMatch({ ...info, friended: info.friended || active.friended })
      setInLobby(true)
      return true
    } catch { return false }
  }, [savedProfile])

  // Refresh while inside a chat returns to that same conversation.
  useEffect(() => {
    let inChat = false
    try { inChat = Boolean(sessionStorage.getItem('scout-connect.in-chat')) } catch { /* ignore */ }
    if (inChat && loadActiveChat()) void resumeActiveChat()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function enterDirect(e: React.FormEvent, pool: 'rover' | 'scout' = 'rover') {
    e.preventDefault()
    setEntryError(null)
    if (chatGate) { setEntryError(chatGate); return }
    const entryCountry = meetPref === 'bangladesh' ? 'BD' : (country || 'BD')
    savePrefs(meetPref, interests)
    if (!ageConfirmed) { setEntryError(pool === 'rover' ? 'Rovers must confirm they are 18 or older.' : 'Please confirm your guardian knows you are joining.'); return }
    if (!guidelines) { setEntryError('Please accept the Community Guidelines.'); return }
    if (!privacyTerms) { setEntryError('Please accept the Privacy Policy and Terms & Conditions.'); return }
    if (pool === 'scout') { setInCircle(true); return } // Circle Worker queue (exactly 5, AI)
    if (!supabase || !backendConnected) {
      setEntryError('Chat is unavailable right now. Please try again soon. Nothing was submitted.')
      return
    }
    setVerifying(true)
    try {
      // Direct age-confirmed entry with the auto-generated pseudonym.
      const { data, error } = await supabase.rpc('ensure_direct_member', {
        p_pseudonym: pseudonym, p_country: entryCountry, p_age_confirmed: true,
      })
      if (error) throw error
      const verified = parseMember(data, { pseudonym, country: entryCountry, pool })
      if (!verified) throw new Error('Entry did not return a member. Please try again.')
      const profile: SavedProfile = { id: verified.id, pseudonym: verified.pseudonym, country: verified.country }
      try { localStorage.setItem(PROFILE_KEY, JSON.stringify(profile)) } catch { /* ignore */ }
      setSavedProfile(profile); setMember(verified); setFriendMatch(null)
      if (verified.banned_at || verified.banned) { navigate('/restricted'); return }
      // Private Realtime (flag-gated, no-op by default): anonymous Auth
      // sign-in + link_auth_user() before any channel subscribes. Never
      // throws; if unavailable, entry continues on the device-token flow
      // and private channels fail closed at RLS.
      await ensureRealtimeAuth()
      // Returning user with a live conversation goes back to it
      // (same history), not into a new matching queue.
      if (loadActiveChat() && await resumeActiveChat()) return
      setInLobby(true)
    } catch (err) {
      setEntryError(errorMessage(err, 'Entry failed. Please try again.'))
    } finally { setVerifying(false) }
  }

  const shell = (body: React.ReactNode, chat = false) => (
    <div className={path === '/' && !chat ? 'shell home-shell' : 'shell'}>
      {!chat && <Header theme={theme} onToggleTheme={toggleTheme} navigate={navigate} path={path} />}
      <main className={chat ? 'page chat-page' : 'page'}>{body}</main>
      {!chat && <Footer navigate={navigate} />}
    </div>
  )

  if (inCircle) {
    return shell(<CircleRoom pseudonym={pseudonym} country={meetPref === 'bangladesh' ? 'BD' : (country || 'BD')} meetPref={meetPref} interests={interests}
      theme={theme} onToggleTheme={toggleTheme}
      onBack={() => { setInCircle(false); navigate('/') }} />, true)
  }
  if (inLobby && member) {
    return shell(
      <RoverChat member={member} initialMatch={friendMatch} jamboree={jamboree} meetPref={meetPref}
        theme={theme} onToggleTheme={toggleTheme}
        onBack={() => { try { sessionStorage.removeItem('scout-connect.in-chat') } catch { /* ignore */ } setFriendMatch(null); setInLobby(false); navigate('/') }}
        onBanned={() => { setInLobby(false); navigate('/restricted') }} />, true)
  }
  if ((inScoutRoom || inModeratorRoom) && member) {
    return shell(
      <ScoutRoom member={member} mode={inModeratorRoom ? 'moderator' : 'scout'}
        theme={theme} onToggleTheme={toggleTheme}
        onBack={() => { setInScoutRoom(false); setInModeratorRoom(false); navigate('/') }}
        onBanned={() => { setInScoutRoom(false); setInModeratorRoom(false); navigate('/restricted') }} />, true)
  }

  if (path === '/scout' || path === '/scout-circle') {
    return shell(<>
      <section className="hero"><h1>Campfire Circle</h1>
        <p className="hero-sub">Join a small group and share an adda — exactly five
          members in each group, private group conversation, no DMs inside the group.</p></section>
      <Card label="Scout Circle entry">
        <h2>Join Campfire Circle</h2>
        <Notice><strong>Scout Circle is on.</strong> Exactly five members per group,
          AI moderation checks messages before sending, a report puts a member on hold
          until admin review. No DMs inside the group. AI control is Circle-only; Scout Strangers 1:1 stays separate.</Notice>
        {entryError && <Notice kind="error">{entryError}</Notice>}
        <form onSubmit={(e) => enterDirect(e, 'scout')} noValidate>
          <MeetPreferencePicker value={meetPref} interests={interests}
            onChange={(p) => { setMeetPref(p); savePrefs(p, interests) }}
            onInterests={(i) => { setInterests(i); savePrefs(meetPref, i) }} />
          <Checkbox label="My guardian knows I am joining Scout Circle."
            checked={ageConfirmed} onChange={(e) => setAgeConfirmed(e.target.checked)} />
          <Checkbox label={<>I accept the{' '}
            <button type="button" className="inline-link" onClick={(e) => { e.preventDefault(); navigate('/guidelines') }}>
              Community Guidelines</button> — pseudonyms only, never share personal details.</>}
            checked={guidelines} onChange={(e) => setGuidelines(e.target.checked)} />
          <Checkbox label={<>I accept the{' '}
            <button type="button" className="inline-link" onClick={(e) => { e.preventDefault(); navigate('/privacy') }}>
              Privacy Policy</button> and{' '}
            <button type="button" className="inline-link" onClick={(e) => { e.preventDefault(); navigate('/terms') }}>
              Terms &amp; Conditions</button>.</>}
            checked={privacyTerms} onChange={(e) => setPrivacyTerms(e.target.checked)} />
          <Button type="submit" className="big" disabled={verifying || !AI_MODERATION_ENABLED} aria-busy={verifying}>
            {verifying ? 'Joining…' : 'Campfire Circle →'}
          </Button>
        </form>
      </Card>
      <BeforeYouStart pool="scout" />
    </>)
  }

  if (path === '/rover' || path === '/scout-strangers') {
    return shell(<>
      <section className="hero">
        <h1>Meet a Scout</h1>
        <p className="hero-sub">Meet one new Scout for a private conversation. Random anonymous 1:1 matching, Rovers aged 18–25.</p>
      </section>
      <Card label="Scout Strangers entry">
        <h2>Start anonymous chat</h2>
        {!backendConnected && <Notice><strong>Chat is unavailable right now.</strong>{' '}
          Please try again soon — nothing was submitted.</Notice>}
        {entryError && <Notice kind="error">{entryError}</Notice>}
        <form onSubmit={(e) => enterDirect(e, 'rover')} noValidate>
          <MeetPreferencePicker value={meetPref} interests={interests}
            onChange={(p) => { setMeetPref(p); savePrefs(p, interests) }}
            onInterests={(i) => { setInterests(i); savePrefs(meetPref, i) }} />
          <Checkbox label="I am 18 or older and agree to the rules (Rover pool, 18–25)."
            checked={ageConfirmed} onChange={(e) => setAgeConfirmed(e.target.checked)} />
          <Checkbox label={<>I accept the{' '}
            <button type="button" className="inline-link" onClick={(e) => { e.preventDefault(); navigate('/guidelines') }}>
              Community Guidelines</button> — pseudonyms only, never share personal details.</>}
            checked={guidelines} onChange={(e) => setGuidelines(e.target.checked)} />
          <Checkbox label={<>I accept the{' '}
            <button type="button" className="inline-link" onClick={(e) => { e.preventDefault(); navigate('/privacy') }}>
              Privacy Policy</button> and{' '}
            <button type="button" className="inline-link" onClick={(e) => { e.preventDefault(); navigate('/terms') }}>
              Terms &amp; Conditions</button>.</>}
            checked={privacyTerms} onChange={(e) => setPrivacyTerms(e.target.checked)} />
          <Button type="submit" className="big" disabled={verifying} aria-busy={verifying}>
            {verifying ? 'Joining…' : 'Meet a Scout →'}
          </Button>
        </form>
        <p className="muted small">Auto-generated anonymous pseudonym — no name or code needed.
          One quick bot check in the lobby keeps bots out.</p>
      </Card>
      <BeforeYouStart pool="rover" />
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
        <Button onClick={() => navigate('/scout-strangers')}>Scout Strangers entry</Button>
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
      <p className="muted">For an appeal, email <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a> with your member id.</p>
      <Button variant="ghost" onClick={() => navigate('/')}>Home</Button>
    </Card>)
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
      <img className="home-logo brand-logo" src="/logo.png" alt="" width="132" height="132" aria-hidden="true" />
      <h1>Strangers Today.<br /><span className="accent-text">Scouts Forever.</span></h1>
      <p className="hero-sub">Two Strangers. One Scout Connection.</p>
      {chatGate && <Notice>{chatGate}</Notice>}
      {jamboree.on && <p className="jamboree-banner" role="status">Jamboree Mode is on
        {jamboree.tag ? ` — event: ${jamboree.tag}` : ''}.</p>}
      {!backendConnected && <Notice><strong>Chat is unavailable right now.</strong>{' '}
        Please try again soon.</Notice>}
      <div className="match-cards home-cards">
        <Card label="Scout Strangers">
          <h2><span className="card-icon mint" aria-hidden="true">💬</span> Scout Strangers</h2>
          <p>Meet one new Scout for a private conversation.</p>
          <div className="pill-tags">
            <span>Anonymous matching</span><span>One-to-one</span><span>Skip anytime</span>
          </div>
          <Button className="big start-btn" onClick={() => navigate('/scout-strangers')}>Meet a Scout →</Button>
        </Card>
        {SCOUT_CIRCLE_ENABLED && (
        <Card label="Scout Circle">
          <h2><span className="card-icon orange" aria-hidden="true">👥</span> Scout Circle</h2>
          <p>A small private group of five, to share an adda.</p>
          <div className="pill-tags">
            <span>Five members</span><span>Group chat only</span>
          </div>
          <Button className="big circle-btn" onClick={() => navigate('/scout-circle')}>Campfire Circle →</Button>
          {!AI_MODERATION_ENABLED && <p className="muted small">AI moderation not integrated yet — Circle is gated, never faked.</p>}
        </Card>)}
      </div>
    </section>

    <section className="safety-list" aria-label="Built for safety">
      <h2>Built for safety</h2>
      {[
        ['🛡', 'Age-separated pools', 'Rovers aged 18–25 chat in their own pool.'],
        ['👥', 'Pseudonyms only', 'No public profiles. Never share personal details.'],
        ['⚑', 'Report, block or end', 'Available in every chat.'],
        ['🔒', 'Messages never stored', 'Friend rooms open only when both Rovers ask.'],
      ].map(([icon, title, text]) => (
        <div className="safety-row" key={title}>
          <span className="safety-icon" aria-hidden="true">{icon}</span>
          <div><h3>{title}</h3><p>{text}</p></div>
        </div>
      ))}
    </section>

  </>)
}
