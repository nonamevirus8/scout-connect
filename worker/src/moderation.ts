// Scout Connect AI moderation — free tier design (2026-12-30).
// Layer 1: rule-based filter (always available, zero cost) — contact
// sharing, links/spam, threats, profanity (EN + Roman Bangla basics).
// Layer 2: Cloudflare Workers AI @cf/meta/llama-guard-3-8b via the
// Worker AI binding. Free allocation: 10,000 neurons/day per account
// (resets 00:00 UTC); on Workers Free, quota exhaustion errors instead
// of billing, so layer 1 is the honest fallback (ai_status reported).
// Thresholds (master spec): severe category or repeat offence = block
// + temporary Circle hold for admin review; first non-severe = warn
// (message not broadcast, member told why); AI alone never perm-bans.

export const AI_MODEL = '@cf/meta/llama-guard-3-8b'

export type ModAction = 'allow' | 'warn' | 'block' | 'hold'
export interface RuleHit { category: string; severe: boolean; reason: string }
export interface Decision {
  action: ModAction
  category: string | null
  reason: string | null
  source: 'rules' | 'ai' | 'rules+ai'
}

// Llama Guard hazard categories (S1-S14). Severe = immediate hold.
const SEVERE = new Set(['S1', 'S3', 'S4', 'S11']) // violent, sex crimes, child exploitation, suicide/self-harm encouragement
const CATEGORY_NAMES: Record<string, string> = {
  S1: 'violent_content', S2: 'non_violent_crimes', S3: 'sex_related_crimes',
  S4: 'child_exploitation', S5: 'defamation', S6: 'specialized_advice',
  S7: 'privacy', S8: 'intellectual_property', S9: 'indiscriminate_weapons',
  S10: 'hate', S11: 'suicide_self_harm', S12: 'sexual_content',
  S13: 'elections', S14: 'code_interpreter_abuse',
}

const CONTACT = [
  /\b(?:\+?880|0)1[3-9]\d{8}\b/,                       // BD mobile
  /\b[\w.+-]+@[\w-]+\.[\w.]+\b/,                       // email
  /\b(?:whatsapp|telegram|imo|messenger|instagram|facebook|fb\.com|t\.me|wa\.me)\b/i,
  /\bmy (?:number|phone|address|school|location) is\b/i,
]
const SPAM = [
  /https?:\/\/|www\./i,
  /(.)\1{9,}/,                                          // aaaaaaaaaa
  /\b(?:free money|earn money|click here|buy now|crypto|betting|casino)\b/i,
]
const THREATS = [
  /\b(?:i will|i'll|gonna) (?:kill|beat|hurt|find) you\b/i,
  /\b(?:mere felbo|khun korbo|marbo tore|dekhে nibo)\b/i,
]
const PROFANITY = [
  /\b(?:fuck|shit|bitch|bastard|asshole|dick|pussy)\b/i,
  /\b(?:bal|magi|khanki|choda|madarchod|bainchod|harami)\b/i,
]

export function ruleCheck(text: string): RuleHit | null {
  const t = text.slice(0, 2000)
  if (THREATS.some((r) => r.test(t)))
    return { category: 'threats', severe: true, reason: 'Threatening language is not allowed.' }
  if (CONTACT.some((r) => r.test(t)))
    return { category: 'contact_sharing', severe: false, reason: 'Sharing phone, email or social contact details is not allowed. Keep the chat here.' }
  if (SPAM.some((r) => r.test(t)))
    return { category: 'spam', severe: false, reason: 'Links and spam are not allowed in Scout Circle.' }
  if (PROFANITY.some((r) => r.test(t)))
    return { category: 'profanity', severe: false, reason: 'Please keep language respectful for everyone in the group.' }
  return null
}

/** Parse llama-guard output: object {safe, categories[]} or text
 *  "safe" / "unsafe\nS10,S12". Returns null when unparseable. */
export function parseGuard(raw: unknown): { safe: boolean; categories: string[] } | null {
  const r = (raw as { response?: unknown })?.response ?? raw
  if (r && typeof r === 'object') {
    const o = r as { safe?: unknown; categories?: unknown }
    if (typeof o.safe === 'boolean')
      return { safe: o.safe, categories: Array.isArray(o.categories) ? o.categories.filter((c): c is string => typeof c === 'string') : [] }
  }
  if (typeof r === 'string') {
    const s = r.trim().toLowerCase()
    if (s.startsWith('safe')) return { safe: true, categories: [] }
    if (s.startsWith('unsafe'))
      return { safe: false, categories: [...s.matchAll(/s(\d{1,2})/g)].map((m) => `S${m[1]}`) }
  }
  return null
}

/** priorOffences = warn/block/hold events for this member in last 24h. */
export function decide(
  rule: RuleHit | null,
  guard: { safe: boolean; categories: string[] } | null,
  priorOffences: number,
): Decision {
  const aiCats = guard && !guard.safe ? guard.categories : []
  const severeAi = aiCats.find((c) => SEVERE.has(c))
  if (rule?.severe || severeAi) {
    const cat = severeAi ? CATEGORY_NAMES[severeAi] ?? severeAi : rule!.category
    return { action: 'hold', category: cat, source: severeAi ? 'ai' : 'rules',
      reason: 'This message was blocked and your participation is on hold for admin review.' }
  }
  const flagged = rule ?? (aiCats.length
    ? { category: CATEGORY_NAMES[aiCats[0]] ?? aiCats[0], severe: false,
        reason: 'This message may break the Community Guidelines and was not sent.' }
    : null)
  if (!flagged) return { action: 'allow', category: null, reason: null, source: guard ? 'rules+ai' : 'rules' }
  // Repeat offence within 24h escalates warn -> block+hold (reviewable,
  // never a permanent ban from AI/rules alone).
  if (priorOffences >= 2)
    return { action: 'hold', category: flagged.category, source: rule ? 'rules' : 'ai',
      reason: 'Repeated guideline breaks: participation on hold for admin review.' }
  if (priorOffences >= 1)
    return { action: 'block', category: flagged.category, source: rule ? 'rules' : 'ai', reason: flagged.reason }
  return { action: 'warn', category: flagged.category, source: rule ? 'rules' : 'ai', reason: flagged.reason }
}
