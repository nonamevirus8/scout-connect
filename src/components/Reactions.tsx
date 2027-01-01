/* Tap-a-message reactions, shared by 1:1 chat and group chat.
 * Tap the other person's message bubble -> emoji picker opens under it.
 * Pick one reaction per person per message; tapping the same emoji (or
 * your chip) removes it, picking another replaces it. Counts show as
 * small chips under the bubble, like social apps. */

export const REACTIONS = [
  { kind: 'heart', emoji: '❤️', label: 'Love' },
  { kind: 'like', emoji: '👍', label: 'Like' },
  { kind: 'laugh', emoji: '😂', label: 'Laugh' },
  { kind: 'wow', emoji: '😮', label: 'Wow' },
  { kind: 'clap', emoji: '👏', label: 'Clap' },
  { kind: 'fire', emoji: '🔥', label: 'Fire' },
] as const

export type ReactionKind = (typeof REACTIONS)[number]['kind']

export function isReactionKind(v: unknown): v is ReactionKind {
  return typeof v === 'string' && REACTIONS.some((r) => r.kind === v)
}

/** counts + my kind from a { personKey: kind } map. */
export function reactionSummary(
  byPerson: Record<string, string> | undefined,
  myKey: string,
): { counts: Partial<Record<ReactionKind, number>>; mine: ReactionKind | null } {
  const counts: Partial<Record<ReactionKind, number>> = {}
  let mine: ReactionKind | null = null
  for (const [person, kind] of Object.entries(byPerson ?? {})) {
    if (!isReactionKind(kind)) continue
    counts[kind] = (counts[kind] ?? 0) + 1
    if (person === myKey) mine = kind
  }
  return { counts, mine }
}

export function MessageReactions({ counts, mine, pickerOpen, onPick }: {
  counts: Partial<Record<ReactionKind, number>>
  mine: ReactionKind | null
  pickerOpen: boolean
  /** kind = set/replace my reaction, null = remove it. */
  onPick: (kind: ReactionKind | null) => void
}) {
  const chips = REACTIONS.filter((r) => (counts[r.kind] ?? 0) > 0)
  if (!pickerOpen && chips.length === 0) return null
  return (
    <div className="msg-reactions">
      {pickerOpen && (
        <div className="reaction-picker" role="group" aria-label="React to this message">
          {REACTIONS.map((r) => (
            <button key={r.kind} type="button" className={mine === r.kind ? 'picked' : ''}
              aria-label={`${r.label} reaction`} aria-pressed={mine === r.kind}
              onClick={() => onPick(mine === r.kind ? null : r.kind)}>
              {r.emoji}
            </button>
          ))}
        </div>
      )}
      {chips.length > 0 && (
        <div className="reaction-chips">
          {chips.map((r) => (
            <button key={r.kind} type="button" className={mine === r.kind ? 'chip mine' : 'chip'}
              aria-label={`${r.label}: ${counts[r.kind]}${mine === r.kind ? ', tap to remove yours' : ''}`}
              aria-pressed={mine === r.kind}
              onClick={() => onPick(mine === r.kind ? null : r.kind)}>
              {r.emoji} {counts[r.kind]}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
