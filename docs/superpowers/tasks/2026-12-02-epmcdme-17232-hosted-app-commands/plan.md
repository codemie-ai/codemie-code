# Hosted-app commands and skill flow (EPMCDME-17232) Implementation Plan

> **For agentic workers:** implement task by task; steps use `- [ ]` for tracking.

**Goal:** `codemie sdk hosted-apps` (list, get, download, deploy, activate, update, delete, cancel, uploads) on the SDK hosted service, plus the codemie-sdk and html-report skill flow.

**Architecture:** The Commander group `sdk/hosted-apps.ts` delegates to small modules under `src/cli/commands/sdk/hosted/` (errors, deploy-input, external-loads, download, deploy-flow, interrupt) and `sdk/services/hosted-apps.ts`. Shared client changes stay in `sdk-client.ts`, `auth.ts`, `cli-utils.ts` and `interactive.ts`. The "loads from other sites" patterns live in one ESM module inside the html-report skill: `build.mjs` imports it, and the CLI loads it from the bundled plugin directory.

**Tech Stack:** TypeScript ESM, Commander, ora, fflate, Vitest, `codemie-sdk` (linked build).

**Spec:** `spec.md` in this directory. Ids A1–D3 below refer to its criteria; research is in `technical-analysis.md`.

## Global Constraints
- Commit per task using the repository's existing convention. Never commit `src/agents/plugins/claude/claude.plugin.ts`: its version constants auto-bump in the working tree.
- Build against the linked `node_modules/codemie-sdk` and never replace that link. Task 13 changes the manifest only.
- Use ESM with `.js` and `@/` imports, the project error classes (`ConfigurationError`, `PathSecurityError`), and `logger` with `sanitizeLogArgs`.
- Never print an idempotency key (D2). The hosted write marker is exactly `codemie-cli`.
- Limits come only from `capabilities().limits`. Local paths are contained on real paths: `fs.realpath` of both sides, then `isPathWithinDirectory` (`src/utils/paths.ts:229`).
- `handleSdkError` (`cli-utils.ts:101-136`) keeps its behavior.
- Every subcommand takes `--json`. Under `--json`, ids and progress go to stderr and the final document goes to stdout through `outputJson`.
- Run a test file with `npx vitest run <file>`. Mock with `vi.mock`, then a dynamic import.

## Review Focus
1. A working directory reached through a symlink (macOS tmpdirs under `/var` resolve to `/private/var`): inputs and targets inside it pass. Tested in Tasks 5 and 6.
2. `limits: {}`: no limit refusal, following the SDK rule. Tested in Task 6.
3. Upper-case `PAGE.HTML` or `SITE.ZIP` is accepted. Tested in Task 6.
4. A download with `filename: null` and no `content_length` is saved as `<app-id>.html` or `<app-id>.zip`, with no size compare. Tested in Task 5.
5. The session expires mid-deploy (401 at complete) and the cancel fails too: deploy prints the sign-in message, the version id and the `cancel` command, then exits 1. Tested in Task 8.

---

### Task 1: Linked-SDK typecheck fixes and the hosted write marker (A1 part, A2)
**Files:** Modify `src/cli/commands/assistants/setup/helpers.ts:132`, `src/cli/commands/sdk/services/assistants.ts:77`, `src/utils/sdk-client.ts:97-101`, `src/utils/auth.ts:58-62`. Test: `src/utils/__tests__/sdk-client.test.ts`, `src/utils/__tests__/auth.test.ts`.
**Produces:** `export const HOSTED_WRITE_CLIENT_MARKER = 'codemie-cli'` in `sdk-client.ts`. Its doc comment names the backend's SSO hosted-write contract.
Test-first: yes — with `CODEMIE_CLIENT_TYPE=codemie-claude` set, both the SSO and the JWT builder construct `CodeMieClient` with `objectContaining({ clientMarker: 'codemie-cli' })`.
- [ ] Fix the two nullable-field errors by narrowing or defaulting the value, with no change in behavior. `npx tsc --noEmit` no longer reports either line.
- [ ] Write both failing tests and run them: FAIL.
- [ ] Pass `clientMarker: HOSTED_WRITE_CLIENT_MARKER` in both constructors. Run: PASS.

### Task 2: One no-prompt rule and one sign-in exit in `getSdkClient` (A3)
**Files:** Modify `src/utils/interactive.ts`, `src/cli/commands/sdk/utils/cli-utils.ts:16-19`. Test: `src/utils/__tests__/interactive.test.ts`, `src/cli/commands/sdk/utils/__tests__/cli-utils.test.ts`.
**Produces:**
- `canPromptUser(): boolean`. It is false when `!process.stdin.isTTY`, when `CODEMIE_NO_PROMPTS === '1'`, or when `CODEMIE_AGENT` is set.
- `export const SIGN_IN_MESSAGE = 'CodeMie sign-in required: there is no session, or it expired. Run "codemie profile login" (or "codemie setup") and try again.'` in `cli-utils.ts`.
- `export function isGenericNetworkFailure`: the same function, now exported, with no change in behavior.

Test-first: yes — a TTY run with `CODEMIE_AGENT=claude` calls `getAuthenticatedClient(config, { nonInteractive: true })`. A TTY run with `CODEMIE_NO_PROMPTS=0` and no agent passes `nonInteractive: false`. When the call rejects with `ConfigurationError('SSO authentication required…')` or `('Authentication expired…')`, `getSdkClient` calls `console.error` once with text containing `SIGN_IN_MESSAGE`, calls `process.exit(1)`, and leaves no rejected promise.
- [ ] Write the failing tests and run them: FAIL.
- [ ] Implement. Any other client-build error prints `❌ <message>` and also exits 1; the original error goes to `logger.debug`.
- [ ] Run: PASS.

### Task 3: Hosted refusal mapper (B4)
**Files:** Create `src/cli/commands/sdk/hosted/errors.ts`. Test: `hosted/__tests__/errors.test.ts`.
**Produces:**
- `describeHostedRefusal(error: unknown, ctx?: { appId?: string; callerCreatedApp?: boolean }): string | null`
- `handleHostedError(error: unknown, operation: string, ctx?): never`. It prints the mapped message in red and exits 1; otherwise it delegates to `handleSdkError`.

Test-first: yes — one `it.each` case per refusal, each asserting a phrase:
- `FeatureDisabledError` → "turned off"
- `AccountNotSupportedError` → "external account"
- `AuthenticationRequiredError` or any `ApiError` 401 → `SIGN_IN_MESSAGE`
- another 403 → "no access"
- `NotManagerError` → "manager"
- `VersionNotDownloadableError` → "cannot be downloaded"
- `NoLiveVersionError` → "no live version"
- code `VALIDATION_CONCURRENCY_LIMIT` → "wait for a running check"
- `UPLOAD_CONCURRENCY_LIMIT` → `hosted-apps uploads`. With `callerCreatedApp: false` → "the app's creator" and `uploads --app app-1`
- `QUOTA_EXCEEDED` → "storage quota"
- `VERSION_LIMIT` → "version limit"
- `RevisionConflictError` → `hosted-apps get app-1`
- `UploadTooLargeError` / `UnsupportedArtifactError` → the SDK message

The printed output never contains the error's `idempotencyKey`. A plain `ApiError` 500 returns `null`.
- [ ] Write the failing tests, implement the mapper, run: PASS.

### Task 4: `hosted-apps` group with `list` and `get`, plus the app link (B1, B2, C11)
**Files:** Create `src/cli/commands/sdk/hosted-apps.ts` and `src/cli/commands/sdk/services/hosted-apps.ts`. Modify `sdk/index.ts:14-25` (register the group, add it to the description) and `README.md:595`. Test: `src/cli/commands/sdk/hosted/__tests__/read-commands.test.ts`.
**Produces:**
- `createHostedAppsSubcommand(): Command`
- `appLink(caps: HostedApplicationCapabilities, appId: string): string | null`. It returns `${launch_policy.ui_origins[0]}/apps/${appId}/view`, or `null` when that origin is absent.
- `getAppDetails(client, appId, versionId?)`, which returns `{ app, etag, versions, validation?, link }`.

Test-first: yes — `read-commands.test.ts` runs `list` and `get` through `createHostedAppsSubcommand()` on a mocked SDK client and fails until these filters, rows, `etag` and `link` come out:
- `list --scope mine --search x --json` calls `listApplications` with `objectContaining({ scope: 'mine', q: 'x' })`. Every SDK filter (`index.d.ts:2125-2148`) has a flag.
- Rows hold id, name, project, creator, and `active_version_id` or `has_active_version`.
- `get app-1 --json` with `ui_origins: ['https://ui.test']` outputs `etag` and `link: 'https://ui.test/apps/app-1/view'`, with no link when `launch_policy` is null. `--version v1` adds `getVersionValidation`.
- Errors go through `handleHostedError`.
- [ ] Write the failing tests, implement (ora spinner, `outputJson`, `render.ts`), run: PASS.

### Task 5: `download` to a contained path (B3)
**Files:** Create `src/cli/commands/sdk/hosted/download.ts` and register it in `hosted-apps.ts`. Test: `hosted/__tests__/download.test.ts` (real tmpdir).
**Produces:**
- `resolveDownloadTarget(output: string | undefined, filename: string | null, contentType: string, appId: string, cwd: string): Promise<string>`
- `saveDownload(dl: HostedApplicationDownload, target: string, opts: { force: boolean; signal?: AbortSignal }): Promise<void>`

`downloadOriginal(appId, versionId?)` streams into a temporary file in the target's directory, which is renamed over the target on success. Without `--force`, the target is first reserved with `open(target, 'wx')`. On failure or a signal (SIGINT/SIGTERM/SIGHUP, which `download` turns into an abort of `opts.signal`, then exits 130) the temporary file and any reservation are removed.

Test-first: yes — `download.test.ts` saves a fake `HostedApplicationDownload` stream into a real tmpdir and asserts the target's content and that no stray file is left:
- An existing file without `--force` is refused, and its content is unchanged.
- A symlink target pointing outside the working directory is refused without `--force`. With `--force` the link itself is replaced (`lstat().isFile()`) and the outside file is unchanged.
- `--output ../x` is refused, and so is an output directory that is a link to outside.
- A stream error midway leaves neither the target nor a temporary file.
- Aborting `opts.signal` mid-stream leaves neither the target, a temporary file nor the `wx` reservation, so a second run without `--force` succeeds.
- A `content_length` mismatch is refused.
- Review Focus 1 and 4.
- [ ] Write the failing tests, implement, run: PASS.

### Task 6: One deploy-input reader with checks and packing (C1, C2)
**Files:** Create `src/cli/commands/sdk/hosted/deploy-input.ts`. Test: `hosted/__tests__/deploy-input.test.ts` (tmpdir fixtures, fflate-built ZIPs).
```ts
export interface InputEntry { path: string; size: number; metadata: boolean; read(): Promise<Buffer> }
export interface DeployInput { kind: 'html' | 'zip' | 'folder'; filename: string; entries: InputEntry[]; links: string[]; artifact?: Buffer }
export function readDeployInput(argPath: string, cwd: string, limits: Record<string, unknown>): Promise<DeployInput>
export function checkDeployInput(input: DeployInput, limits: Record<string, unknown>): string[] // refusals, each naming a limit or an entry
export function buildArtifact(input: DeployInput): Promise<{ bytes: Buffer; filename: string }>
```
Rules:
- `argPath` is refused when `lstat` shows a link, or when its real path is outside the real `cwd`.
- The kind comes from the extension, case-insensitive: `.html`/`.htm`, `.zip`, or a directory. A folder's artifact is named `<basename>.zip`.
- HTML and ZIP bytes are checked against `html_bytes`/`zip_bytes` before they are read. A ZIP is inspected in memory with `unzipSync(…, { filter })`, which records names and sizes and inflates only `.html`, `.htm` and `.css`.
- A folder is walked with `lstat`. Links are not followed and are listed in `links`. Names are NFC-normalized. Packing uses fflate's async `zip` (compressed) with the contents at the root.
- Counting follows the platform (codemie `validation.py:340-389`): files only, no directory entries. Metadata (an `__MACOSX/` prefix or a `.DS_Store` name) is counted apart, never refused, and left out of a folder's pack.
- Limits: when `limits` is empty, nothing is checked. The byte limit is keyed on the artifact kind, not on `DeployInput.kind`: an HTML file needs `html_bytes`, and a ZIP or a folder (checked as its packed ZIP) needs `zip_bytes`; capabilities carry no `folder_bytes`. When that key is missing, the input is refused as "limits unavailable". When `files`, `file_bytes` or `expanded_bytes` is missing, that check is skipped. The packed ZIP is checked against `zip_bytes`.
- Entry refusals: a dot-prefixed path part, a `.map` suffix (case-folded), or a path that fails the path rule copied from codemie `paths.py:28-44`.

Test-first: yes — `deploy-input.test.ts`, first case: a folder checked against the live limits `{ html_bytes: 20971520, zip_bytes: 104857600, expanded_bytes: 524288000, file_bytes: 52428800, files: 5000 }` passes, and with `zip_bytes` removed it is refused as "limits unavailable". Then:
- A folder holding `.env`, `a.js.map`, `ok.html`, `.DS_Store` and a link: the refusals name `.env` and `a.js.map`. `.DS_Store` is neither refused nor counted. The link is listed in `links`.
- `files: 1` with two files: the refusal names the `files` limit, 1.
- A ZIP holding `__MACOSX/._x.html` does not count it. A ZIP entry `con.html` is refused.
- The input is refused when it is a link, and when it lies outside the working directory.
- A packed folder holds `index.html` at the root, and an NFD `é` file name packs as NFC.
- Review Focus 1–3.
- [ ] Write the failing tests, implement, run: PASS.

### Task 7: Shared external-loads module, deploy shell and `--dry-run` (C1 flags, C3, C6 flags)
**Files:**
- Create `src/agents/plugins/claude/plugin/skills/codemie-html-report/scripts/external-loads.mjs` by moving `externalLoads` from `build.mjs:58-91`. `build.mjs` imports it, and its behavior is unchanged.
- Create `src/cli/commands/sdk/hosted/external-loads.ts`. It resolves the module from `getDirname(import.meta.url)` four levels up, then `agents/plugins/claude/plugin/skills/codemie-html-report/scripts/external-loads.mjs`. That path is valid from `src/` and `dist/` (`scripts/copy-plugins.js:19-20`). The module is loaded with `import(pathToFileURL(path).href)`, and a missing file raises `ConfigurationError` (precedent: `resolveFlowTemplateDir`).
- Register `deploy` in `hosted-apps.ts`.
- Test: `hosted/__tests__/deploy-dry-run.test.ts`.

**Produces:**
- `loadExternalLoads(): Promise<{ externalLoads(html: string): { hosts: Map<string, number>; files: Set<string> } }>`
- `scanOtherSites(input: DeployInput): Promise<Array<{ host: string; count: number }>>`. It scans the HTML and CSS entries and reports hosts only.
- `deploy <path>` with `--app`, `--name`, `--description`, `--project`, `--version`, `--site-root`, `--entry`, `--spa`, `--activate`, `--timeout <s>` (default 1200), `--dry-run` and `--json`.

Test-first: yes — `deploy-dry-run.test.ts` runs `deploy` through the registered group on a mocked client and tmpdir fixtures, asserting the output below and that no write call is made:
- `deploy page.html --dry-run --json`, on a page loading `https://cdn.test/a.js`, outputs `other_sites: [{ host: 'cdn.test', count: 1 }]` and calls neither `createApplication` nor `startVersion`. A C2 refusal exits 1, naming the limit. For a folder holding a symlink, the warning names the link, and `--json` outputs it in a `links` field.
- A deploy without `--app` and without one of `--name`, `--description` or `--project` is refused before any request. `--dry-run` does not require those three.
- `<path>` together with `--version` is refused.
- For a fixture with a CDN script, an `@import url(https://fonts.test/x.css)` and a relative image, `loadExternalLoads().externalLoads` gives hosts `{cdn.test: 1, fonts.test: 1}` and the relative file.
- `build.mjs` no longer defines `function externalLoads` and imports it from `./external-loads.mjs`. `skills-shared-files.test.ts` still passes.
- [ ] Write the failing tests, implement, run: PASS.

### Task 8: Upload steps and cleanup (C4, C9)
**Files:** Create `src/cli/commands/sdk/hosted/deploy-flow.ts` and `hosted/interrupt.ts`, and wire both into `deploy` in `hosted-apps.ts`. Test: `hosted/__tests__/deploy-upload.test.ts` (fake service, fake timers).
```ts
export interface DeployDeps { hosted: HostedApplicationService; emit(ids: { app_id?: string; version_id?: string }): void; log(line: string): void; sleep(ms: number): Promise<void> }
export interface UploadRequest { app: { id: string } | { create: HostedApplicationCreateRequest }; artifact: Buffer; filename: string; routing: 'static' | 'spa_history'; siteRootHint?: string; entryHint?: string; timeoutSec: number; pollSec: number }
export type UploadOutcome = { status: 'queued'; appId: string; versionId: string } | { status: 'failed' | 'interrupted'; appId?: string; versionId?: string; error?: unknown; canceled: boolean }
export function runUpload(deps: DeployDeps, req: UploadRequest, signal: AbortSignal): Promise<UploadOutcome>
export function trapDeploySignals(controller: AbortController, onForcedExit: () => void): () => void // in interrupt.ts
```
Test-first: yes — `deploy-upload.test.ts` drives `runUpload` on a fake hosted service with fake timers, asserting the call order, the `emit`/`log` lines and the cancels below:
- `emit` receives `app_id` right after `createApplication` and `version_id` right after `startVersion`, before `uploadArtifact`. A new app is created without `shared`.
- A start failure on a new app logs `deploy <path> --app <id>`.
- A transfer failure calls `cancelVersion` once.
- An abort during transfer destroys the body, cancels once, and does not count the transfer's rejection as a second failure.
- A cancel that hangs past 10 s logs the version id and `hosted-apps cancel app-1 v1`.
- `VALIDATION_CONCURRENCY_LIMIT` at complete keeps the version and retries every `pollSec`. It cancels only after `timeoutSec`.
- A network failure (`isGenericNetworkFailure`, or no status) at start or complete replays that step once with the same `idempotency_key`, and nothing printed contains it.
- A second signal calls `onForcedExit`; deploy's handler prints the version id and `hosted-apps cancel app-1 v1`, then exits 130.
- Review Focus 5.
- [ ] Run, under Claude Code's Bash tool, a script that traps SIGINT, SIGTERM and SIGHUP and sleeps past the limit (spec, Assumptions). Record in `bash-tool-check.md` in this directory: the default and maximum limit, the signal sent on timeout and on Esc, whether the output so far is returned, and whether stdin is a TTY.
- [ ] Write the failing tests and run them: FAIL.
- [ ] Implement, porting the SDK sequence verbatim (`codemie-sdk/sdk/codemie-nodejs/src/services/hosted_application.ts:300-352`): `artifactKindOf`, `byte_size`, sha256, and the receipt's `version_etag` as complete's `if_match`. Send `Readable.from([artifact])`. Exactly one `finally` owns the cancel. In `deploy`, a first signal aborts and a second exits 130 (pattern: `hook.ts:1652-1666`). Run: PASS.

### Task 9: Wait, configure, activate and the final document (C5, C6, C7 `--activate`, C11)
**Files:** Modify `hosted/deploy-flow.ts` and `deploy` in `hosted-apps.ts`. Test: `hosted/__tests__/deploy-settle.test.ts`.
**Produces:** `settleVersion(deps, { appId, versionId, timeoutSec, activate, siteRoot?, entry?, spa }, signal): Promise<SettleOutcome>`. The outcome is one of `accepted`, `failed`, `rejected`, `canceled`, `awaiting_configuration`, `timeout` or `interrupted`. `canceled` (for example by another session's `uploads --cancel`) exits 1 with both ids and no `activate` call.
- `deploy --app <id> --version <vid> --site-root --entry` calls `getVersionValidation`, then `configureVersion`, which takes the report's `candidate_manifest_digest` and `configuration_revision`, then settles.

Test-first: yes — `deploy-settle.test.ts` runs `settleVersion` and deploy's ending on a fake service that returns each outcome, asserting the exit code, the printed commands and the `activate` calls:
- `failed` or `rejected` exits 1 with the report's reasons and no `activate` call.
- `canceled` exits 1 with both ids and no `activate` call.
- `awaiting_configuration` exits 1 and lists `roots` and `entries`.
- `ValidationTimeoutError` exits 1 and prints `hosted-apps get <id> --version <vid>` and `hosted-apps activate <id> <vid>`.
- A signal during the wait exits 130 with the same commands and no cancel.
- `--activate` on `accepted` calls `activate(appId, { version_id })` and prints the link.
- Without `--activate`, `activate` is never called.
- The `--json` final document carries `app_id` and `version_id` on every outcome.
- [ ] Write the failing tests, implement, run: PASS.

### Task 10: `activate`, `update`, `delete`, `cancel` and `uploads` (C7, C8, C10)
**Files:** Modify `hosted-apps.ts` and `services/hosted-apps.ts`. Test: `hosted/__tests__/write-commands.test.ts`.
**Produces:** `listOpenUploads(client, appId?)`. Without an app id it runs `listApplications({ scope: 'mine', version_state: 'uploading' })` (all pages), then `listVersions` per app, filtered to `uploading`, returning `{ app_id, version_id, created_at }`.

Test-first: yes — `write-commands.test.ts` runs each write subcommand through the registered group on a mocked client, asserting the SDK call, its arguments and the output:
- `activate app-1 v1` prints the link.
- `update app-1 --name n --etag '"app:app-1:7"'` passes `if_match` verbatim, and without `--etag` passes no `if_match`. A `RevisionConflictError` exits 1, naming `get app-1`.
- `delete` calls `deleteApplication`.
- `cancel app-1 v1` calls `cancelVersion`.
- `uploads --cancel v1 v2` resolves each version's app from the list, and an unknown id is named.
- On `UPLOAD_CONCURRENCY_LIMIT`, `callerCreatedApp` compares the app's `created_by` with the id from `getUserProfile` (`services/users.ts:3`).
- [ ] Write the failing tests, implement, run: PASS.

### Task 11: html-report `--hosted` build (D2)
**Files:** Modify `external-loads.mjs` (add `hostedLoads(html)`), `build.mjs` (`--hosted` flag and its usage line), and the html-report `SKILL.md:187,195-196`, `README.md:52-53`, `references/analytics.md:16` and `references/deck.md:170-174`: hosting uses `--hosted`, never `--cdn`, and to publish, follow `codemie-sdk` `examples/hosted-apps.md`. Test: `src/agents/plugins/claude/__tests__/html-report-hosted.test.ts`.
`hostedLoads` returns `externalLoads` plus the absolute `http(s)`, `ws(s)` or `//` URLs passed to `fetch`, `.open`, `WebSocket`, `EventSource`, `sendBeacon` and `import(` in inline scripts. With `--hosted`, any host or file prints "Not ready for hosting: …" and the build exits 2.
Test-first: yes — `html-report-hosted.test.ts` imports `hostedLoads` from `external-loads.mjs` and spawns `build.mjs` on tmpdir pages, asserting the hosts and exit codes below:
- `hostedLoads('<script>fetch("https://api.test/x")</script>').hosts` has `api.test`, and `fetch("/api")` adds nothing.
- Spawning `build.mjs p.html --hosted --cdn` exits 1 with "cannot be combined".
- A build without `--hosted` keeps today's exit code for a page that loads a CDN.
- [ ] Write the failing tests, implement, run: PASS.

### Task 12: codemie-sdk skill hosted flow and plugin version (D1, D3)
**Files:** Modify `src/agents/plugins/claude/plugin/skills/codemie-sdk/SKILL.md` (triggers :3-13, asset list :22, the examples table :74-88). Create `src/agents/plugins/claude/plugin/skills/codemie-sdk/examples/hosted-apps.md`. Raise `src/agents/plugins/claude/plugin/.claude-plugin/plugin.json` from 1.0.32 to 1.0.33.
Test-first: no — skill text has no test harness.
- [ ] Write the guidance in D1's bullet order, with exact commands:
  - Build with `build.mjs --hosted`.
  - Use a known `--app`; otherwise search `--scope mine` and `--scope project` and ask the user.
  - Confirm name, description and project.
  - Run `--dry-run` and name the listed sites ("only references written into HTML and CSS are found"), then wait for the user's yes.
  - Deploy without `--activate`, with `--timeout` = the measured tool maximum (from `bash-tool-check.md`) minus 60 s and the Bash timeout at its maximum, reporting each id as it prints.
  - After a timeout or a kill, run `get`, then `activate`. Deploy again with `--app` only when `get` shows that version canceled or no version.
  - Activate only after a yes, return the link, say a new app is private, and send sharing, share links and the marketplace to the UI.
  - To change an app: edit its source in the workspace, or `download`, change, and `deploy --app`.

### Task 13: Raise `codemie-sdk` to the published hosted release (A1) — BLOCKED
**Status: BLOCKED until the first published `codemie-sdk` release after 0.1.699 (tag `node-v0.1.N`, N > 699) that exports `hostedApplications` exists (check with `npm view codemie-sdk versions`). Until then, skip this task, change nothing, and report it as pending, not failed. The merge waits for it (spec, Assumptions).**
**Files:** Modify `package.json:132` and `package-lock.json`.
Test-first: no — a manifest change, blocked until `node-v0.1.N` (N > 699) with `hostedApplications` is published.
- [ ] Only once that release exists: change `"codemie-sdk": "^0.1.648"` to `"^0.1.N"`, then run `npm install --package-lock-only`, which leaves `node_modules` and the link untouched.
