import { useEffect, useRef, useState } from 'react'
import { API_URL } from '../lib/supabase'

declare global {
  interface Window {
    turnstile?: {
      render: (el: HTMLElement, opts: Record<string, unknown>) => string
      reset: (id?: string) => void
      remove?: (id?: string) => void
    }
  }
}

const SITE_KEY = import.meta.env.VITE_TURNSTILE_SITE_KEY as string | undefined
export const turnstileConfigured = Boolean(SITE_KEY)

/** Cloudflare Turnstile widget. Tokens are single-use: the parent passes a
 * changing `resetKey` (via React `key`) to get a fresh widget after use. */
export default function Turnstile({ onToken }: { onToken: (t: string | null) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [status, setStatus] = useState<'verifying' | 'verified' | 'retrying'>('verifying')
  const cb = useRef(onToken)
  cb.current = onToken

  useEffect(() => {
    if (!SITE_KEY || !ref.current) { cb.current(null); return }
    let cancelled = false
    let widgetId: string | undefined
    let retryTimer: number | undefined
    const render = () => {
      if (cancelled || !ref.current || !window.turnstile) return
      ref.current.innerHTML = ''
      widgetId = window.turnstile.render(ref.current, {
        sitekey: SITE_KEY,
        // Owner 2027-01-01: the Cloudflare verify box must be VISIBLE
        // in the gap at the bottom of the matching screen (it was
        // interaction-only/invisible, leaving a big empty space).
        // Compact professional box, never its own page.
        appearance: 'always',
        size: 'normal',
        callback: (t: string) => { setStatus('verified'); cb.current(t) },
        'expired-callback': () => { setStatus('verifying'); cb.current(null); if (widgetId) window.turnstile?.reset(widgetId) },
        'timeout-callback': () => { setStatus('retrying'); cb.current(null); if (widgetId) window.turnstile?.reset(widgetId) },
        // A transient challenge error must not leave the widget stuck on
        // "Verifying…" forever: reset it so a fresh token is issued.
        'error-callback': () => {
          setStatus('retrying')
          cb.current(null)
          retryTimer = window.setTimeout(() => { if (!cancelled && widgetId) window.turnstile?.reset(widgetId) }, 1500)
        },
      })
    }
    const cleanup = () => {
      cancelled = true
      if (retryTimer) window.clearTimeout(retryTimer)
      if (widgetId) { try { window.turnstile?.remove?.(widgetId) } catch { /* ignore */ } }
    }
    if (window.turnstile) { render(); return cleanup }
    const existing = document.querySelector<HTMLScriptElement>('script[data-turnstile]')
    if (existing) {
      existing.addEventListener('load', render)
      return () => { cleanup(); existing.removeEventListener('load', render) }
    }
    const s = document.createElement('script')
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'
    s.async = true
    s.dataset.turnstile = '1'
    s.onload = render
    s.onerror = () => { setStatus('retrying'); cb.current(null) }
    document.head.appendChild(s)
    return cleanup
  }, [])

  if (!SITE_KEY) {
    return (
      <p className="notice" role="alert">
        Verification is unavailable right now. Please try again soon.
      </p>
    )
  }
  return (
    <div className="turnstile-wrap">
      <div ref={ref} className="turnstile" aria-label="Cloudflare verification" />
      <p className="turnstile-status" role="status">
        {status === 'verified' ? '✓ Verified — matching starts automatically'
          : status === 'retrying' ? 'Verification hit a snag — retrying…'
          : 'Verifying with Cloudflare…'}
      </p>
    </div>
  )
}

/** Verify a queue-entry token server-side (Worker holds the secret key). */
export async function verifyTurnstileToken(token: string): Promise<void> {
  if (!API_URL) throw new Error('Verification is unavailable right now. Please try again soon.')
  const r = await fetch(`${API_URL}/api/turnstile/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  })
  if (!r.ok) {
    const e = (await r.json().catch(() => ({}))) as { error?: string }
    throw new Error(e.error ?? 'Bot check failed. Please complete the verification again.')
  }
}
