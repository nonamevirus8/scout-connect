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
  unit_code?: string | null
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

export interface LeaderRow {
  unit_code: string
  active_members: number
  chats: number
  week_start?: string | null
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
    unit_code: str(row, 'unit_code') ?? fallback.unit_code ?? null,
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
    scoutsOnline: num(row, 'scouts_online', 'online', 'online_now', 'members_online'),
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

export function errorMessage(e: unknown, fallback = 'Something went wrong. Please try again.'): string {
  if (e instanceof Error && e.message) return e.message
  if (e && typeof e === 'object' && 'message' in e) {
    const m = (e as { message?: unknown }).message
    if (typeof m === 'string' && m) return m
  }
  return fallback
}

export function isBannedError(e: unknown): boolean {
  return /banned|ban\b|suspended/i.test(errorMessage(e, ''))
}
