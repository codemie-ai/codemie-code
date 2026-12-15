# Technical Research

**Task**: msgraph cli skill graph-api
**Generated**: 2026-12-15
**Research path**: filesystem

---

## 1. Original Context

task_context (verbatim requirements — the approved child story for ticket EPMCDME-19074):

Read the story in full: /Users/Vadym_Vlasenko/AI/projects/codemie-code/docs/superpowers/tasks/2026-12-15-msgraph-files-tasks-and-skill/story.md (a copy of docs/stories/2026-12-14-msgraph-native-cli-commands/children/files-tasks-and-skill/story.md). Its scope references the parent story's "## Command Contract" section (Global behaviour, Write safety, Command surface, Default and maximum item counts, Stable JSON shapes) and Decisions D1–D16 in /Users/Vadym_Vlasenko/AI/projects/codemie-code/docs/stories/2026-12-14-msgraph-native-cli-commands/story.md — read those sections; they are part of the requirements.

Summary: add `codemie msgraph` command groups `drive`, `sharepoint`, `onenote`, `planner`, `todo` (parity with the bundled `msgraph.js` script's sharepoint/onedrive/onenote/planner/todo commands; drive `<ref>` in three forms; safe downloads that never replace existing/partial files and refuse unsafe names; upload sessions for files > 4 MB; Planner writes conditioned on etags with a clear conflict message; dry-run without `--yes`, exit 3 under headless refusal), then migrate the bundled msgraph skill: rewrite SKILL.md and README to `codemie msgraph …` only (compact output, --json/--fields/--limit, dry-run → show user → --yes, exit codes 2 and 3, what to do when `codemie` is not on PATH; README describes browser sign-in and real scopes), bump the plugin version, remove `msgraph.js`, its integration-test runner and its six script-based tests (replace their scenarios against the native commands), fix the plugin-sync test fixture that references the script path, and make sure skill sync to ~/.claude/skills/msgraph/ leaves no stale scripts/msgraph.js.

The sibling subtask EPMCDME-19073 is already merged on main (commit e562c6de, PR #1018): it delivered the `codemie msgraph` foundation under src/cli/commands/msgraph/ (sign-in, runtime, output contract, write safety, fake-Graph switch) plus mail/calendar/people/teams/search groups. Its handoff notes for this ticket: /Users/Vadym_Vlasenko/AI/projects/codemie-code/docs/stories/2026-12-14-msgraph-native-cli-commands/children/files-tasks-and-skill/handoff-from-core.md — read it first; it lists the seams to reuse. An older pre-merge analysis exists at docs/stories/2026-12-14-msgraph-native-cli-commands/children/files-tasks-and-skill/technical-analysis.md — you may consult it, but verify every claim against the current code (it was written before the core subtask merged).

---

## 2. Codebase Findings

Path shorthands: `M/` = `src/cli/commands/msgraph/`; `S` = `src/agents/plugins/claude/plugin/skills/msgraph/scripts/msgraph.js` (2,127 lines).

### Existing Implementations

**A. Files**
- `S` SharePoint (:898-1046):
  - `--resolve-site` reads `/sites/{host:/path}`; `--sites` reads followedSites, falling back to `/sites?search=*`.
  - `--drive --recursive` lists 200 items per folder by default; `--max` caps the total; a stderr note says when more exist (:968-998).
  - Downloads overwrite the target; `--download` reads `/me/drive` (:1024).
- `S` OneDrive (:1504-1556): the path is not encoded. Upload is one PUT with no size check (:1513-1515).
- `shapeDriveItem` (`M/groups/drive-item.ts:22-40`): `ref` is `drives/<d>/items/<i>`, or null without `parentReference.driveId`. Its only user is `search --in files` (`search.ts:28,80`).
- `client.download` (`M/graph/send.ts:335-362`): sends the bearer only on the first hop and buffers the whole body (:195-205). No size cap, no 429/503 retry.
- `resolveOutPath` (`M/write.ts:121-136`): `--out` is a **file** path. Its folder must exist inside the cwd, and the name is kept as given.
- `writeLocalFile` (`M/write.ts:143-161`): without force, the `wx` flag refuses an existing file but leaves a partial new file on a write error. With force, a temp file is renamed into place. Its only user is `meetings transcript` (`meetings.ts:129-158`).
- Not found:
  - a local file-name check for `/`, `\` or a leading dot. `encodeSegment` (`M/graph/target.ts:20`) refuses only empty or dot-only segments.
  - a `<ref>` parser
  - a drive-path segment encoder
- `uploadFileInChunks` (`M/graph/upload.ts:29-59`): sends 320 KiB-multiple chunks, refuses an empty or shrinking file, and returns the last response. Its only user is mail (`mail-write.ts:84-91`, inline below 3 MiB).

**B. Notes and tasks**
- `S` OneNote (:1729-1814):
  - `--read --json` gives the raw HTML.
  - `--create` posts HTML with the title and `--body` unescaped (:1796).
- `S` Planner (:1816-1922):
  - Comment: "Planner rejects OData params … slice client-side" (:1821).
  - `--my-tasks` gives `bucketId`/`planId` only.
  - Create sends `dueDateTime:"<day>T00:00:00Z"` and assigns by user **id**.
  - Complete reads the task, then PATCHes with `If-Match: @odata.etag` (:1894-1899).
  - `--task-id` adds `/details` (:1907).
- `S` To Do (:1924-1982):
  - Create takes `--body`; the due date is `{dateTime:"<day>T00:00:00.000000",timeZone:"UTC"}`.
  - Complete PATCHes `status:'completed'` with no etag.
- Native: no groups and no task shaper.
- Reusable pieces: `parseDay` (`M/time.ts:47`), `resolveBody` (`M/write.ts:71`), `escapeHtml`/`htmlToText` (`M/body.ts`). `lookupUser` (`teams.ts:75`) is private to the teams group.

**C. Write safety**
- `runWrite` (`M/write.ts:184-201`): dry run unless `--yes`; exit 3 when headless, before `validate`.
- `send` (`M/graph/send.ts:231-293`):
  - A 4xx answer, 412 included, becomes `graph_error` with its `status` and is not retried (:282).
  - `headers` passes `If-Match` through (:155).
  - A write that gets a 5xx reports an unknown outcome; the hint names "Sent Items, the chat or the calendar" (:85).
- Status checks use `graphStatus` (`M/errors.ts:65`).

**D. The skill reaching users**
- SKILL.md (484 lines) and README.md (193 lines):
  - Every example runs `node "${CLAUDE_PLUGIN_ROOT}/skills/msgraph/scripts/msgraph.js"`.
  - The README describes device code (:18,57).
  - The README scope table lists 17 of the 24 `DEFAULT_SCOPES` (`M/auth/scopes.ts:8-33`). Missing: the OnlineMeeting* scopes, Notes.*, Tasks.ReadWrite, Group.Read.All.
- Versions: `plugin.json:8` is `1.0.35`; SKILL.md `metadata.version` is `0.2.0`.
- `BaseExtensionInstaller.install()` (`src/agents/core/extension/BaseExtensionInstaller.ts:633-694`): copies to `~/.codemie/claude-plugin` (`rm -rf`, then a full copy) only when the version differs or nothing is installed (:665-674).
- `syncPluginSkills` (`src/cli/commands/skills/setup/sync-plugin.ts:22-66`):
  - It writes **only SKILL.md** into `~/.claude/skills/<name>/`, replacing `${CLAUDE_PLUGIN_ROOT}`.
  - It never deletes anything (one commit, d710cc67).
  - Callers: `proxy/connect-orchestrator.ts:1379`, `proxy/launch-daemon.ts:28`.
- `SkillSync` does not discover the bundled plugin (`SkillDiscovery.ts:88-106`).
- Not on PATH: no bundled skill covers it, and other skills call bare `codemie`. `resolveBinary` (`src/utils/hook-command.ts:90-101`, PATH first, then the CLI entry) serves hooks only.

**Other touched code**: the `M/index.ts:22` description lists only mail, calendar, Teams, meetings and people. Groups are registered at :34-42.

### Decisions Already in the Code
- **Group layout**: one `registerXGroup(parent, deps: GroupDeps)` per group. Groups never import each other; overflow goes to a helper file (`teams-shape.ts`).
- **Extra shapers**: shapers outside the contract table already exist (team, channel, member, meeting: `teams-shape.ts:160-192`, `meetings.ts:40`). The contract has no notebook, site, plan, bucket or list shape.
- **Writes**:
  - `authorise` runs in `validate`, so a dry run needs no write scope (`calendar.ts:314`).
  - `would` may GET its target (`calendar.ts:344-347`).
  - `--out` is checked before any request (`meetings.ts:129-139`).
- **Timeouts**: 100 s per command, 60 s idle per request (`M/env.ts:19-20`).
- **Paging**: a `--page` token holds one Graph URL (`M/output.ts:196-231`); `pageTop` sizes `$top`.

### Task Statements Checked Against the Code
- **Holds**:
  - "simple PUT, no size check" (`S`:1513).
  - "Planner etag writes" (`S`:1894).
  - "README device code".
  - D17 (the script is still tracked).
  - "The fixture references the script" (`sync-plugin.test.ts:51,60`; a string only).
  - "Six tests and the runner": `tests/integration/msgraph-{calendar-timezone,email-read,existing-invocations,meeting-start-timezone,teams-list,utc-labels}.test.ts` and `tests/helpers/msgraph-runner.ts`. email-read and teams-list hold their own path (:18).
- **Unverified**:
  - "Planner rejects OData" (a comment only; Graph docs would settle it).
  - That the last upload chunk returns the item (`upload.ts:58`).
  - That listings always carry `driveId`.
  - The scopes a tenant grants.
- **Handoff, "`writeLocalFile` never replaces without force"**: holds. A non-force error leaves a partial new file (`write.ts:146-150`); downloads are buffered first.
- **AC11 keeps the installer version gate in place.**
  - The sync never writes `scripts/` into `~/.claude/skills/msgraph/` (`sync-plugin.ts:50-57`).
  - The stale copy on users' machines is `~/.codemie/claude-plugin/skills/msgraph/scripts/msgraph.js`, removed only on a version change (`BaseExtensionInstaller.ts:665-683`).
- **`<ref>` in three forms**: no parser exists. In the script, an id or path resolves under `/me/drive` (`S`:1024,1530); only `drives/<d>/items/<i>` names a SharePoint item.
- **AC2 parity compared with the contract**: there is no contract flag for `todo --body`, Planner `/details`, `sharepoint --site --path` listing, or download by path (`--site-file`/`--drive-file`). `onenote create` takes `--file|--text`.
- **NG2**: no public-skills sync code exists in `src`, `scripts` or `.github`.
- **The pre-merge analysis's "no fake Graph / immediate writes"**: contradicted (`tests/helpers/fake-graph.ts`, `runWrite`).

### Consumers of Changed Contracts
Searched for `msgraph.js`, `msgraph-runner`, `scripts/msgraph`, `skills/msgraph` and `MSGRAPH_SCRIPT_UNDER_TEST` in `src`, `tests`, `scripts`, `.ai-run/guides`, `docs`, `package.json`, `.github` and `openwiki`.
- **Script removal**:
  - SKILL.md and README.md
  - `msgraph-runner.ts:21` and four tests
  - `msgraph-email-read.test.ts:18`, `msgraph-teams-list.test.ts:18`
  - `sync-plugin.test.ts:51,60`
  - Comment-only mentions in `M/auth/*`, `time.ts`, `calendar.ts`, `teams*.ts`, `mail-write.ts`, `scopes.test.ts:12`, `teams.test.ts:244`
- **Group list**: `M/index.ts:22`; `msgraph-cli-surface.test.ts:11-21`, :44 ("nine groups"), :80. `registration.test.ts:14` still passes.
- **Drive-item shaper**: `search.ts:28,80`.
- **Shared seams** (`runWrite`, `writeLocalFile`, `uploadFileInChunks`, `send`): mail, calendar, teams, meetings.
- **`plugin.json` version**: read by the installer (`BaseExtensionInstaller.ts:652-671`).

### Architecture and Layers Affected
- CLI (`M/index.ts`, `M/groups/*`).
- Plugin content (the skill folder, `plugin.json`).
- Tests (`M/__tests__/`, `tests/integration/`, `tests/helpers/`).
- The installer and sync are read, not changed.

### Integration Points
- Graph v1.0 `/sites`, `/drives`, `/me/drive`, `/me/onenote`, `/planner`, `/me/planner`, `/me/todo/lists`.
- Under the fake switch, upload URLs must be on the fake origin (`send.ts:242-244`).

### Patterns and Conventions
- Lists: `declareCommand` + `registerShaper` → `resolveListFlags` → `resolveListTarget` → `client.page` → `emitList`.
- Writes: `runWrite`. Errors: `MsgraphError`, `invalidInput`.
- Functions under 50 lines, files under 500.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/security/security-practices.md:147-150` documents the token-cache exception. No other guide mentions msgraph.

### Architectural Decisions
- Parent D1–D16 and child D17 (Section 8).

### Derived Conventions
- Bundled skills call bare `codemie …` with no PATH fallback.

---

## 4. Testing Landscape

### Existing Coverage
- Already covered natively: calendar labels (`calendar.test.ts:91`), the teams-list fallback (`teams.test.ts:61`), deleted replies (:88), threads and `--full` (`mail-read.test.ts:90,112`).
- Other coverage: download redirect (`send.test.ts:319`), upload chunks (`upload.test.ts:27`).
- No native counterpart: the Planner due label (`msgraph-utc-labels.test.ts:35`), the recursive SharePoint listing (`msgraph-existing-invocations.test.ts:33`), the meeting start label (`msgraph-meeting-start-timezone.test.ts:31`).

### Testing Framework and Patterns
- Vitest ^4.1.5, with `unit` and `cli` projects.
- Unit: `registerXGroup` with `{env, sink, fetch, tokens}` (`teams.test.ts:40-58`).
- Integration: `startFakeGraph`/`spawnMsgraph` (`tests/helpers/fake-graph.ts`) against a built `dist/`.

### Coverage Gaps
- No tests for the five groups.
- Fake-Graph limits: the default `scp` lacks the Files, Sites, Notes, Tasks and Group scopes (:115); replies are JSON or text only; there is no `cwd` option (:162-174), while `--out` must be inside the cwd.

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_MSGRAPH_TEST_GRAPH`/`_CLIENT_ID`/`_TENANT`/`_HEADLESS` and `CODEMIE_NO_PROMPTS` (`M/env.ts`).
- `MSGRAPH_TOTAL_TIMEOUT_MS` (100 s) and `MSGRAPH_REQUEST_TIMEOUT_MS` (60 s).

### Configuration Files
- `plugin.json` (`1.0.35`), `local-install.json` (`sound/**` only), `~/.ms_graph_token_cache.json`.

### Feature Flags and Deployment Concerns
- No flags.
- Distribution: `copy-plugins.js`, then `~/.codemie/claude-plugin` (version-gated), then `~/.claude/skills/<name>/SKILL.md`.

---

## 6. Risk Indicators

- AC11 cleanup depends on the installer's version gate. Without a version change the stale plugin copy of `scripts/msgraph.js` stays. Nothing deletes in `~/.claude/skills/msgraph/`.
- The 100 s per-command deadline covers large transfers and walks of up to 1,000 items. `download()` buffers in memory with no size cap and no 429 retry.
- No helper for `--out <folder>` or for checking metadata file names. A non-force write failure leaves a partial file.
- `<ref>` has no parser, and the id and path forms are both bare strings.
- A `--page` token holds one URL, so a recursive walk has no single continuation.
- Planner:
  - No OData (unverified), so `pageTop` may not apply.
  - Assignments are keyed by user id.
  - Bucket names need a separate call.
  - The script reads no field for the task `url`.
- A 412 arrives as a generic `graph_error`. `OUTCOME_UNKNOWN_HINT` names mail, chat and calendar only.
- The fake Graph has the wrong default scopes and no `cwd`. The surface test hard-codes nine groups.
- Parity gaps between the contract and the script (see Task Statements).
- Three script-test scenarios have no native counterpart.
- The `index.ts:22` description and the README scope table are stale.

---

## 7. Summary for Complexity Assessment

The task touches two layers: CLI (`src/cli/commands/msgraph/`) and plugin content (the msgraph skill and `plugin.json`). None of the five groups exists. The merged foundation supplies the write gate, the output contract, chunked upload, download, the local-file writer, the drive-item shaper, the fake Graph and the registration convention. The parity reference is about 530 lines of the script.

Several pieces have no helper today:
- a `<ref>` parser
- a drive-path encoder
- `--out` as a folder, with a file-name check
- the simple-upload or upload-session switch at 4 MB
- a recursive walk under a one-URL page token
- the Planner and To Do shapers
- 412 conflict reporting

There are no tests for the new groups. The test patterns exist, but the fake lacks the new scopes and a `cwd` option.

The migration deletes the script, its runner and six tests; three of their scenarios have no native counterpart yet. It also rewrites a 484-line SKILL.md and a 193-line README.

The key risks are that the stale-script cleanup depends on the version gate, that transfers run in memory under a 100 s deadline, and the parity gaps between the contract and the script.

---

## 8. External References

- **Child story** (`docs/superpowers/tasks/2026-12-15-msgraph-files-tasks-and-skill/story.md`): resolved.
  - AC4: "no partial or existing file at the target is replaced. A name from item metadata that contains `/`, `\` or a leading dot is refused."
  - AC8: "the change is not forced, and the hint says to re-read the task".
  - AC12: SKILL.md "tells the agent how to report the missing CLI".
- **Parent story** (`docs/stories/2026-12-14-msgraph-native-cli-commands/story.md`): resolved.
  - Command surface: rows `drive` … `todo` (:85-89).
  - Caps: tasks and pages 10/200; drive and sharepoint lists 50, with 200 per folder and `--max` up to 1000; others 20/200.
  - Shapes: drive item `id, name, folder, size, at, by, url, ref`; task `id, title, status, due, assignees[], bucket, list, url`.
  - `<ref>`: "a search/list `ref` (`drives/<d>/items/<i>`), a OneDrive path, or an item id".
  - D1 and D16: the script is removed and the bundled skill becomes the source.
- **Handoff notes** (`.../handoff-from-core.md`): resolved. Every seam exists at its cited line.
- **Pre-merge analysis** (`.../technical-analysis.md`): resolved. The script inventory holds; its fake-Graph and write claims are out of date.

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- `lookupUser` is at `M/groups/teams.ts:75-79`. It is private to the module (not exported). It sends `GET /users/{encodeSegment(email)}?$select=id,displayName` and returns `{id, displayName}`, with `displayName` falling back to the email. When there is no `id` it throws `MsgraphError('graph_error', 'No user was found for …')`. It runs no scope check of its own: each caller authorises first.
- `teams user <email>` (:381-395) does not use `lookupUser`. It runs its own `/users/{email}` GET with a wider `$select` (`id,displayName,userPrincipalName,mail,jobTitle,department`), authorises `['User.Read']` (:386) and shapes the result with the `teams user` shaper (`M/groups/teams-shape.ts:192-204`). `RawUser` is defined at `teams-shape.ts:67-74`.
- No other `/users/{email}` lookup exists under `M` (searched `/users/${`). `meetings.ts:244` builds `/copilot/users/{me.id}/…`, and `auth/login.ts:142 lookupUsername` is a separate lookup at sign-in.
- Consumers of the module: `registerTeamsGroup` :398, imported by `M/index.ts:12,40` and `M/__tests__/teams.test.ts:11,51`.
- The contract's task shape is `id, title, status, due, assignees[], bucket, list, url` (`docs/stories/2026-12-14-msgraph-native-cli-commands/story.md:118`). It has no percent field.
- Output goes through `fmtDt` (`S`:429-433), which prints **UTC with a `(UTC)` label**. For example, `I/msgraph-utc-labels.test.ts:45` expects `2026-11-21 10:00 (UTC)`.
- Both harnesses copy `S` into a temp directory before running it, because the repo is `"type": "module"` (`msgraph-email-read.test.ts:72-75`).
- Groups never import each other (`M/groups/teams.ts:3-4`). Shared helpers live in `M/write.ts`, `M/output.ts`, `M/graph/target.ts`, `M/time.ts` and `M/auth/scopes.ts`, which are the existing shared-module locations.
- `fmtZoned`, the local time with a `(UTC±h)` label (`time.ts:104-113`), used by calendar (`calendar.ts:71`) and meetings (`meetings.ts:53,196,217`);
- `fmtLocal`, the local time with a short zone name (`time.ts:89-96`), used by mail (`mail.ts:147,190`), search (`search.ts:105`) and teams (`teams-shape.ts:100,124`).
- In `fakeJwt`, the default `scp` (`fake-graph.ts:115`) is `User.Read Mail.Read Mail.ReadWrite Mail.Send Calendars.Read Calendars.ReadWrite Chat.Read Chat.ReadWrite`. Per-home claims can override it (:131-132).
- **"The `/users/{email}` lookup (`groups/teams.ts:75`) moves to a shared module, because groups never import each other"**: holds. `lookupUser` is at :75-79 and private to the module, and the rule is stated at :3-4. Its three consumers are :149, :212 and :336. `teams user` (:387) is a separate GET, not this function.
- **"The fake Graph gets the Files, Sites, Notes, Tasks and Group scopes and a `cwd` option"**: both are missing today (`fake-graph.ts:115`, :162-174).
- `lookupUser` (if moved): `teams.ts:149,212,336`. There is no consumer outside the file.
