const KEY = 'scout-connect.device_token'

/** Persistent anonymous identity: random UUID in localStorage, no login.
 * Clearing localStorage = brand-new member (accepted tradeoff, stated in terms). */
export function getDeviceToken(): string {
  try {
    const existing = localStorage.getItem(KEY)
    if (existing && /^[0-9a-f-]{36}$/i.test(existing)) return existing
    const token = crypto.randomUUID()
    localStorage.setItem(KEY, token)
    return token
  } catch {
    return crypto.randomUUID() // storage blocked: session-only identity
  }
}

/** Every API/RPC call carries the token so the backend can identify the member
 * without any real name, birthdate or contact detail ever being collected. */
export function deviceTokenHeaders(): Record<string, string> {
  return { 'x-device-token': getDeviceToken() }
}
