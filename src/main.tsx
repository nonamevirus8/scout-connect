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
    : window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  document.documentElement.dataset.theme = theme
} catch { /* storage blocked: CSS default (light) applies */ }

// Separate admin route: /admin (never linked from the public UI).
const isAdmin = window.location.pathname.replace(/\/+$/, '') === '/admin'
createRoot(document.getElementById('root')!).render(
  <StrictMode>{isAdmin ? <Admin /> : <App />}</StrictMode>,
)
