# codemie-code analytics-health contract — Story

**Date**: 2026-12-14
**Status**: Approved
**Ticket**: —
**Parent**: ../../story.md
**Feature**: analytics-health
**Repository**: codemie-ai/codemie-code (`/Users/Nikita_Levyankov/repos/codemie-ai/codemie-code`)
**Depends on**: —

---

## Context

- The OTEL delivery verdict already exists (healthy / unhealthy / unknown, six reasons) and `codemie proxy doctor` grades it ok / warn / error / info; proxy liveness is a separate signal.
- Local mode delivers through the daily `codemie analytics sync` job to a webhook and/or a team git repository; its run log records sent / skipped / failed per target. `codemie doctor` grades a failed run as a warning and a missing job as an error.
- Collection can be off for a session on purpose (disabled, project excluded, hooks not installed) or held for a personal-subscription session until the project consents; each already has a reason and a fix command.
- No machine-readable, versioned health output exists: the proxy's JSON outputs are unversioned and the sync status has none.
- The proxy daemon file holds the gateway key; sync settings hold a webhook URL and a git remote.

---

## Complexity

**Size**: L (20/36) · **Recommended flow**: sdlc-standard

A new cross-program contract that pulls together proxy liveness, OTEL delivery, local sync, not-collected and held states, and regrades a failed local sync run in doctor, needs a design first.

---

## Story

**As a** tool that shows a codemie user whether their analytics are delivered (the floor band, a status line, a script), **I want** one fast, versioned, secret-free analytics-health answer graded by codemie itself **so that** every surface shows the same verdict as `codemie doctor` without re-implementing its rules.

---

## Background

The floor band needs a green / amber / red answer for the session's analytics. Today the only ways to get it are human-readable doctor output or unversioned JSON, and local sync has no machine output at all. Grading must live once, in codemie-code, so the band and doctor never disagree.

---

## Acceptance Criteria

- [ ] AC1: Given a codemie-managed session, when the health command is asked for machine-readable output, then it answers with one result carrying a schema version, the collection mode codemie resolved for that session (OTEL, local, not collected), and per signal (proxy liveness, OTEL delivery, local sync per target) a level ok / warn / error / unknown, a short reason word and, where one exists, the fix command.
- [ ] AC2: Given OTEL mode, when delivery is healthy and the proxy is up, then the overall level is ok; unhealthy grades as doctor does today (error with a local fix, warn without); unknown stays unknown.
- [ ] AC3: Given local mode, when the last run of every configured target was sent within one day of its schedule, then the level is ok, and so is a recent run that found no sessions in its window; any other skipped run, or no run past its schedule, is warn.
- [ ] AC4: Given local mode, when the last run of any target failed, or the sync job is not installed, removed or refused by the OS, then the level is error; `codemie doctor` and `codemie analytics sync status` grade it the same.
- [ ] AC5: Given collection is off on purpose for this session (disabled, project excluded, hooks not installed) or nothing is configured, then the result says not collected with the reason and no error level.
- [ ] AC6: Given a session billed to a personal Claude subscription whose project has not consented, then the result says held, level warn, with the consent command.
- [ ] AC7 (negative): Given any input, then the result never contains the gateway key, a webhook URL, credentials, or an unredacted git remote.
- [ ] AC8 (negative): Given a slow upstream check or an unreadable spool, then the command still answers within a bounded time (a few seconds at most), reporting unknown for what it could not check, and never exits with a stack trace.
- [ ] AC9: Given the result's shape, then it is documented as a stable contract for other programs, and the existing unversioned outputs are pointed to it.

---

## Out of Scope

- NG1: Any floor or band change (sibling child analytics-health-band-analytics-cell).
- NG2: Changing how OTEL delivery health or its six reasons are decided.
- NG3: Fixing delivery automatically.

---

## Decisions

- D1: Grading lives in codemie-code; consumers only map level to colour — user (parent D10)
- D2: Local mode is graded by the last run per target and its age against the schedule — user (parent D2)
- D3: A failed local sync run and a missing sync job are both error — user (parent D12)
- D4: Off on purpose / not configured → not collected; personal-subscription session without consent → held (warn) — user (parent D11)
- D5: The session's mode is the one codemie resolves; consumers never work it out — proposed by PO: parent D7

---

## Open Questions

- None
