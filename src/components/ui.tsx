import { useEffect, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react'
import { SUPPORT_EMAIL, TEAM_EMAIL } from '../lib/flags'
import { openTawkChat } from '../lib/tawk'
import { API_URL } from '../lib/supabase'

export function Button({ variant = 'primary', ...p }:
  ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'ghost' | 'danger' }) {
  return <button type="button" {...p} className={`${variant} ${p.className ?? ''}`} />
}
export function Card({ children, label }: { children: ReactNode; label?: string }) {
  return <section className="card" aria-label={label}>{children}</section>
}
export function Pill({ active, ...p }: ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean }) {
  return <button type="button" aria-pressed={!!active} {...p} className={`pill${active ? ' active' : ''}`} />
}
export function TextField({ label, error, ...p }:
  InputHTMLAttributes<HTMLInputElement> & { label: string; error?: string }) {
  const id = p.id ?? `f-${label.replace(/\W+/g, '-').toLowerCase()}`
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input id={id} aria-invalid={!!error} aria-describedby={error ? `${id}-err` : undefined} {...p} />
      {error && <p className="field-error" id={`${id}-err`} role="alert">{error}</p>}
    </div>
  )
}
export function Checkbox({ label, ...p }:
  InputHTMLAttributes<HTMLInputElement> & { label: ReactNode }) {
  return <label className="check"><input type="checkbox" {...p} /><span>{label}</span></label>
}
export function ThemeToggle({ theme, onToggle }: { theme: 'light' | 'dark'; onToggle: () => void }) {
  return (
    <button type="button" className="theme-pill"
      aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
      aria-pressed={theme === 'dark'} onClick={onToggle}>
      {theme === 'dark' ? '☀ Light' : '☾ Dark'}
    </button>
  )
}
export function Notice({ kind = 'info', children }: { kind?: 'info' | 'error' | 'success'; children: ReactNode }) {
  return <p className={`notice ${kind}`} role={kind === 'error' ? 'alert' : 'status'}>{children}</p>
}
export function Modal({ title, onClose, children }:
  { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="modal-backdrop" role="presentation" onClick={onClose}>
      <div className="modal sheet" role="dialog" aria-modal="true" aria-label={title}
        onClick={(e) => e.stopPropagation()}>
        <div className="modal-head"><h2>{title}</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>×</button></div>
        {children}
        <Button onClick={onClose}>Close</Button>
      </div>
    </div>
  )
}
export function ChatBubble({ mine, children }: { mine?: boolean; children: ReactNode }) {
  return <div className={`bubble${mine ? ' mine' : ''}`}>{children}</div>
}
export function TimerPill({ label }: { label: string }) {
  return <span className="timer-pill" role="timer" aria-label={`Time remaining ${label}`}>{label}</span>
}
export function ParticipantRow({ name, detail, action }:
  { name: string; detail?: string; action?: ReactNode }) {
  return <li className="participant-row"><span>★ {name}{detail ? ` · ${detail}` : ''}</span>{action}</li>
}
export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="empty-state"><h3>{title}</h3>{children}</div>
}
export function Skeleton({ label = 'Loading' }: { label?: string }) {
  return <div className="skeleton" role="status" aria-label={label} aria-busy="true" />
}
export function Header({ theme, onToggleTheme, navigate, path = '/' }: {
  theme: 'light' | 'dark'; onToggleTheme: () => void
  navigate: (path: string) => void; path?: string
}) {
  const links: Array<[string, string]> = [
    ['/scout-strangers', 'Strangers'], ['/scout-circle', 'Circle'],
    ['/about', 'About'], ['/safety', 'Safety'], ['/support', 'Support'],
  ]
  return (
    <header className="site-header">
      <button type="button" className="brand brand-btn" onClick={() => navigate('/')}
        aria-label="Scout Connect home">
        <img className="logo-img brand-logo" src="/logo.png" alt="" width="40" height="40" /><strong>Scout Connect</strong>
      </button>
      <ThemeToggle theme={theme} onToggle={onToggleTheme} />
      <nav aria-label="Main" className="header-nav">
        {links.map(([href, label]) => (
          <button key={href} type="button" className={path === href ? 'active' : ''}
            aria-current={path === href ? 'page' : undefined}
            onClick={() => navigate(href)}>{label}</button>
        ))}
      </nav>
    </header>
  )
}
/** Matching screen (owner design 6_Matching.png): logo stays upright
 * in the centre, double orange/green ring rotates/pulses around it,
 * small real online count below, Cancel button. online=null shows an
 * honest unavailable line — never a fake count. Real matching only. */
export function MatchingWait({ title, online, onlineLabel = 'online', onCancel, children }: {
  title: string; online: number | null; onlineLabel?: string
  onCancel?: () => void; children?: ReactNode
}) {
  return (
    <div className="matching-wait" role="status" aria-live="polite">
      <div className="matching-ring" aria-hidden="true">
        <span className="ring-outer" /><span className="ring-inner" />
        <img className="matching-logo brand-logo" src="/logo.png" alt="" width="104" height="104" />
      </div>
      <h2>{title}</h2>
      <p className="online-count">
        {online != null
          ? <><span className="online-dot" aria-hidden="true" /><strong>{online.toLocaleString()}</strong> {onlineLabel}</>
          : <span className="muted">Online count unavailable right now</span>}
      </p>
      {children}
      {onCancel && <button type="button" className="ghost matching-cancel" onClick={onCancel}>Cancel</button>}
    </div>
  )
}
const CONTACTS = [
  { label: 'Customer Support & Help Desk', email: SUPPORT_EMAIL },
  { label: 'Official & Team Inquiries', email: TEAM_EMAIL },
] as const

export function Footer({ navigate }: { navigate: (path: string) => void }) {
  const links: Array<[string, string]> = [
    ['/about', 'About'], ['/how-it-works', 'How It Works'], ['/safety', 'Safety'],
    ['/guidelines', 'Community Guidelines'], ['/privacy', 'Privacy'],
    ['/terms', 'Terms'], ['/support', 'Support'], ['/contact', 'Contact'], ['/status', 'Status'],
  ]
  const [copied, setCopied] = useState<string | null>(null)
  const [socialLinks, setSocialLinks] = useState<Array<{label:string;url:string}>>([])
  // Admin changes (social links, live support) are server-side in KV;
  // poll + refresh on focus so every open device picks them up without
  // a reload (within ~30s, instantly when the tab regains focus).
  useEffect(() => {
    if (!API_URL) return
    let live = true
    const load = () => {
      fetch(`${API_URL}/api/public-config`, { cache: 'no-store' })
        .then((r) => r.json()).then((d) => {
          if (live && Array.isArray(d.social_links)) {
            setSocialLinks(d.social_links.filter((l: {url?:string}) =>
              typeof l?.url === 'string' && l.url.startsWith('https://')))
          }
        }).catch(() => { /* footer simply shows no social links */ })
    }
    load()
    const id = window.setInterval(load, 30000)
    const onFocus = () => load()
    const onVisible = () => { if (document.visibilityState === 'visible') load() }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      live = false
      window.clearInterval(id)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])

  async function copyEmail(email: string) {
    try {
      await navigator.clipboard.writeText(email)
    } catch {
      const ta = document.createElement('textarea')
      ta.value = email; ta.style.position = 'fixed'; ta.style.opacity = '0'
      document.body.appendChild(ta); ta.select()
      document.execCommand('copy'); ta.remove()
    }
    setCopied(email)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(null), 2000)
  }

  function openLiveChat() {
    if (!openTawkChat()) { window.location.href = `mailto:${SUPPORT_EMAIL}?subject=Support%20Ticket` }
  }

  return (
    <footer className="site-footer">
      <section className="contact-support" aria-labelledby="contact-support-title">
        <h2 id="contact-support-title">Contact &amp; Support</h2>
        <div className="contact-grid">
          {CONTACTS.map(({ label, email }) => (
            <div className="contact-card" key={email}>
              <h3>{label}</h3>
              <a className="contact-email" href={`mailto:${email}`}>{email}</a>
              <button type="button" className="ghost small contact-copy"
                onClick={() => copyEmail(email)} aria-live="polite">
                {copied === email ? 'Copied!' : 'Copy'}
              </button>
            </div>
          ))}
        </div>
        <button type="button" className="primary contact-live-chat" onClick={openLiveChat}>
          Live Chat / Open Ticket
        </button>
      </section>
      {socialLinks.length > 0 && (
        <nav aria-label="Social media">
          {socialLinks.map((link) => (
            <a key={link.url} className="footer-link" href={link.url}
              target="_blank" rel="noopener noreferrer">{link.label}</a>
          ))}
        </nav>)}
      <nav aria-label="Footer">
        {links.map(([path, label]) => (
          <button key={path} type="button" className="footer-link" onClick={() => navigate(path)}>{label}</button>
        ))}
      </nav>
      <p className="muted small">© 2026 Scout Connect · Strangers Today. Scouts Forever.</p>
    </footer>
  )
}
