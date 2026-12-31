/* Tawk.to visibility control (owner direction 2027-01-01).
 * The support bubble must never disturb chat or matching: it is shown
 * only in the corner on Home (/) and Support (/support), minimized so
 * no proactive popup opens, and hidden everywhere else. Explicitly
 * tapping "Live Chat / Open Ticket" in the footer still opens it. */

interface TawkApi {
  maximize?: () => void
  minimize?: () => void
  showWidget?: () => void
  hideWidget?: () => void
  onLoad?: () => void
  onChatMinimized?: () => void
}

declare global {
  interface Window { Tawk_API?: TawkApi }
}

let routeAllowsBubble = false
let userOpenedChat = false
/* Admin live-support switch (server-side, default OFF): the bubble and
 * the footer live-chat action stay off until the owner turns it on in
 * /admin. Fetched from the Worker so every visitor sees the same state. */
let liveSupportEnabled = false

export function isLiveSupportEnabled() { return liveSupportEnabled }

export function setLiveSupportEnabled(enabled: boolean) {
  liveSupportEnabled = enabled
  if (!enabled) userOpenedChat = false
  apply()
}

async function refreshLiveSupport(apiUrl: string | undefined) {
  if (!apiUrl) return
  try {
    const r = await fetch(`${apiUrl}/api/public-config`, { cache: 'no-store' })
    const d = (await r.json().catch(() => ({}))) as { live_support_enabled?: unknown }
    setLiveSupportEnabled(d.live_support_enabled === true)
  } catch { setLiveSupportEnabled(false) }
}

function apply() {
  const visible = liveSupportEnabled && (routeAllowsBubble || userOpenedChat)
  document.body.dataset.tawkVisible = visible ? 'true' : 'false'
  const api = window.Tawk_API
  if (!api) return
  try {
    if (visible) {
      api.showWidget?.()
      // Corner bubble only — never an auto-opened popup. If the user
      // explicitly opened the chat, leave it maximized.
      if (!userOpenedChat) api.minimize?.()
    } else {
      api.minimize?.()
      api.hideWidget?.()
    }
  } catch { /* widget not ready yet; onLoad re-applies */ }
}

/** Call on every route / chat-state change. */
export function setTawkVisible(allowed: boolean) {
  routeAllowsBubble = allowed
  if (!allowed) userOpenedChat = false
  apply()
}

/** Footer "Live Chat / Open Ticket": explicit user action, always opens. */
export function openTawkChat(): boolean {
  if (!liveSupportEnabled) return false
  const api = window.Tawk_API
  if (!api?.maximize) return false
  userOpenedChat = true
  document.body.dataset.tawkVisible = 'true'
  try {
    api.showWidget?.()
    api.maximize()
  } catch { return false }
  return true
}

/** Wire load/minimize callbacks so a late-loading widget obeys the route. */
let tawkInitDone = false
export function initTawkControl(apiUrl?: string) {
  if (tawkInitDone) return
  tawkInitDone = true
  void refreshLiveSupport(apiUrl)
  // Pick up an admin on/off change on every open device without a
  // reload: poll every 30s and refresh when the tab regains focus.
  window.setInterval(() => { void refreshLiveSupport(apiUrl) }, 30000)
  window.addEventListener('focus', () => { void refreshLiveSupport(apiUrl) })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void refreshLiveSupport(apiUrl)
  })
  window.Tawk_API = window.Tawk_API || {}
  const prevOnLoad = window.Tawk_API.onLoad
  window.Tawk_API.onLoad = () => { prevOnLoad?.(); apply() }
  window.Tawk_API.onChatMinimized = () => {
    userOpenedChat = false
    apply()
  }
  apply()
}
