import { API_URL } from './supabase'
import { deviceTokenHeaders } from './deviceToken'

export interface ModResult {
  action: 'allow' | 'warn' | 'block' | 'hold'
  reason: string | null
  aiStatus: string
}

/** Validate a Circle message server-side BEFORE broadcast.
 *  Worker: rules first, then free Workers AI llama-guard; quota
 *  exhaustion falls back to rules with ai_status reported honestly.
 *  Network failure: local contact/link check, then allow degraded
 *  (existing supervised room keeps working; status is surfaced). */
export async function moderateMessage(text: string): Promise<ModResult> {
  if (API_URL) {
    try {
      const r = await fetch(`${API_URL}/api/moderate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...deviceTokenHeaders() },
        body: JSON.stringify({ text }),
      })
      const d = (await r.json().catch(() => null)) as
        { action?: ModResult['action']; reason?: string; ai_status?: string } | null
      if (r.ok && d?.action)
        return { action: d.action, reason: d.reason ?? null, aiStatus: d.ai_status ?? 'unknown' }
    } catch { /* fall through to local check */ }
  }
  if (/\b(?:\+?880|0)1[3-9]\d{8}\b|[\w.+-]+@[\w-]+\.[\w.]+|https?:\/\/|www\./i.test(text))
    return { action: 'warn', aiStatus: 'unavailable_local_rules',
      reason: 'Sharing contact details or links is not allowed. Keep the chat here.' }
  return { action: 'allow', reason: null, aiStatus: 'unavailable_local_rules' }
}
