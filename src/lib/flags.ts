/** Scout Connect 2.0 master-prompt flags (2026-12-30).
 * Circle target is EXACTLY five members/group, no roster role and no
 * moderator role in the new model; AI is the automated controller.
 * AI moderation is integrated (Worker rules + free Workers AI
 * llama-guard, /api/moderate) but needs staging deploy + migration;
 * the safeguarding gate for youth access has NOT passed, so the new
 * AI-controlled Circle must not be presented or run as operational
 * for youth until that review passes.
 * Existing supervised-room code/DB is preserved, not deleted. */
export const SCOUT_CIRCLE_ENABLED = true
export const SCOUT_CIRCLE_GROUP_SIZE = 5
export const SCOUT_GROUP_MIN = 5
export const SCOUT_GROUP_MAX = 5
/** @deprecated Master prompt removes the roster role. */
export const SCOUT_ROSTER_LEADERS_PER_GROUP = 0
export const SCOUT_REPORT_HOLD_ENABLED = true
/** Server-side AI moderation integrated: rules + Workers AI
 *  @cf/meta/llama-guard-3-8b (free tier), honest fallback status.
 *  Requires Worker deploy with [ai] binding to go live. */
export const AI_MODERATION_ENABLED = true
/** Youth access stays gated until safeguarding review passes. */
export const SAFEGUARDING_GATE_PASSED = false
/** Majority vs unanimous is undecided: null = configurable, no auto-add. */
export const REPLACEMENT_CONSENT_POLICY: 'majority' | 'unanimous' | null = null
export const SUPPORT_PLACEHOLDER = '[support email placeholder]'
