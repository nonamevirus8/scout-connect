/** Scout Connect 2.0 master-prompt flags (2026-12-30).
 * Circle target is EXACTLY five members/group; AI is the automated controller.
 * AI moderation is integrated (Worker rules + free Workers AI
 * llama-guard). Owner decision 2026-12-31: Circle ON for staging,
 * exactly five + AI controller. Safeguarding
 * AI control/report-hold is Circle-ONLY; Scout Strangers 1:1 random
 * chat stays (owner correction 2026-12-31). Protections stay:
 * guardian confirmation, bot check, AI
 * warn/block/hold, report-hold, no DMs. Production NOT deployed.
 * Existing supervised-room code/DB is preserved, not deleted. */
export const SCOUT_CIRCLE_ENABLED = true
export const SCOUT_CIRCLE_GROUP_SIZE = 5
export const SCOUT_GROUP_MIN = 5
export const SCOUT_GROUP_MAX = 5
export const SCOUT_REPORT_HOLD_ENABLED = true
/** Server-side AI moderation integrated: rules + Workers AI
 *  @cf/meta/llama-guard-3-8b (free tier), honest fallback status.
 *  Requires Worker deploy with [ai] binding to go live. */
export const AI_MODERATION_ENABLED = true
/** Owner opened the staging gate 2026-12-31 (exactly-5 AI Circle).
 *  Production still needs separate explicit approval. */
export const SAFEGUARDING_GATE_PASSED = true
/** Majority vs unanimous is undecided: null = configurable, no auto-add. */
export const REPLACEMENT_CONSENT_POLICY: 'majority' | 'unanimous' = 'majority' // configurable in Circle Worker env
export const SUPPORT_EMAIL = 'support.scoutandrover.bd@gmail.com'
export const TEAM_EMAIL = 'team.scoutandrover.bd@gmail.com'
/** @deprecated use SUPPORT_EMAIL */
export const SUPPORT_PLACEHOLDER = SUPPORT_EMAIL
