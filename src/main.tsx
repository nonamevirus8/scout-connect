import { StrictMode, lazy, Suspense } from 'react'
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
    window.location.pathname.replace(/\/+$/, '') !== '/admin') {
  window.location.replace(`/admin${window.location.search}${window.location.hash}`)
}

// Separate admin route: /admin (never linked from the public UI).
const isAdmin = ['/admin','/system-admin/login','/super-admin/login','/admin/login','/moderator/login'].includes(window.location.pathname.replace(/\/+$/, ''))
if (isAdmin) {
  const meta = document.createElement('meta')
  meta.name = 'robots'; meta.content = 'noindex, nofollow'
  document.head.appendChild(meta)
  document.title = 'Sign in'
}
createRoot(document.getElementById('root')!).render(
  <StrictMode>{isAdmin
    ? <Suspense fallback={null}><Admin /></Suspense>
    : <App />}</StrictMode>,
)

