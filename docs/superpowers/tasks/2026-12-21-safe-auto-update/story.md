# Safe CodeMie update: hooks keep working, CodeMie never disappears — Story

**Date**: 2026-12-21
**Status**: Approved
**Architecture review**: intent, 2026-12-21, 87c57520d3d0
**Ticket**: EPMCDME-19526

---

## Context

- The automatic update runs in the foreground of the first ordinary `codemie <command>` after 24 hours. Only the `codemie` launcher starts it: the agent launchers (`codemie-claude`, `codemie-copilot`, …) and hook commands (`codemie hook`, `codemie sound`) never do. The report says the SessionStart hook starts the update, but the code doesn't back that up. This story covers the launcher (D9).
- The update replaces the global CodeMie package in place, and the command waits for it, then reruns itself on the new version. The automatic path gives the install 60 s and then kills it, killing the whole process tree on Windows. `codemie self-update` uses the same 60 s limit, and `codemie update` allows 5 minutes. All three use the same in-place install.
- Hooks registered for Claude Code, the Copilot CLI and VS Code Copilot Chat point directly at files inside the installed package. While the package is being replaced, every hook in every open window on the machine fails, and so do status and doctor checks that read those paths.
- The "last update check" time is saved before the install starts, and nothing restores a half-installed package. A failed or killed install leaves CodeMie missing, with no automatic retry for 24 hours.
- Claude usage read from the transcript is already re-sent after missed hooks, because the read position only moves forward after a successful send. Events carried by individual hook calls (session start/end, tool use, Copilot events) have no retry and are lost.

---

## Complexity

**Size**: L (25/36) · **Recommended flow**: sdlc-standard

It touches several entry points (launcher, self-update, update, prompt), every hook writer, the proxy daemon's lifetime and doctor, and the new install strategy carries Windows/VDI risk. 2 points below XL: if the design needs to migrate hook files written by earlier versions, re-assess (it may tip into a split).

---

## Story

**As an** engineer using CodeMie with Claude Code or Copilot, **I want** CodeMie to update itself without interrupting my sessions or breaking my installation **so that** my sessions start immediately, my hooks never fail, and my team's analytics stay complete.

---

## Background

When a new release is out, the first CodeMie command of the day installs it in the foreground. On Windows and VDI that takes 20–50 s. During that time every Claude and Copilot hook on the machine fails, engineers see hook errors, and OTel metrics for that window are lost. If the install takes longer than 60 s (antivirus, a slow disk), it is killed halfway through and CodeMie is gone until someone reinstalls it by hand. The reporting team is on 0.17.9, the latest release. Every release causes a daily metrics gap, and some engineers end up with no CodeMie at all.

---

## Acceptance Criteria

- [ ] AC1: Given a newer release exists and the 24 h check is due, when the engineer runs any `codemie <command>` that checks for updates today, then the command starts right away on the installed version, and the update installs in the background without delaying it.
- [ ] AC2: Given a background update has finished, when the engineer runs the next CodeMie command, then that command runs on the new version.
- [ ] AC3: Given an update is installing (automatic or manual), when a Claude Code, Copilot CLI or Copilot Chat hook fires in any open window on the machine, then the hook completes without an error shown to the engineer, and its events reach analytics.
- [ ] AC4: Given an update is installing, when `codemie doctor` or `codemie proxy status` runs, then neither reports CodeMie as missing or its hooks as broken because of the install.
- [ ] AC5 (negative): Given a background update fails or is interrupted (timeout, killed process, antivirus lock, machine sleeps or shuts down, npm error), when the engineer runs any CodeMie command afterwards, then CodeMie works on the version it had before the update, and every hook keeps working. No manual reinstall is needed.
- [ ] AC6 (negative): Given an update failed, when the engineer runs a later `codemie <command>`, then the update is tried again without waiting 24 hours, up to 3 retries, after which the normal 24 h check returns. The engineer sees one short notice that the update failed, with a hint to run `codemie doctor`, shown once per target version and never on every command.
- [ ] AC7: Given an update failed, when the engineer runs `codemie doctor`, then it shows the failed update, the version it tried to install and the reason.
- [ ] AC8 (negative): Given an install that takes longer than today's 60 s limit (for example 90 s on a slow VDI), when it is still making progress, then it is not killed halfway in a way that leaves CodeMie removed. Either it completes, or the previous version stays usable.
- [ ] AC9: Given the engineer runs `codemie self-update`, runs `codemie update` for CodeMie's built-in agent, or accepts the "update available" prompt shown when auto-update is off, when the install runs, then it runs in the foreground with progress, as today, but hooks keep working during it (AC3). A failure leaves the previous version usable (AC5).
- [ ] AC10 (negative): Given an install is already running, automatic or manual (for example two windows opened together, or `codemie self-update` run during a background update), when another install would start, then only one install ever runs at a time: a second automatic start is skipped without delaying its command, and a manual command waits for the running install, says one is in progress, and then reports its result.
- [ ] AC11: Given a machine already broken by an earlier interrupted update (old version left in npm's temporary folder, no new version installed), when the engineer reinstalls once by hand, then later updates on that machine follow AC1–AC10.
- [ ] AC12 (negative): Given a machine whose hooks were registered by an earlier CodeMie version, when this release and every later update install, then those hooks keep working, without the engineer re-running any setup or connect command.
- [ ] AC13: Given a CodeMie command or the background proxy that carries hook events to analytics is running, when an update installs beside it, then it keeps working on the version it started with and loses no events, and the command no longer has to wait and rerun itself after the install.
- [ ] AC14 (negative): Given an update fails on every attempt (for example no write access to the install folder, or antivirus always locking the files), when the engineer keeps running `codemie <command>`, then after 3 failed retries no more installs start until the next 24 h check, every command keeps working on the installed version, and the failure notice is not shown again for the same target version.

---

## Out of Scope

- NG1: The auto-update on/off setting (`CODEMIE_AUTO_UPDATE`) and the 24 h check interval keep their current meaning.
- NG2: Automatically repairing machines that are already broken by an earlier interrupted update. They need one manual reinstall (AC11).
- NG3: Changing how release notes ("What's new") are shown after an update.
- NG4: Updating third-party agents (Claude Code, Codex, agy and others through `codemie update <agent>` or their own updaters). CodeMie's own package is in scope, including when `codemie update` installs it for the built-in agent (AC9).
- NG5: Re-sending hook events that were lost before this change ships.
- NG6: Update triggers other than the `codemie` launcher. If the reporting team's update turns out to start from another command, that is a new ticket (D9).

---

## Decisions

- D1: How far should the story go? → The full safe update: hooks keep working during an update, an interrupted install never leaves CodeMie removed, and a failed update is retried — user
- D2: What should a hook that fires during an update do? → It works normally and its events reach analytics. None are lost — user
- D3: What should the engineer starting the command experience? → The command starts right away on the current version. The update installs in the background, and the new version is used from the next command — user
- D4: What happens when an update fails or is interrupted? → The working version stays or is restored, the update is retried on a later command instead of after 24 h, the engineer sees one short notice, and doctor shows the failure and its reason — user
- D5: Do the manual commands (`codemie self-update`, `codemie update`) get the same protection? → Yes, the same safe install, still in the foreground with progress — user
- D6: Does a CodeMie session already running in another window switch to the new version mid-session? → No. Running commands and the proxy stay on the version they started with and keep their events, and new commands and hooks pick up the new version (AC13). — user (OQ4), first proposed by PO
- D7: Which command does AC1 name as the trigger? → Any `codemie <command>` that checks for updates today. The agent launchers don't start the update, and widening it to them was never decided — proposed by PO: architecture review (finding 6, confirmed in the `bin/` entry points)
- D8: Are machines on 0.17.x covered? → Hooks registered by earlier versions must keep working through every later update (AC12). Accepted risk: the update *into* this release still runs through the old, unsafe install, so that one update can still fail as reported — proposed by PO: architecture review (finding 5)
- D9: Which command starts the morning update on the reporting team's machines? → The story trusts the code: only the `codemie` launcher. A different trigger, if the reporter finds one, becomes a new ticket (NG6) — user
- D10: Can two installs run at once? → No. Only one install runs at a time, automatic or manual. A manual command waits for the running one and shows that it is in progress (AC10) — user
- D11: Do the "update available" prompt and `codemie update` for the built-in agent get the safe install? → Yes, both (AC9, NG4) — user
- D12: Must running commands and the proxy survive an update installed beside them? → Yes, without losing events. The rerun-after-install step goes away (AC13) — user
- D13: How often does a failing update retry, and how often is the engineer told? → Up to 3 retries on later commands, then back to the 24 h check. The notice appears once per target version (AC6, AC14) — user

---

## Open Questions

- None
