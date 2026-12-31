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

// Separate admin route: /admin (never linked from the public UI).
const isAdmin = window.location.pathname.replace(/\/+$/, '') === '/admin'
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

// redeploy: fix corrupted staging asset upload (2026-12-31)
console.info("Scout Connect staging build 2026-12-31-fix1");
