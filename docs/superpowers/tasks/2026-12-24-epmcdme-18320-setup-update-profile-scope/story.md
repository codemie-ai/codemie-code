# Updating a global profile in setup no longer rewrites the local profile — Story

**Date**: 2026-12-24
**Status**: Approved
**Architecture review**: intent, 2026-12-24, 3c48dacb31f1
**Ticket**: EPMCDME-18320

---

## Context

- `codemie setup` → "Update an existing profile" lists the profiles visible from the current directory (global and local merged, names only) and lets the user pick one.
- The save location for an update is chosen by asking whether the project holds any local profile at all, not where the selected profile lives. With any local profile present, every update goes to the local config.
- A local save adds the selected profile to the project's `.codemie/codemie-cli.config.json` and makes it the project's active profile. A same-named local profile is replaced wholesale.
- The same lookup the CLI already uses elsewhere (a profile's source scope, local wins over global) can say where the picked profile lives.
- An existing test asserts today's behaviour (a global profile saved into a project that holds other local profiles). It contradicts the expected result and must change with the fix.
- After a save, the analytics prompt-reduction step can also write to the project config when the user picks a project option. This is separate from the profile save.

---

## Complexity

**Size**: S (14/36) · **Recommended flow**: sdlc-light

Two components (the setup wizard's save-scope decision and its single call site), scope data already exists, clear expected behaviour, easy rollback.

---

## Story

**As a** CodeMie CLI user working in a project that has its own local profile, **I want** `codemie setup` to save an update to the profile I picked in that profile's own scope **so that** my project's local profile and committed local config are never changed by editing a different profile.

---

## Background

A user in a project with a predefined local profile runs `codemie setup`, chooses "Update an existing profile", picks a global profile and finishes the configuration. The global profile is not updated. Its settings are written into the project's local config and the project's active profile switches to it. Local config files are often committed, so teammates inherit the unintended change, and the user's global profile stays stale.

---

## Acceptance Criteria

- [ ] AC1: Given a project with a local profile and a separate global profile, when the user updates the global profile via `codemie setup` → "Update an existing profile", then the changes are saved to that global profile in the global config.
- [ ] AC2: Given the scenario in AC1, when the update finishes, then the profile save leaves the project's `.codemie/codemie-cli.config.json` unchanged: same profiles, same active profile, same other settings (the analytics step is NG1).
- [ ] AC3: Given a project with a local profile, when the user updates that local profile via `codemie setup` → "Update an existing profile", then the changes are saved to the local config and the global config is not modified by the profile save.
- [ ] AC4: Given a project with several local profiles and the user updates one of them, when the update finishes, then the other local profiles and unrelated keys in the local config are preserved.
- [ ] AC5: Given a project whose `.codemie/codemie-cli.config.json` holds no profiles (for example only analytics or assistants settings), when the user updates a global profile, then it is saved globally and the local file does not gain a profile.
- [ ] AC6: Given regression tests, when the suite runs, then they cover updating a global profile while a local profile exists (AC1, AC2) and updating the local profile itself (AC3), and the existing test that expects a global profile to be saved into the local config is replaced to match the new behaviour.

---

## Out of Scope

- NG1: The analytics prompt-reduction step. It can still write to the local config when the user picks a project option, as a separate, deliberate choice.
- NG2: Profiles with the same name in both scopes, and showing the scope next to names in the picker. The picker keeps showing one entry and the local profile wins, as it does elsewhere in the CLI. A separate ticket owns this case.
- NG3: Changing the active-profile behaviour of a legitimate local update.
- NG4: Creating a new profile ("Add a new profile" flow) and the proxy connect flow.

---

## Decisions

- D1: How should the story treat the analytics prompt-reduction step that can write to the local config after an update? → Out of scope; the fix covers only the profile save (NG1) — user
- D2: Should the story change how a profile that exists in both scopes is shown and chosen? → No; keep local wins (NG2) — user
- D3: Does "local config untouched" cover the analytics step, including its version stamping? → No; AC2 and the AC6 tests cover the profile-save path only, the analytics step stays NG1 — proposed by PO: architecture review (AR-1)
- D4: Should this story show the scope next to each name in the picker? → No; a separate ticket owns the same-name case (NG2) — user

---

## Open Questions

- None
