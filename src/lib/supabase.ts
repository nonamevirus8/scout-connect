import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { deviceTokenHeaders } from './deviceToken'

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined
const anon = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined

/** Null until VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY are set.
 * Anon key + x-device-token header only — service_role never reaches here.
 * When null the UI shows an honest "backend not connected" notice and
 * disables entry/chat; it never invents peers or counters. */
export const supabase: SupabaseClient | null =
  url && anon
    ? createClient(url, anon, { global: { headers: deviceTokenHeaders() } })
    : null

export const backendConnected = supabase !== null
/** Private Realtime channels (Supabase Realtime Authorization).
 * Enable ONLY after: (1) migrations 20261231_realtime_private.sql and
 * 20261231_link_auth_user.sql run on staging with anonymous sign-ins
 * enabled (src/lib/realtimeAuth.ts links auth.uid() to the member;
 * device-token alone is not an Auth user), (2) two-session authorization
 * tests pass. Note: with a session present, RPCs run as 'authenticated',
 * so staging must confirm every RPC used is granted to that role.
 * Default false so production chat is never broken by this flag. */
export const REALTIME_PRIVATE =
  (import.meta.env.VITE_REALTIME_PRIVATE as string | undefined) === 'true'
export const API_URL = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/+$/, '')

export type Pool = 'scout' | 'rover'

export interface Member {
  id: string
  pseudonym: string
  country: string
  pool: Pool
  banned_at?: string | null
  banned?: boolean | null
  is_moderator?: boolean | null
}

export interface MatchInfo {
  matchId: string
  partnerPseudonym: string
  partnerCountry: string
  startedAt: string
  status?: string | null
  friendStatus?: string | null
  incomingFriendRequest?: boolean
  friended?: boolean
}

export interface PublicStats {
  friendsMadeToday: number | null
  scoutsOnline: number | null
}

export interface Streak {
  current_streak: number
  countries_matched: string[]
  last_active_date: string | null
}

export interface Friend {
  match_id: string
  partner_pseudonym: string
  partner_country: string
  started_at?: string | null
}


export interface ScoutRoomInfo {
  roomId: string
  title?: string | null
  moderatorPresent: boolean | null
  memberCount: number | null
  moderatorId?: string | null
  moderatorPseudonym?: string | null
  active?: boolean | null
}

/* RPC return shapes are normalised here so components stay simple and the
 * frontend tolerates a row, a one-row array, or a bare id from Postgres. */

type Row = Record<string, unknown>

export function firstRow(data: unknown): Row | null {
  if (Array.isArray(data)) return (data[0] as Row) ?? null
  if (data && typeof data === 'object') return data as Row
  return null
}

function str(row: Row, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = row[k]
    if (typeof v === 'string' && v) return v
  }
  return null
}

function num(row: Row, ...keys: string[]): number | null {
  for (const k of keys) {
    const v = row[k]
    if (typeof v === 'number' && Number.isFinite(v)) return v
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
  }
  return null
}

function bool(row: Row, ...keys: string[]): boolean | null {
  for (const k of keys) {
    if (typeof row[k] === 'boolean') return row[k] as boolean
  }
  return null
}

export function parseMember(data: unknown, fallback: Omit<Member, 'id'>): Member | null {
  const row = firstRow(data)
  if (!row) return null
  const id = str(row, 'id', 'member_id')
  if (!id) return null
  const poolRaw = str(row, 'pool')
  return {
    id,
    pseudonym: str(row, 'pseudonym') ?? fallback.pseudonym,
    country: str(row, 'country') ?? fallback.country,
    pool: poolRaw === 'scout' || poolRaw === 'rover' ? poolRaw : fallback.pool,
    banned_at: str(row, 'banned_at'),
    banned: bool(row, 'banned', 'is_banned'),
    is_moderator: bool(row, 'is_moderator', 'isModerator'),
  }
}

export function parseMatch(data: unknown): MatchInfo | null {
  if (typeof data === 'string' && data) {
    return { matchId: data, partnerPseudonym: 'A fellow Rover', partnerCountry: '', startedAt: new Date().toISOString() }
  }
  const row = firstRow(data)
  if (!row) return null
  const matchId = str(row, 'match_id', 'id', 'matchId')
  if (!matchId) return null
  const friendStatus = str(row, 'friend_status', 'friendship_status', 'friend_state')
  const status = str(row, 'status', 'match_status')
  const friended =
    bool(row, 'friended', 'is_friend', 'friends') ??
    (friendStatus ? /friend|accepted|mutual/i.test(friendStatus) && !/request|pending/i.test(friendStatus) : null) ??
    (status ? /friend/i.test(status) : null)
  const incoming =
    bool(row, 'incoming_friend_request', 'friend_request_incoming', 'has_incoming_friend_request') ??
    (friendStatus ? /incoming|requested_by_partner|partner_requested|received/i.test(friendStatus) : null)
  return {
    matchId,
    partnerPseudonym: str(row, 'partner_pseudonym', 'pseudonym', 'partner_name') ?? 'A fellow Rover',
    partnerCountry: str(row, 'partner_country', 'country') ?? '',
    startedAt: str(row, 'started_at', 'created_at') ?? new Date().toISOString(),
    status,
    friendStatus,
    incomingFriendRequest: incoming ?? false,
    friended: friended ?? false,
  }
}

export function parsePublicStats(data: unknown): PublicStats {
  const row = firstRow(data)
  if (!row) return { friendsMadeToday: null, scoutsOnline: null }
  return {
    friendsMadeToday: num(row, 'friends_made_today', 'friends_today', 'friendships_today', 'friends'),
    scoutsOnline: num(row, 'online', 'online_now', 'members_online') ??
      ((num(row, 'rovers_online') ?? 0) + (num(row, 'scouts_online') ?? 0) || null),
  }
}

export function parseIcebreaker(data: unknown): string | null {
  if (typeof data === 'string' && data.trim()) return data
  const row = firstRow(data)
  return row ? str(row, 'question', 'prompt', 'text', 'icebreaker') : null
}

export function parseScoutRoom(data: unknown): ScoutRoomInfo | null {
  if (typeof data === 'string' && data) {
    return { roomId: data, moderatorPresent: null, memberCount: null }
  }
  const row = firstRow(data)
  if (!row) return null
  const roomId = str(row, 'room_id', 'id', 'roomId')
  if (!roomId) return null
  const mod = (row.moderator && typeof row.moderator === 'object')
    ? row.moderator as Row : null
  return {
    roomId,
    title: str(row, 'title', 'name', 'room_name'),
    moderatorPresent: bool(row, 'moderator_present', 'has_moderator', 'moderated'),
    memberCount: num(row, 'member_count', 'members', 'participant_count'),
    moderatorId: str(row, 'moderator_id') ?? (mod ? str(mod, 'id') : null),
    moderatorPseudonym: mod ? str(mod, 'pseudonym') : null,
    active: bool(row, 'active'),
  }
}

function rawErrorText(e: unknown): string {
  if (e instanceof Error && e.message) return e.message
  if (e && typeof e === 'object' && 'message' in e) {
    const m = (e as { message?: unknown }).message
    if (typeof m === 'string') return m
  }
  return ''
}

/** User-facing errors are always friendly: raw API/database/stack text
 *  is mapped to a simple message and never shown on the website. */
export function errorMessage(e: unknown, fallback = 'Something went wrong. Please try again.'): string {
  const raw = rawErrorText(e).trim()
  if (!raw) return fallback
  const m = raw.toLowerCase()
  if (/banned|suspended|account.*restricted/.test(m))
    return 'Your access is restricted right now. Please contact Support if you think this is a mistake.'
  if (/too many|rate.?limit|wait a minute|sent recently|try again in|locked|lockout/.test(m))
    return 'Too many tries. Please wait a little, then try again.'
  if (/server error/.test(m)) {
    const code = raw.match(/\(code: ([A-Z0-9-]+)\)/)?.[1]
    return `Something went wrong on our side. Please try again.${code ? ` (code: ${code})` : ''}`
  }
  if (/too old \(over 30 minutes\)/.test(m)) return 'That verification link is too old (over 30 minutes). Send a fresh link once and set the password right after clicking it.'
  if (/different email/.test(m)) return 'That link belongs to a different email. Send a fresh link to your admin email and click that one.'
  if (/must not contain your email name/.test(m)) return 'Password must not contain your email name. Choose a different long phrase.'
  if (/expired|already used|invalid.*(link|invite|code)|invite not found/.test(m))
    return 'This link is expired or already used. Please ask for a fresh link.'
  if (/sign-in details do not match|invalid login|wrong password|password.*incorrect/.test(m))
    return 'Sign-in details do not match. Please check and try again.'
  if (/passwords do not match/.test(m)) return 'The two passwords do not match. Type the same password twice.'
  if (/password must be at least/.test(m)) return 'Password must be at least 12 characters. A long phrase you remember is best.'
  if (/bot check|verification|turnstile|captcha/.test(m))
    return 'Please complete the quick verification, then try again.'
  if (/maintenance|chat is paused|paused by admin|new conversations are paused/.test(m))
    return 'Chat is briefly paused. Please try again soon.'
  if (/report limit|reports per day/.test(m))
    return 'You have reached today’s report limit. If someone is in danger, contact a trusted adult or local emergency services now.'
  if (/failed to fetch|network|connection|offline|timed out|timeout/.test(m))
    return 'Connection problem. Please check your internet and try again.'
  if (/only system admin|only super admin|not allowed|permission|forbidden|unauthorized|admin sign-in required/.test(m))
    return 'You do not have permission for this action.'
  if (/valid email|enter a valid|https:\/\//.test(m) && !/http \d|api|worker|supabase/.test(m)) return raw
  // Short, plain sentences from our own friendly server messages may pass;
  // anything technical-looking falls back to the simple message.
  const technical = /http \d|\bapi\b|worker|supabase|vite_|rpc|sql|postgres|stack|fetch|backend|configured|llama|kv\b|exception|undefined|null|json|token|secret|database|server error|internal/
  if (!technical.test(m) && raw.length <= 180 && /^[A-Z]/.test(raw)) return raw
  return fallback
}

export function isBannedError(e: unknown): boolean {
  return /banned|ban\b|suspended/i.test(rawErrorText(e))
}
