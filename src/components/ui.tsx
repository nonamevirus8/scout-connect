import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode } from 'react'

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
      {theme === 'dark' ? 'Light mode' : 'Dark mode'}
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
export function Header({ theme, onToggleTheme, navigate, stats }: {
  theme: 'light' | 'dark'; onToggleTheme: () => void
  navigate: (path: string) => void
  stats?: { friends: number | null; online: number | null }
}) {
  return (
    <header className="site-header">
      <button type="button" className="brand brand-btn" onClick={() => navigate('/')}
        aria-label="Scout Connect home">
        <span className="logo-star" aria-hidden="true">⚜</span><strong>Scout Connect</strong>
      </button>
      {stats?.online != null && (
        <div className="header-stats" aria-label="Live community counters">
          <span><span className="online-dot" aria-hidden="true" />
            <strong>{stats.online}</strong> online</span>
        </div>
      )}
      <nav aria-label="Main" className="header-nav">
        <button type="button" className="header-faq" onClick={() => navigate('/')}>Home</button>
        <button type="button" className="header-faq" onClick={() => navigate('/safety')}>Safety</button>
        <button type="button" className="header-faq" onClick={() => navigate('/guidelines')}>Guidelines</button>
        <button type="button" className="header-faq" onClick={() => navigate('/how-it-works')}>Help</button>
      </nav>
      <ThemeToggle theme={theme} onToggle={onToggleTheme} />
    </header>
  )
}
export function Footer({ navigate }: { navigate: (path: string) => void }) {
  const links: Array<[string, string]> = [
    ['/how-it-works', 'How It Works'], ['/safety', 'Safety'],
    ['/guidelines', 'Community Guidelines'], ['/privacy', 'Privacy'],
    ['/terms', 'Terms'], ['/contact', 'Contact'], ['/status', 'Status'],
  ]
  return (
    <footer className="site-footer">
      <nav aria-label="Footer">
        {links.map(([path, label]) => (
          <button key={path} type="button" className="footer-link" onClick={() => navigate(path)}>{label}</button>
        ))}
      </nav>
      <p className="muted small">© 2026 Scout Connect. All rights reserved. · Two Strangers. One Scout Connection.</p>
    </footer>
  )
}
