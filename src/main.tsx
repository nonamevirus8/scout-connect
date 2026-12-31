import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import Admin from './components/Admin'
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
createRoot(document.getElementById('root')!).render(
  <StrictMode>{isAdmin ? <Admin /> : <App />}</StrictMode>,
)

// redeploy: fix corrupted staging asset upload (2026-12-31)
console.info("Scout Connect staging build 2026-12-31-fix1");
