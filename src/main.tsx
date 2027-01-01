import { Component, StrictMode, lazy, Suspense, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
// Admin is code-split: its code never ships in the public bundle.
const Admin = lazy(() => import('./components/Admin'))
import './styles.css'

// Apply the persisted theme before first paint to avoid a flash.
try {
  const saved = localStorage.getItem('scout-connect.theme')
  const theme = saved === 'dark' || saved === 'light'
    ? saved
    : 'dark' // Home.pdf theme is the site default; Light mode toggle stays
  document.documentElement.dataset.theme = theme
} catch { document.documentElement.dataset.theme = 'dark' }

// Supabase may fall back to Site URL (homepage) if redirect config
// drifts. Rescue auth hash/query before rendering public App.
const authHash = new URLSearchParams(window.location.hash.replace(/^#/, ''))
const authQuery = new URLSearchParams(window.location.search)
const hasAdminAuthReturn = Boolean(authHash.get('access_token') ||
  authHash.get('error_description') || authQuery.get('error_description'))
if (hasAdminAuthReturn &&
    !['/admin','/staff-invite'].includes(window.location.pathname.replace(/\/+$/, ''))) {
  window.location.replace(`/admin${window.location.search}${window.location.hash}`)
}

// Separate admin route: /admin (never linked from the public UI).
const isAdmin = ['/admin','/system-admin/login','/super-admin/login','/admin/login','/moderator/login','/staff-invite'].includes(window.location.pathname.replace(/\/+$/, ''))
if (isAdmin) {
  const meta = document.createElement('meta')
  meta.name = 'robots'; meta.content = 'noindex, nofollow'
  document.head.appendChild(meta)
  document.title = 'Sign in'
}
/** Friendly fallback: users never see stack traces or technical errors. */
class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    if (!this.state.failed) return this.props.children
    return (
      <main style={{ minHeight: '100dvh', display: 'grid', placeItems: 'center', padding: 24 }}>
        <section style={{ maxWidth: 420, textAlign: 'center' }}>
          <img src="/logo.png" alt="" width="96" height="96" />
          <h1>Something went wrong</h1>
          <p>Please reload the page. If it keeps happening, try again in a little while.</p>
          <p>
            <button type="button" onClick={() => window.location.reload()}>Reload</button>{' '}
            <a href="/">Go to Home</a>
          </p>
        </section>
      </main>
    )
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode><ErrorBoundary>{isAdmin
    ? <Suspense fallback={<p role="status" style={{ padding: 24, textAlign: 'center' }}>Loading…</p>}><Admin /></Suspense>
    : <App />}</ErrorBoundary></StrictMode>,
)

