# An open session keeps the folder consent it started under after a CLI upgrade — Story

**Date**: 2026-12-04
**Status**: Approved
**Architecture review**: intent, 2026-12-04, 251d5e3db637
**Ticket**: EPMCDME-18355

---

## Context

- Sessions billed to a personal Claude subscription are sent to CLI Analytics only with the user's consent. The released CLI 0.17.5 records that consent per folder; the current build records one answer, yes or no, per project and no longer counts a folder consent for the project of the proxy profile.
- A running session keeps a reference to the consent it started under, and that reference is checked again on every hook event, before every send by the proxy daemon, when held hook events are replayed, and by the legacy metrics feed of `codemie-claude` sessions on a personal subscription. All of them use one shared check; the legacy metrics feed also looks the consent up again by the rule for new sessions, but only when the session's stored project differs from the project of its analytics record, which is not the case for a session opened under 0.17.5.
- That shared check applies the new rule to sessions that are already running: a session that started under a folder consent is found "revoked" both while the project has no answer and after a "yes" is stored for it, although the folder consent is still stored and the user withdrew nothing.
- The stop that follows is permanent by design: it is never cleared, a later consent and a resend do not resume the session, and its unsent data is dropped after 24 hours.
- The consent of a session that starts now (the project's answer, or an earlier "all repositories" agreement) is a separate lookup and works as designed. The backend is not involved: it receives the same consent and project headers as before.

---

## Complexity

**Size**: M (16/36) · **Recommended flow**: sdlc-standard

One decision function changes, but it is shared by every consent re-check (two hooks, the daemon's send guard and replay, the legacy metrics gate) and decides what personal-subscription data is sent, so the risk and the test surface weigh more than the code size.

---

## Story

**As a** developer who works in Claude Code on a personal Claude subscription and has agreed to send analytics for my folder, **I want** the session I have open to keep sending analytics when the CodeMie CLI is upgraded **so that** my work stays visible on the CLI Analytics tab without my granting anything again or restarting the session.

---

## Background

After the CLI is upgraded from 0.17.5 to the current build, a Claude Code session that was open under a folder consent stops sending analytics for good with the reason "consent was withdrawn", although the user withdrew nothing. It was reproduced with a real signed-in Claude Code session kept open across the upgrade: 6 analytics requests were delivered before the upgrade and none after it; the stop was written about 2 seconds after the reconnect recorded a "yes" for the same project. The whole team upgrades to this build now, and every session open at that moment is affected; the same check also guards Copilot CLI sessions and the legacy metrics of `codemie-claude` sessions on a personal subscription.

---

## Acceptance Criteria

- [ ] AC1: Given a session opened under 0.17.5 with a folder consent granted for the session's own project, and no consent answer stored for that project, when the CLI is upgraded and the session produces more activity inside the consented folder, then that activity is sent and the session is not stopped.
- [ ] AC2: Given a session open under a folder consent, when a "yes" is stored for the session's project, then the session keeps sending, whatever project that folder consent was granted for and in whatever folder the session is; a session that was already stopped before the "yes" was stored stays stopped (AC4, AC7).
- [ ] AC3: Given a session open under a folder consent, when a "no" is stored for the session's project, or the folder consent itself is removed, then the session is stopped and sends nothing more.
- [ ] AC4: Given a session open under a folder consent granted for another project than the session's own, and no consent answer stored for the session's project, when the consent is checked again, then the session is stopped, as it is now.
- [ ] AC5: Given the upgraded CLI, when a new session of the proxy profile's project starts, then it gets consent only from the project's answer or an earlier "all repositories" agreement, never from a folder consent, as it does now.
- [ ] AC6: Given a project with no consent answer and folder consents on the machine, when the user runs the doctor or the analytics status command, then the consent line says that folder consents no longer cover the project for new sessions, which wait for consent.
- [ ] AC7: Given a session that was already stopped before the fix was installed, when the fixed CLI runs, then that session stays stopped.

---

## Out of Scope

- NG1: A session open at the upgrade waiting for consent until the project is answered — it would lose the data of a user who never answers, though that user had consented for the project and the folder.
- NG2: A folder consent covering the proxy profile's project while that project has no answer, when the consent was granted for another project — a consent given for one project would send to another with no consent for that one. Such a session is stopped as soon as it is checked before a "yes" is stored (its next activity, or its unsent data at the reconnect), and its stop keeps the reason and the notice of a withdrawn consent.
- NG3: Resuming sessions that are already stopped, and clearing stop markers.
- NG4: The other findings on the same build: a fresh session stopped when another hook event arrives before its start event; a session held with no destination record; a session lost when the background destination moves to another environment.
- NG5: Stopping a session that stayed silent through a whole "no" and whose user agreed again before its next activity — it sends only under the standing "yes", and nothing produced while the "no" stood is sent.
- NG6: Any change of the backend or of what is sent on the wire.
- NG7: The legacy metrics feed's own second look-up of consent at send time, made when a session's stored project differs from its analytics record's — it is left as it is; a session opened under 0.17.5 stores the same project and origin as its record, so the look-up does not run for it.

---

## Decisions

- D1: What does a session open under a folder consent do after the upgrade while the project has no answer? → It keeps sending when the folder consent was granted for the session's own project and the session stays in the consented folder — user
- D2: What does it do once a "yes" is stored for the session's project? → It keeps sending whatever project the folder consent names, in any folder: the "yes" is the consent for the project — user
- D3: Does the session wait for consent instead, as the earlier design of the consent change describes for upgraded homes? → No; a session already open keeps the consent it started under; a session that starts after the upgrade waits for consent as designed — user
- D4: Is the case of a "no" followed by a new "yes" closed for a silent session? → No, it is left as it is — user
- D5: Does a session under a folder consent of another project wait for the project's answer instead of being stopped? → No; it is stopped as now when it is checked before a "yes" is stored, and the "yes" covers it only when it comes first — user
- D6: Is the legacy metrics feed's send-time look-up changed? → No (NG7): it does not run for a session opened under 0.17.5 — proposed by PO: architecture review

---

## Open Questions

- None

---

## Sources

- The description of this ticket · documents
- `codemie-code` · repository

---

## Constraints

- The change lands in one repository, `codemie-code`; the backend (`codemie`) is a read-only reference and is not changed.
- The CLI and the backend are released separately: the fixed CLI sends the same requests as 0.17.5, so every deployed backend version keeps working, and no installed older CLI is affected.
