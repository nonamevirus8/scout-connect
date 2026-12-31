# Scout Connect — Safeguarding Review Checklist

**Status: GATE NOT PASSED (2026-12-31).** `SAFEGUARDING_GATE_PASSED = false`
in `src/lib/flags.ts` and must stay `false` until every "gate criteria" item
below is checked off with evidence and the owner explicitly approves flipping
it. Youth (Scout pool / Scout Circle) access stays gated until then. This
document is a checklist for that review, not evidence that it has happened.

Scope: Scout Circle (under-18 pool) first; Rover pool (18–25) items are noted
where they share controls. Nothing here authorises a production deploy or a
production SQL run.

## ⚠ Unresolved conflict — Circle supervision model (owner decision required)

Two incompatible directions exist and **neither may be assumed to cancel the
other**:

1. **Earlier direction (2026-12-30, commit `c9fbe0d`):** 1 roster leader +
   5–10 stranger group adda, with report-hold. A named, responsible adult is
   present in the room.
2. **Later 2.0 master prompt (2026-12-30, commit `8107a47`):** exactly
   5 members/group, **no** separate Roster/Moderator role, AI group
   controller (rules + Workers AI moderation) instead.

Current code follows model 2 for group size/flags (`SCOUT_CIRCLE_GROUP_SIZE
= 5`, `SCOUT_ROSTER_LEADERS_PER_GROUP = 0`) while preserving the older
supervised-room code/DB, and youth access is gated either way. **The owner
must state which model stands** (or a hybrid, e.g. exactly-5 + roster leader
+ AI) before the gate can pass, because responsible-adult oversight,
escalation, and evidence duties differ fundamentally between them. AI
moderation alone is not a responsible adult.

## 1. Age rules

- [ ] Rover pool: 18–25 only, age confirmation at entry (`ensure_direct_member`
      requires `p_age_confirmed`); upper bound 25 — how is it enforced, or is
      self-confirmation accepted and stated honestly in Terms?
- [ ] Scout pool: exact age band defined (minimum age? e.g. 11+/13+ — platform
      and app-store minimums and COPPA/GDPR-K ages differ by country).
- [ ] Age assurance method decided: self-declaration vs leader/guardian
      confirmation vs invite code from a unit. No real name or birthdate is
      collected today — confirm that stays true for any method chosen.
- [ ] Pools never cross, enforced in database (RLS/RPC), not only UI:
      verified by a negative test (Scout token cannot join Rover match and
      vice versa; device cannot switch pool — already enforced in
      `ensure_direct_member`).
- [ ] Lying about age: consequence and detection path documented (report →
      hold → ban), and copy shown at entry states it plainly.
- [ ] Guardian/leader knowledge confirmation for Scouts (entry checkbox
      exists) — wording reviewed; is passive confirmation enough, or is
      active consent required in target countries?

## 2. Responsible adult oversight

- [ ] **Circle model conflict above resolved in writing by owner.**
- [ ] If roster-leader model: who qualifies (verified adult Rover? unit
      leader?), vetting/background-check standard, training, ratio, what
      happens when the leader leaves/offline (room closes? pauses?), leader
      powers (report, hold, close) and leader accountability/audit log.
- [ ] If AI-controller model: named human accountable for the system,
      human review queue for AI holds, maximum time a hold/report waits for
      human review, out-of-hours coverage, and a written justification for
      no adult in-room that a safeguarding reviewer has accepted.
- [ ] Moderator/admin activation: who the first moderator/admin is, how they
      are flagged (`is_moderator`), and that admin access is separate and
      never linked publicly.
- [ ] Real support/safeguarding contact published (today only
      `[support email placeholder]`); a youth-facing "tell an adult / get
      help" route that works without an account.

## 3. Reporting & escalation

- [ ] Report / Block / End present in every chat (exists in UI); Scout report
      puts reported member on hold immediately (migration
      `20261230_scout_circle_hold.sql`, staging-verified before reliance).
- [ ] Report categories include safeguarding-specific ones (grooming,
      sexual content involving a minor, self-harm, threats, contact-sharing)
      with distinct escalation, not one generic bucket.
- [ ] Escalation ladder written: AI warn → block → hold → human review →
      strike/ban → external referral (platform, scout association safeguarding
      team, police/child-protection authority) with named owner per step.
- [ ] Response-time targets per severity (e.g. imminent-harm reports same
      day) and what happens outside coverage hours — including whether
      Circle hours are limited to covered hours.
- [ ] Reporter feedback loop: reporter told outcome category without exposing
      the other party; false-report handling that does not punish good-faith
      reports.
- [ ] Self-harm / crisis signposting shown in-app (country-appropriate
      helplines) — decide source and review cadence.
- [ ] AI moderation limits stated honestly: rules + llama-guard check text
      before broadcast; false negatives expected; AI never permanent-bans
      alone (current design) — human confirms bans.

## 4. Incident response

- [ ] Written incident playbook: triage, preserve evidence, restrict account,
      notify safeguarding lead, external reporting duties, comms, post-incident
      review. Named incident lead + deputy, contactable.
- [ ] Severity matrix with examples and clocks (detect → contain → review).
- [ ] Tabletop exercise run on staging (simulated grooming report, CSAM
      allegation, self-harm disclosure, data leak) and gaps logged/fixed.
- [ ] Law-enforcement / authority request process: who receives, verifies,
      and answers; what data exists to disclose (see §5 — messages are not
      stored, which limits both risk and evidence).
- [ ] Breach notification plan (users, regulators) with templates.
- [ ] Kill switch: youth access can be re-gated instantly
      (`SAFEGUARDING_GATE_PASSED=false` + server-side pool disable) without a
      code deploy dependency on one person.

## 5. Evidence retention & deletion

- [ ] Data inventory signed off: device token, pseudonym, country, pool,
      reports, holds/strikes, moderation decisions, `auth_user_id` link.
      Chat messages are **not stored** (broadcast only) — confirm this
      remains true, including Worker/AI moderation logs (does `/api/moderate`
      log message text anywhere? Workers AI request retention?).
- [ ] Tension resolved explicitly: no-stored-messages vs evidence for
      investigations. Decide what a report captures (reporter-supplied
      context? timestamps? room/match ids?) so a report is actionable
      without retaining all chat.
- [ ] Retention periods per data type (reports, holds, bans, moderation
      logs, auth links) with automatic purge job, not manual intention.
- [ ] Deletion path: user can delete their member data; support contact
      works; clearing browser storage ≠ server deletion and copy says so.
- [ ] Access control: who can read reports/evidence (service_role only for
      admin RPCs), audit log of admin reads/actions, no evidence in chat
      tools/tickets.
- [ ] Legal hold exception: retention purge pauses for data under
      investigation/legal request, documented.

## 6. Legal & policy review

- [ ] Qualified legal review for target countries (owner is in Bangladesh;
      users may be elsewhere): child online safety, data protection
      (GDPR/GDPR-K, COPPA if US under-13s possible), mandatory reporting,
      scout association policies (national org + WOSM Safe from Harm).
- [ ] Terms, Privacy, Community Guidelines, Safety pages reviewed against
      actual behaviour (age rules, no stored messages, AI moderation,
      placeholder support contact removed).
- [ ] Age-appropriate design: no DMs/1:1 for Scouts, no public profiles, no
      contact-sharing (rules block phone/links), no location/district
      matching, pseudonyms only — each verified, not just claimed.
- [ ] Private Realtime authorization live before youth launch
      (`20261231_realtime_private.sql` + `20261231_link_auth_user.sql` on
      staging, two-session tests pass) so channel access is member-checked,
      not merely unguessable-topic based.
- [ ] Turnstile/bot and abuse-rate limits reviewed for youth entry.
- [ ] Insurance / organisational backing considered if operating under a
      scout body; if independent, that is stated plainly to users/guardians.

## 7. Criteria to flip the gate

All must hold; flipping is a deliberate owner-approved commit, not a side
effect of another change:

- [ ] §2 Circle model conflict resolved in writing.
- [ ] Every checkbox above checked with evidence linked (test output,
      staging run, signed review, published contact), or explicitly waived
      in writing by the owner with rationale.
- [ ] Safeguarding reviewer (named person, not the builder alone) sign-off.
- [ ] Staging end-to-end: Scout entry → exactly-5 group → report → hold →
      human review → release/ban, plus pool-crossing and private-realtime
      negative tests, all passing.
- [ ] Incident playbook + escalation contacts live and tested (tabletop).
- [ ] Rollback/kill-switch tested.
- [ ] Owner states in writing: flip `SAFEGUARDING_GATE_PASSED` to `true`,
      for which pool/population, from when (pilot size/hours if limited).

## 8. Owner decisions still needed

1. Circle model: roster leader + 5–10 **vs** exactly-5 AI controller **vs**
   hybrid. (Blocks §2, §3, §7.)
2. Scout age band + age-assurance/consent method.
3. Named safeguarding lead, first moderator/admin, coverage hours.
4. Real support/safeguarding email (replaces placeholder).
5. Retention periods + report-evidence capture (§5 tradeoff).
6. Legal review: who, which countries, budget.
7. Pilot scope if gate flips: countries, hours, group cap, invite-only?
8. Replacement consent policy (majority vs unanimous — currently `null`,
   no auto-add) and whether a replacement may join a group mid-conversation.
