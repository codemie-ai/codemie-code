# `codemie msgraph` files and tasks commands, and skill migration — Story

**Date**: 2026-12-14
**Status**: Approved
**Ticket**: [EPMCDME-19074](https://jiraeu.epam.com/browse/EPMCDME-19074)
**Parent**: ../../story.md

---

## Context

- The sibling subtask `core-and-communication` delivers the `codemie msgraph` foundation (sign-in, request handling, output contract, write safety, fake-Graph switch) plus the communication groups. This subtask depends on it.
- `msgraph.js` still covers SharePoint (sites, drives, recursive listing, downloads), OneDrive (list, info, upload via a simple PUT with no size check, download), OneNote, Planner (writes conditioned on etags; OData params rejected) and To Do.
- Every SKILL.md and README example calls `node …/msgraph.js`. The README still describes device-code sign-in. Six integration tests and their runner drive the script directly, and a plugin-sync test fixture references the script path.
- The bundled skill reaches users through the plugin copy, the plugin installer and the skill sync, which rewrites the plugin-root path.

---

## Complexity

**Size**: L (22/36) · **Recommended flow**: sdlc-standard

Five command groups on the existing foundation (upload sessions, safe downloads, Planner etags), plus the skill migration: removing the 2,128-line script and replacing its tests and fixtures.

---

## Story

**As a** CodeMie user who works with Microsoft 365 through an AI agent, **I want** files, notes and tasks in `codemie msgraph` too, and the msgraph skill to use only these commands **so that** one native, approval-gated, token-efficient tool covers all of Microsoft 365 and the old script is gone.

---

## Background

This is the second of two subtasks of the parent story. It finishes command parity with `msgraph.js` for files, notes and tasks, adds upload sessions for large files, and then switches the bundled skill to `codemie msgraph`: it rewrites SKILL.md and the README, removes the script, and replaces its tests. From then on the bundled skill is the source and is no longer synced from codemie-public-skills.

---

## Scope (from the parent's Command Contract)

- Groups: `drive`, `sharepoint`, `onenote`, `planner`, `todo`, plus the drive-item and task stable shapes, defaults and caps, and the `<ref>` forms, all as in the parent's Command Contract. They use the foundation's output and write-safety rules unchanged.
- Skill content: SKILL.md, README.md and the plugin version bump. Remove `msgraph.js` and replace its script-based tests.

---

## Acceptance Criteria

**Commands**

- [ ] AC1: Given CodeMie is installed, when the user runs `codemie msgraph --help`, then the groups `drive, sharepoint, onenote, planner, todo` and their commands are listed with their flags, alongside the groups from the sibling subtask.
- [ ] AC2: Given each of the `msgraph.js` commands `sharepoint, onedrive, onenote, planner, todo`, when its capability is invoked through the mapped `codemie msgraph` command, then it returns the same information (parity), covering recursive drive listing with `--max`, site resolution by `host:/path`, Planner due dates and buckets.
- [ ] AC3: Given a drive `<ref>` in any of its three forms (`drives/<d>/items/<i>`, a OneDrive path, an item id), when `drive info` or `drive download` runs, then the same item is resolved.
- [ ] AC4: Given `drive download <ref> --out <folder>`, when the download fails partway, then no partial or existing file at the target is replaced. A name from item metadata that contains `/`, `\` or a leading dot is refused.
- [ ] AC5: Given a file larger than 4 MB, when the user runs `drive upload <file> <path> --yes`, then it is uploaded through an upload session and the drive item is returned.
- [ ] AC6: Given any list command in scope, when it runs with or without `--json`, then it follows the foundation's output contract: compact lines within the default limit, the drive-item or task stable shape, and `--fields`.

**Write safety**

- [ ] AC7: Given any write in scope (`drive upload`, `onenote create`, `planner create/complete`, `todo create/complete`), when it runs without `--yes`, then it prints the dry run, exits `0` and changes nothing. Under the headless refusal it exits `3`.
- [ ] AC8 (negative): Given `planner complete <id> --yes` on a task someone else changed in the meantime, when it runs, then the conflict is reported clearly, the change is not forced, and the hint says to re-read the task.

**Skill migration**

- [ ] AC9: Given the bundled msgraph skill, when an agent loads SKILL.md, then every example uses `codemie msgraph …`, and the skill explains compact output, `--json`/`--fields`/`--limit`, the dry-run → show the user → `--yes` routine, and exit codes `2` and `3`. No example references `msgraph.js`.
- [ ] AC10: Given the repository after this change, when it is searched, then `msgraph.js`, its runner and its script-based tests are gone, their scenarios are covered against the native commands, and the README describes browser sign-in and the scopes actually requested.
- [ ] AC11: Given a user upgrading CodeMie, when the skill is synced to `~/.claude/skills/msgraph/`, then the synced SKILL.md references only `codemie msgraph`, and no stale `scripts/msgraph.js` is left behind.
- [ ] AC12 (negative): Given an agent shell where `codemie` is not on PATH, when the skill runs a command, then SKILL.md tells the agent how to report the missing CLI instead of falling back to a removed script.

---

## Out of Scope

- NG1: Everything delivered by the sibling subtask `core-and-communication`.
- NG2: Changing the codemie-public-skills copy (a separate follow-up story, parent D16).
- NG3–NG6: As in the parent story.

---

## Decisions

- D1–D16: Inherited from the parent story (`../../story.md`); D1 and D16 (remove `msgraph.js`; the bundled skill becomes the source) are delivered here.
- D17: When is `msgraph.js` removed? → Only in this subtask, after full parity, so the skill works on every release in between — user (split choice)

---

## Open Questions

- None
