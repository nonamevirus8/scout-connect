import { useState } from 'react'

/* Simple entry style (user reference 2026-12-31, own Scout identity):
 * "Before you start" rules, Who do you want to meet? Worldwide /
 * Only Bangladesh toggle, optional interests. No name or code. */

export type MeetPreference = 'worldwide' | 'bangladesh'
export const INTERESTS = ['Camping', 'Hiking', 'Music', 'Books', 'Sports', 'Tech', 'Nature', 'Photography']

const STRANGER_RULES: Array<[string, string]> = [
  ['AGE 18+', 'You must be 18 or older (Rovers 18–25). If you are younger, please leave.'],
  ['RESPECT', 'Be kind. No harassment, hate or threats.'],
  ['CLEAN', 'No sexual content, spam or advertising.'],
  ['PRIVATE', 'Pseudonyms only — never share name, school, address or contact details.'],
  ['NO ADS', 'No promotion, selling or off-platform links.'],
  ['HUMANS ONLY', 'No bots, no impersonation. One quick check a day keeps bots out.'],
  ['REPORT', 'Report rule breakers — reviewed by a person; strikes, restriction or ban can follow.'],
  ['WARNINGS', 'Warnings lead to restriction or a ban after review.'],
]
const CIRCLE_RULES: Array<[string, string]> = [
  ['GUARDIAN', 'Your guardian knows you are joining Scout Circle.'],
  ['RESPECT', 'Be kind to your group of five. No harassment or threats.'],
  ['CLEAN', 'Keep language clean — AI moderation checks every message.'],
  ['PRIVATE', 'Pseudonyms only — never share name, school, address or photos.'],
  ['NO ADS', 'No promotion, links or contact sharing.'],
  ['HUMANS ONLY', 'No bots. One quick check a day keeps bots out.'],
  ['REPORT', 'Reporting puts a member on hold until admin review.'],
  ['WARNINGS', 'Warnings lead to a hold, restriction or ban after review.'],
]

export function BeforeYouStart({ pool }: { pool: 'rover' | 'scout' }) {
  const rules = pool === 'rover' ? STRANGER_RULES : CIRCLE_RULES
  return (
    <section className="before-start" aria-label="Before you start">
      <h2>Before you start</h2>
      <ul className="rules-list">
        {rules.map(([title, text]) => (
          <li key={title}><strong>{title}</strong><span>{text}</span></li>
        ))}
      </ul>
    </section>
  )
}

export function MeetPreferencePicker({ value, onChange, interests, onInterests }: {
  value: MeetPreference
  onChange: (v: MeetPreference) => void
  interests: string[]
  onInterests: (v: string[]) => void
}) {
  const [showInterests, setShowInterests] = useState(interests.length > 0)
  return (
    <div className="meet-prefs">
      <p className="meet-title" id="meet-title">Who do you want to meet?</p>
      <div className="meet-toggle" role="group" aria-labelledby="meet-title">
        <button type="button" aria-pressed={value === 'worldwide'}
          className={value === 'worldwide' ? 'meet-opt active' : 'meet-opt'}
          onClick={() => onChange('worldwide')}>🌍 Worldwide</button>
        <button type="button" aria-pressed={value === 'bangladesh'}
          className={value === 'bangladesh' ? 'meet-opt active' : 'meet-opt'}
          onClick={() => onChange('bangladesh')}>🇧🇩 Only Bangladesh</button>
      </div>
      <div className="interest-row">
        <span>Match by interests <span className="muted">(optional)</span></span>
        <button type="button" className="ghost small" onClick={() => setShowInterests((s) => !s)}>
          {showInterests ? 'Hide' : 'Add'}</button>
      </div>
      {showInterests && (
        <div className="interest-chips">
          {INTERESTS.map((i) => (
            <button key={i} type="button" aria-pressed={interests.includes(i)}
              className={interests.includes(i) ? 'chip active' : 'chip'}
              onClick={() => onInterests(interests.includes(i)
                ? interests.filter((x) => x !== i) : [...interests, i].slice(0, 5))}>{i}</button>
          ))}
        </div>
      )}
    </div>
  )
}
