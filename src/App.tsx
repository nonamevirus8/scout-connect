import { useCallback, useEffect, useState } from 'react'
import RoverChat from './components/RoverChat'
import ScoutRoom from './components/ScoutRoom'
import { getDeviceToken } from './lib/deviceToken'
import {
  backendConnected, errorMessage, firstRow, parseMatch, parseMember,
  parsePublicStats, supabase,
  type Friend, type LeaderRow, type MatchInfo, type Member, type Pool,
  type PublicStats, type Streak,
} from './lib/supabase'

/* Scout Connect — evolved from Rover Connect.
 * Two strictly separate pools, never cross-matched:
 *  - Rover (18–25): invite code, 1:1 timed chat, friends, Jamboree mode.
 *  - Scout (under-18): roster code from a leader, moderated group rooms only.
 * "Any" on the home card only means "use my own pool" — it never mixes pools. */

type View = 'home' | 'rover' | 'scout' | 'moderator' | 'banned'
type PoolChoice = Pool | 'any'
type ModalKind = 'about' | 'safety' | 'faq' | 'contact' | 'privacy' | null

const PROFILE_KEY = 'scout-connect.profile'
const THEME_KEY = 'scout-connect.theme'
const SUPPORT_PLACEHOLDER = '[support email placeholder]'

interface SavedProfile {
  id?: string
  pseudonym: string
  country: string
  unit_code: string
  pool: Pool
}

function loadProfile(): SavedProfile | null {
  try {
    const raw = localStorage.getItem(PROFILE_KEY)
    if (!raw) return null
    const p = JSON.parse(raw) as SavedProfile
    return p && (p.pool === 'scout' || p.pool === 'rover') && p.pseudonym ? p : null
  } catch { return null }
}

const FAQ_ITEMS: Array<[string, string]> = [
  ['Who can join Scout Connect?',
    'Entry is invite/roster only — there is no open signup. Rovers (18–25) join with an invite code and confirm they are 18+. Scouts join with a roster code given by their leader, and meet only in leader-mediated, moderated group rooms.'],
  ['Will I ever be matched outside my age group?',
    'No. You are always matched within your own pool and age group. The “Any” option only means “use my own pool” (your last/verified pool) — it never mixes Scouts and Rovers, and Scout rooms are group-only with no 1:1 chat or private messages.'],
  ['What do you store about me?',
    'Only your pseudonym, country, unit code and a random device token. Never your real name, birthdate or contact details. Chat messages are not stored — they exist only during the live conversation.'],
  ['How long is a Rover chat?',
    '12 minutes. After 5 minutes either Rover can send a friend request; if it is mutual, the timer is cancelled and the chat can be reopened any time from your Friends list.'],
  ['What is “AI Standby”?',
    'Honestly: scripted standby prompts shown while you wait for a match. No external AI chats with you and no fake partner is simulated — if nobody is online, we say so.'],
  ['What happens if someone behaves badly?',
    'Block them and report them (up to 10 reports a day). Reports and strikes are reviewed by an admin; confirmed violations add strikes and repeat offenders are banned. Scouts: also tell your leader or guardian straight away.'],
  ['How do I delete my data?',
    `Contact ${SUPPORT_PLACEHOLDER} with your member id. Clearing your browser storage also removes your device token from this device, which starts a brand-new anonymous identity.`,
  ],
]

export default function App() {
  const [view, setView] = useState<View>('home')
  const [theme, setTheme] = useState<'light' | 'dark'>(() =>
    document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light')
  const [poolChoice, setPoolChoice] = useState<PoolChoice>('any')
  const [safetyChecked, setSafetyChecked] = useState(false)
  const [modal, setModal] = useState<ModalKind>(null)
  const [stats, setStats] = useState<PublicStats>({ friendsMadeToday: null, scoutsOnline: null })
  const [member, setMember] = useState<Member | null>(null)
  const [savedProfile, setSavedProfile] = useState<SavedProfile | null>(() => loadProfile())
  const [error, setError] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [friendMatch, setFriendMatch] = useState<MatchInfo | null>(null)
  const [friends, setFriends] = useState<Friend[]>([])
  const [streak, setStreak] = useState<Streak | null>(null)
  const [leaderboard, setLeaderboard] = useState<LeaderRow[]>([])
  const [jamboree, setJamboree] = useState<{ on: boolean; tag: string | null }>({ on: false, tag: null })


  useEffect(() => { getDeviceToken() }, [])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    try { localStorage.setItem(THEME_KEY, theme) } catch { /* ignore */ }
  }, [theme])

  /* Real counters only — public_stats RPC; “—” when unconnected/unknown. */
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
        supabase.rpc('my_streak'),
        supabase.rpc('list_friends'),
        supabase.rpc('list_friend_rooms'),
      ])
      const s = firstRow(stk.data)
      if (s) {
        setStreak({
          current_streak: typeof s.current_streak === 'number' ? s.current_streak : 0,
          countries_matched: Array.isArray(s.countries_matched) ? (s.countries_matched as string[]) : [],
          last_active_date: typeof s.last_active_date === 'string' ? s.last_active_date : null,
        })
      }
      const byId = new Map<string, Friend>()
      for (const list of [fr.data, rooms.data]) {
        if (Array.isArray(list)) {
          for (const r of list as Array<Record<string, unknown>>) {
            const m = parseMatch(r)
            if (m) {
              byId.set(m.matchId, {
                match_id: m.matchId,
                partner_pseudonym: m.partnerPseudonym,
                partner_country: m.partnerCountry,
                started_at: m.startedAt,
              })
            }
          }
        }
      }
      setFriends([...byId.values()])
    }
  }, [member])

  useEffect(() => { if (view === 'home') void loadHome() }, [view, loadHome])


  async function startChatting() {
    setError(null)
    if (!safetyChecked) { setError('Please tick the safety box first — pseudonyms only, never share personal details.'); return }
    if (!supabase || !backendConnected) { setError('Backend is not connected yet, so chat is disabled.'); return }
    const pool: Pool = poolChoice === 'any' ? (savedProfile?.pool ?? 'rover') : poolChoice
    if (pool === 'scout') {
      setError('Scout Circle is not open for direct entry. Under-18 rooms stay closed until leader verification and a live moderator are ready.')
      return
    }
    const pseudonym = savedProfile?.pool === pool
      ? savedProfile.pseudonym
      : `Rover-${Math.floor(1000 + Math.random() * 9000)}`
    setStarting(true)
    try {
      const { data, error: rpcError } = await supabase.rpc('ensure_direct_member', {
        p_pseudonym: pseudonym, p_country: 'BD', p_age_confirmed: true,
      })
      if (rpcError) throw rpcError
      const verified = parseMember(data, { pseudonym, country: 'BD', unit_code: null, pool })
      if (!verified) throw new Error('Could not create your anonymous Rover member. Please try again.')
      if (verified.banned_at || verified.banned) { setMember(verified); setView('banned'); return }
      const profile: SavedProfile = { id: verified.id, pseudonym: verified.pseudonym, country: verified.country, unit_code: verified.unit_code ?? 'DIRECT', pool }
      try { localStorage.setItem(PROFILE_KEY, JSON.stringify(profile)) } catch { /* ignore */ }
      setSavedProfile(profile); setMember(verified); setFriendMatch(null); setView('rover')
    } catch (e) {
      setError(errorMessage(e, 'Could not enter Rover chat. Please try again.'))
    } finally { setStarting(false) }
  }

  function openFriendRoom(f: Friend) {
    setFriendMatch({
      matchId: f.match_id, partnerPseudonym: f.partner_pseudonym,
      partnerCountry: f.partner_country, startedAt: f.started_at ?? new Date().toISOString(),
      status: 'friended', friended: true,
    })
    setView('rover')
  }

  const header = (
    <header className="site-header">
      <div className="brand">
        <span className="logo-star" aria-hidden="true">★</span>
        <strong>Scout Connect</strong>
      </div>
      <div className="header-stats" aria-label="Live community counters">
        <span><strong>{stats.friendsMadeToday ?? '—'}</strong> Friends made today</span>
        <span><span className="online-dot" aria-hidden="true" />
          <strong>{stats.scoutsOnline ?? '—'}</strong> Scouts online</span>
      </div>
      <button type="button" className="header-faq" onClick={() => setModal('faq')}>FAQ</button>
      <button type="button" className="theme-pill" aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
        aria-pressed={theme === 'dark'}
        onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}>
        {theme === 'dark' ? 'Light mode' : 'Dark mode'}
      </button>
    </header>
  )

  const footer = (
    <footer className="site-footer">
      <nav aria-label="Footer">
        {([['about', 'About'], ['safety', 'Safety'], ['faq', 'FAQ'],
           ['contact', 'Contact Support'], ['privacy', 'Privacy Policy']] as const).map(([k, label]) => (
          <button key={k} type="button" className="footer-link" onClick={() => setModal(k)}>
            {label}
          </button>
        ))}
      </nav>
    </footer>
  )

  let body: React.ReactNode

  if (view === 'rover' && member) {
    body = (
      <RoverChat member={member} initialMatch={friendMatch} jamboree={jamboree}
        theme={theme} onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onBack={() => { setFriendMatch(null); setView('home') }}
        onBanned={() => setView('banned')} />
    )
  } else if ((view === 'scout' || view === 'moderator') && member) {
    body = (
      <ScoutRoom member={member} mode={view === 'moderator' ? 'moderator' : 'scout'}
        theme={theme} onToggleTheme={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
        onBack={() => setView('home')}
        onBanned={() => setView('banned')} />
    )
  } else if (view === 'banned') {
    body = (
      <section className="card center" role="alert" aria-labelledby="banned-title">
        <h2 id="banned-title">You have been banned</h2>
        <p>Your account reached the strike limit, so you can no longer join a queue,
          a room or a chat. Reports and strikes are reviewed by an admin.</p>
        <p>Your member id (safe to share — it is not personally identifying):</p>
        <code className="member-id">{member?.id ?? savedProfile?.id ?? 'unknown'}</code>
        <div className="row center-row">
          <button type="button" className="ghost"
            onClick={() => void navigator.clipboard?.writeText(member?.id ?? savedProfile?.id ?? '')}>
            Copy member id
          </button>
          <button type="button" className="ghost" onClick={() => setView('home')}>Home</button>
        </div>
        <p className="muted">To appeal, contact {SUPPORT_PLACEHOLDER} and include your member id.</p>
      </section>
    )
  } else {
    body = (
      <>
        <section className="hero">
          <h1>Meet a Scout. Start a Conversation.</h1>
          <p className="hero-sub">Connect anonymously with Scouts and Rovers across
            Bangladesh.</p>
          {jamboree.on && (
            <p className="jamboree-banner" role="status">🎉 Jamboree Mode is on
              {jamboree.tag ? ` — event: ${jamboree.tag}` : ''}. Rovers can filter matching
              to people at the event in the Rover lobby.</p>
          )}
          {!backendConnected && (
            <p className="notice error" role="alert">
              <strong>Backend not connected yet.</strong> Entry and chat are disabled until
              the server is configured (VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY). The
              counters above show “—” because we never display fake numbers or fake peers.
            </p>
          )}
          {error && <p className="notice error" role="alert">{error}</p>}

          <div className="card matching-card" aria-labelledby="matching-title">
            <h2 id="matching-title">Random Scout Chat</h2>
            <div className="pill-row" role="group" aria-label="Choose your pool">
              {([['scout', 'Scout'], ['rover', 'Rover'], ['any', 'Any']] as Array<[PoolChoice, string]>)
                .map(([value, label]) => (
                  <button key={value} type="button" aria-pressed={poolChoice === value}
                    className={poolChoice === value ? 'pill active' : 'pill'}
                    onClick={() => setPoolChoice(value)}>
                    {label}
                  </button>
                ))}
            </div>
            <p className="muted small">
              {poolChoice === 'scout' && 'Scout pool: moderated group icebreaker rooms only — no 1:1 chat.'}
              {poolChoice === 'rover' && 'Rover pool (18–25): anonymous 12-minute 1:1 chats with another Rover.'}
              {poolChoice === 'any' && (savedProfile
                ? `“Any” stays inside your own pool only — it will use your last pool (${savedProfile.pool === 'rover' ? 'Rover 18–25' : 'Scout'}). It never matches Scouts with Rovers.`
                : '“Any” stays inside your own pool only. It never matches Scouts with Rovers.')}
            </p>
            <p className="muted small">Scout and Rover members are always matched within
              their own age group.</p>
            <label className="check">
              <input type="checkbox" checked={safetyChecked}
                onChange={(e) => setSafetyChecked(e.target.checked)} />
              <span>I accept the{' '}
                <button type="button" className="inline-link"
                  onClick={(e) => { e.preventDefault(); setModal('safety') }}>
                  Safety &amp; Community Guidelines</button>
                {' '}(Rovers: I confirm I am 18–25; pseudonyms only — never share personal details)</span>
            </label>
            <button type="button" className="primary big" disabled={!backendConnected || !safetyChecked || starting} aria-busy={starting}
              onClick={() => void startChatting()}>
              {starting ? 'Entering…' : 'Start Chatting'}
            </button>
            {!backendConnected && (
              <p className="muted small">Disabled until the backend is connected — see the notice above.</p>
            )}
            <p className="eyebrow" aria-hidden="true">RANDOM • ANONYMOUS • SIMPLE</p>
          </div>
        </section>

        <section className="feature-grid" aria-label="Features">
          <article className="card feature">
            <h2>AI Standby</h2>
            <p>Chat while waiting for a real connection.</p>
            <p className="muted small">Honest label: these are <strong>scripted standby
              prompts</strong>, not a chatbot. No external AI talks to you and no fake
              partner is ever simulated.</p>
          </article>
          <article className="card feature">
            <h2>Become Friends</h2>
            <p>Send a friendship request when both agree.</p>
            <p className="muted small"><strong>Rover pool only.</strong> Scouts stay in
              moderated group rooms with no friend requests or private messages, by design.</p>
          </article>
        </section>

        {member?.pool === 'rover' && (
          <section className="card" aria-labelledby="retention-title">
            <h2 id="retention-title">Your Scout Connect</h2>
            {streak ? (
              <div className="badges" aria-label="Your streak and countries">
                <span className="badge">🔥 {streak.current_streak}-day streak</span>
                <span className="badge">🌍 Connected with Rovers from{' '}
                  {streak.countries_matched.length}{' '}
                  {streak.countries_matched.length === 1 ? 'country' : 'countries'}
                  {streak.countries_matched.length > 0
                    ? `: ${streak.countries_matched.join(', ')}` : ''}</span>
              </div>
            ) : (
              <p className="muted">Your streak and countries will appear here after your first chat.</p>
            )}
            <h3>Friends</h3>
            {friends.length === 0 ? (
              <p className="muted">No friends yet. Chat with a Rover for 5 minutes and send a
                friend request — mutual friends appear here by pseudonym only.</p>
            ) : (
              <ul className="rooms">
                {friends.map((f) => (
                  <li key={f.match_id}>
                    <span>★ {f.partner_pseudonym}{f.partner_country ? ` · ${f.partner_country}` : ''}</span>
                    <button type="button" className="ghost small" onClick={() => openFriendRoom(f)}>
                      Open chat
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <button type="button" className="primary" onClick={() => { setFriendMatch(null); setView('rover') }}>
              Back to Rover lobby
            </button>
            {member.is_moderator && (
              <>
                <h3>Moderator</h3>
                <p className="muted">You are a flagged adult moderator. Open your Scout
                  icebreaker room and keep the tab open — Scouts can join only while
                  your heartbeat is live.</p>
                <button type="button" className="primary" onClick={() => setView('moderator')}>
                  Open moderated Scout room
                </button>
              </>
            )}
          </section>
        )}

        <section className="card" aria-labelledby="leaderboard-title">
          <h2 id="leaderboard-title">Unit leaderboard</h2>
          {!backendConnected ? (
            <p className="muted">Leaderboard unavailable until the backend is connected —
              we do not show invented rankings.</p>
          ) : leaderboard.length === 0 ? (
            <p className="muted">No unit activity yet this week. Your unit could be first!</p>
          ) : (
            <ol className="leaderboard">
              {leaderboard.map((r) => (
                <li key={r.unit_code}>
                  <span>{r.unit_code}</span>
                  <span className="muted">{r.active_members} active · {r.chats} chats</span>
                </li>
              ))}
            </ol>
          )}
        </section>

        <section className="card" aria-labelledby="faq-title">
          <h2 id="faq-title">Frequently asked questions</h2>
          {FAQ_ITEMS.map(([q, a]) => (
            <details key={q} className="faq-item">
              <summary>{q}</summary>
              <p>{a}</p>
            </details>
          ))}
        </section>
      </>
    )
  }

  const inChatView = view === 'rover' || view === 'scout' || view === 'moderator'
  return (
    <div className="shell">
      {!inChatView && header}
      <main className={inChatView ? 'page chat-page' : 'page'}>{body}</main>
      {!inChatView && footer}
      {modal && (
        <div className="modal-backdrop" role="presentation" onClick={() => setModal(null)}>
          <div className="modal" role="dialog" aria-modal="true"
            aria-labelledby="info-modal-title" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h2 id="info-modal-title">
                {modal === 'faq' ? 'FAQ' : modal[0].toUpperCase() + modal.slice(1)}
              </h2>
              <button type="button" className="icon-btn" aria-label="Close"
                onClick={() => setModal(null)}>×</button>
            </div>
            {modal === 'about' && (
              <>
                <p><strong>Scout Connect</strong> — Two Strangers. One Scout Connection.</p>
                <p>Scout Connect helps Scouts and Rovers meet peers from other units and
                  countries, anonymously and safely. Rovers (18–25) join by invite code for
                  timed 1:1 chats; Scouts join with a leader-issued roster code for
                  moderated group icebreaker rooms. The pools are never mixed, entry is
                  never open signup, and everyone uses a pseudonym.</p>
                <p>It grew out of Rover Connect, keeping its device-token identity, friend
                  rooms, streaks, unit leaderboard and Jamboree event mode.</p>
              </>
            )}
            {modal === 'safety' && (
              <>
                <p><strong>Always within your age group.</strong> Scout and Rover pools are
                  completely separate; “Any” never crosses pools.</p>
                <p><strong>Pseudonyms only.</strong> Never share your real name, birthdate,
                  school, home address, photos or contact details, and never move a
                  conversation to another app.</p>
                <p><strong>Moderated Scout rooms.</strong> Scouts chat only in group rooms a
                  leader/moderator has opened — no 1:1 chat, no DMs, no friend requests.</p>
                <p><strong>Block and report.</strong> Every chat and room has Block and
                  Report. Reports are admin-reviewed and confirmed violations earn strikes;
                  repeat offenders are banned. If you ever feel unsafe, leave and tell your
                  leader, guardian, or local emergency services.</p>
                <p><strong>No fake people.</strong> Standby prompts are scripted and labelled;
                  counters and matches are real or shown as unavailable.</p>
              </>
            )}
            {modal === 'faq' && FAQ_ITEMS.map(([q, a]) => (
              <div key={q}><h3>{q}</h3><p>{a}</p></div>
            ))}
            {modal === 'contact' && (
              <>
                <p>Questions, appeals (include your member id), or data-deletion requests:</p>
                <p><strong>{SUPPORT_PLACEHOLDER}</strong></p>
                <p className="muted">This address is a placeholder until the operator publishes
                  a real support inbox — nothing is sent anywhere from this page. For urgent
                  safety concerns, contact your leader/guardian or local emergency services.</p>
              </>
            )}
            {modal === 'privacy' && (
              <>
                <p><strong>Stored:</strong> pseudonym, country, unit code, pool, a random
                  device token (in your browser), reports/strikes, streaks, friend links
                  and unit activity counts.</p>
                <p><strong>Never collected:</strong> real name, birthdate, email, phone or any
                  contact detail. There are no accounts and no passwords.</p>
                <p><strong>Chat messages are not persisted</strong> on our servers; they travel
                  live between participants and disappear when the chat or room ends. Reports
                  store only the category and note you write.</p>
                <p><strong>Bot check:</strong> Cloudflare Turnstile runs before queue/room
                  entry and report submission.</p>
                <p><strong>Deletion:</strong> contact {SUPPORT_PLACEHOLDER} with your member
                  id. Clearing browser storage removes your device token from this device.</p>
              </>
            )}
            <button type="button" className="primary" onClick={() => setModal(null)}>Close</button>
          </div>
        </div>
      )}
    </div>
  )
}
