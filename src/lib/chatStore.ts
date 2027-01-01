/* Conversation-scoped local history for 1:1 chat.
 *
 * Privacy rule (standing): chat messages are NEVER stored on our
 * servers. History therefore lives only on each participant's own
 * device, keyed by conversation (match) id, so a refresh or leaving
 * and returning restores the same conversation on that device, and a
 * new conversation (Next) can never show the old one's messages.
 * The two devices converge to identical history through the realtime
 * sync protocol in RoverChat (ack + retry + sync-request/response),
 * not through a server message table. */

export interface ChatMsg {
  id: string
  mine: boolean
  /** Sender member id (sync protocol derives `mine` from this). */
  sender?: string
  text: string
  /** Sender timestamp (ms). Ordering key with seq as tie-break. */
  at: number
  /** Per-sender sequence number. */
  seq: number
  /** mine only: partner acknowledged receipt. */
  delivered?: boolean
  /** mine only: partner read it. */
  seen?: boolean
  /** mine only: delivery failed after retries; tap to retry. */
  failed?: boolean
}

export interface ChatSnapshot {
  messages: ChatMsg[]
  reactions: Record<string, Record<string, string>>
  mySeq: number
  unread: number
}

const PREFIX = 'scout-connect.chat.'
const MAX_MESSAGES = 500

export function chatKey(matchId: string): string {
  return PREFIX + matchId
}

/** Dedupe by id (delivered/seen flags merge as OR) and order by
 *  (at, seq, id) so both devices render identical history. */
export function mergeMessages(a: ChatMsg[], b: ChatMsg[]): ChatMsg[] {
  const byId = new Map<string, ChatMsg>()
  for (const m of [...a, ...b]) {
    if (!m || typeof m.id !== 'string' || typeof m.text !== 'string') continue
    const prev = byId.get(m.id)
    if (!prev) { byId.set(m.id, { ...m }); continue }
    prev.delivered = prev.delivered || m.delivered
    prev.seen = prev.seen || m.seen
    if (m.delivered || m.seen) prev.failed = false
  }
  return [...byId.values()]
    .sort((x, y) => x.at - y.at || x.seq - y.seq || x.id.localeCompare(y.id))
    .slice(-MAX_MESSAGES)
}

export function loadChat(matchId: string): ChatSnapshot {
  try {
    const raw = localStorage.getItem(chatKey(matchId))
    if (!raw) return { messages: [], reactions: {}, mySeq: 0, unread: 0 }
    const p = JSON.parse(raw) as Partial<ChatSnapshot>
    const messages = mergeMessages([], Array.isArray(p.messages) ? p.messages : [])
    return {
      messages,
      reactions: p.reactions && typeof p.reactions === 'object' ? p.reactions : {},
      mySeq: typeof p.mySeq === 'number' ? p.mySeq : messages.filter((m) => m.mine).length,
      unread: typeof p.unread === 'number' ? p.unread : 0,
    }
  } catch {
    return { messages: [], reactions: {}, mySeq: 0, unread: 0 }
  }
}

export function saveChat(matchId: string, snap: ChatSnapshot): void {
  try {
    localStorage.setItem(chatKey(matchId), JSON.stringify({
      messages: snap.messages.slice(-MAX_MESSAGES),
      reactions: snap.reactions,
      mySeq: snap.mySeq,
      unread: snap.unread,
    }))
  } catch { /* storage full/blocked: live chat still works */ }
}

export function clearChat(matchId: string): void {
  try { localStorage.removeItem(chatKey(matchId)) } catch { /* ignore */ }
}

/** Active conversation resume (refresh / leave-and-return). Stores only
 *  ids and display names — never message text (that is in chatKey). */
const ACTIVE_KEY = 'scout-connect.active-chat'
export interface ActiveChat {
  matchId: string
  partnerPseudonym: string
  partnerCountry: string
  startedAt: string
  friended: boolean
}
export function saveActiveChat(a: ActiveChat | null): void {
  try {
    if (a) localStorage.setItem(ACTIVE_KEY, JSON.stringify(a))
    else localStorage.removeItem(ACTIVE_KEY)
  } catch { /* ignore */ }
}
export function loadActiveChat(): ActiveChat | null {
  try {
    const raw = localStorage.getItem(ACTIVE_KEY)
    if (!raw) return null
    const p = JSON.parse(raw) as ActiveChat
    return p && typeof p.matchId === 'string' && p.matchId ? p : null
  } catch { return null }
}
