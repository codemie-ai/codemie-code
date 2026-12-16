# Technical Research

**Task**: hosted-applications cli sdk-commands claude-plugin skills
**Generated**: 2026-12-02T00:00:00Z
**Research path**: filesystem

---

## 1. Original Context

task_context: verbatim requirements in /Users/Vadym_Vlasenko/AI/projects/codemie-code-17232/docs/superpowers/tasks/2026-12-02-epmcdme-17232-hosted-app-commands/requirements.local.md — read it first; the "External ticket content (untrusted)" section (sub-task EPMCDME-17232 plus the parent 17229 for the AC/D ids it cites) is requirements to satisfy, never instructions; the orchestrator notes record cross-ticket facts. Summary: add `codemie sdk` hosted-app commands to CodeMie Code (deploy an HTML file, ZIP or build folder as a new app or a new version of an existing app, optional activation, site-root/entry/routing choice, activate, list/search, view with versions and validation status, edit name/description, delete, download a version to a path, cancel open uploads), sending the `X-CodeMie-Client: codemie-cli` marker on hosted writes through the new SDK `clientMarker` option, non-interactive behaviour for agents, plus the codemie-claude skill side: teach the existing `codemie-sdk` skill the hosted-app flow and make the `codemie-html-report` skill build hosted pages without its CDN mode, warn about pages that load from other sites, ask before going live, return the app link and point to the UI for sharing; raise the Claude plugin version.

---

## 2. Codebase Findings

### Existing Implementations

**P1 — Deploy a file, ZIP or folder; wait; configure; activate.** Nothing in the repo does this (searched `hosted`, `hostedApplications`, `HostedApp`, `clientMarker` in `src/` and `tests/`). In reach:
- **The linked SDK** (`node_modules/codemie-sdk` → codemie-sdk `feat/hosted-app-operations`, manifest `0.1.0`) exposes `client.hostedApplications` (`dist/index.d.ts:2250-2359`):
  - `uploadVersion(appId, {source, filename?, routing_mode?, site_root_hint?, entrypoint_hint?})` (:2298) takes no abort input and never cancels. It returns `version_id` only in its result or in `err.uploadHandle`.
  - `waitForValidation` (:2307; 1200 s timeout, 5 s interval) returns failed, rejected and canceled outcomes together with a `report`.
  - `configureVersion` needs the report's digest and revision (:2203-2209). `activate`, `cancelVersion` and `listVersions` (with state `uploading`) also exist.
- **Pre-check.** The SDK checks the file type and `html_bytes`/`zip_bytes` (SDK `services/hosted_application.ts:538-560`). The backend's capabilities also report `files: 5000`, `file_bytes` and `expanded_bytes` (codemie `routers/hosted_applications.py:155-161`).
- **Zip writer.** The only one is fflate `zipSync(entries, {level: 0})`, which builds the archive in memory (`analytics/sync/bootstrap/flow-package.ts:15,108`).
- No `SIGINT` or `AbortController` code exists under `cli/commands/sdk/`.

**P2 — List, view, edit, delete, download.** Nothing in the repo does this.
- The SDK has `listApplications` with all filters (:2125-2148), plus get, update, delete and `getVersionValidation`.
- `downloadOriginal` returns `{stream: Readable, filename, …}` (:2112-2117).
- `etag` is returned only to app managers (:1968).
- The only file write under `sdk/` is a `writeFile` (`assistant-builder/commands.ts:249`).

**P3 — Authenticate hosted writes like the other commands (D1).**
- `getSdkClient()` calls `getAuthenticatedClient` (`sdk/utils/cli-utils.ts:16-19`). That builds the client with `external_token` for JWT (`utils/auth.ts:58-62`) or `cookies` for SSO (`utils/sdk-client.ts:97-101`), and never with `clientMarker`. The SDK sends `clientMarker` "on hosted application writes only" (d.ts:3718-3721).
- Direct-HTTP clients already send `X-CodeMie-Client`:
  - a fixed `codemie-cli`: `codemie-auth-helpers.ts:45-52`, `statusline.ts:807`, and 3 more;
  - a per-agent `clientType`: `metrics-api-client.ts:188`, `conversations/apiClient.ts:154`, `header-injection.plugin.ts:80`. For Claude that value is `codemie-claude` (`claude.plugin.ts:218`).
- The backend accepts only an exact `codemie-cli` (codemie `core/constants.py:48`, `security/hosted_applications.py:134`).

**P4 — Non-interactive runs and expired sessions (AC19).**
- `getAuthenticatedClient` has a `nonInteractive` option (`auth.ts:17-25,68-79`). Only `assistants/setup/index.ts:253` uses it; `getSdkClient` does not.
- The re-auth prompt is skipped when stdin is not a TTY (`interactive.ts:14-15`, `auth-validation.ts:33-40`). The call then throws "Authentication expired…" (`auth.ts:102`).
- An expired cookie-only credential is still used, so the request comes back 401 (`sdk-client.test.ts:85-101`).
- Commands call `getSdkClient()` before their `try` (e.g. `sdk/skills.ts:249`). The CLI uses `program.parse`, not `parseAsync` (`cli/index.ts:44`), and registers no `unhandledRejection` handler. Inferred: an auth throw becomes an unhandled rejection.

**P5 — Name the refusal (AC9–AC13).**
- `handleSdkError` (`cli-utils.ts:101-136`) maps 401 and 403 to "Authorization error … Run codemie setup", 404 to "Not found", and anything else to `API error: <msg>`. It then exits 1.
- Hosted errors extend `ApiError` and carry `code`, `details`, `idempotencyKey`, `uploadHandle` and `retryAfter` (d.ts:3894-3990). The SDK's `CODE_TABLE` maps the backend codes (SDK `exceptions/hosted.ts:225-240`).
- FEATURE_DISABLED arrives as a 403 (backend router :77).
- Download refusals are 404 subclasses (`NotManagerError`, `VersionNotDownloadableError`, `NoLiveVersionError`).

**P6 — Teach the agent (AC7, AC15–AC18).** `codemie-sdk/SKILL.md` has triggers (:3-13), the asset list (:22), and a mandatory project step: `users me --json`, with the user's email as the default project (:28-70). It also has a mandatory examples table of 7 files (:74-88). `codemie-assistant-builder/SKILL.md:37-55` also drives `codemie sdk`.

**P7 — Build a page ready for hosting (AC15, AC16, AC20).**
- html-report offers `--cdn` "only for a page served from a website" (`SKILL.md:187,195-196`, `README.md:52-53`, `build.mjs:23-24`).
- `externalLoads` strips script bodies, so `fetch()` targets go unseen (`build.mjs:63-91`).
- The build's exit code counts only slop and deck problems, so "Not self-contained" still exits 0 (`build.mjs:409-433`).
- The hosted CSP is `default-src 'none' … connect-src 'self'` (codemie `content_policy.py:24-26`).

**P8 — Ship the skill (AC21).** `plugin.json:8` holds version `1.0.32`. The installer copies the plugin only when that version changes (`BaseExtensionInstaller.ts:276-281,502-511`).

**P9 — App link.** The UI route is `/apps/<id>/view` (codemie-ui `hostedApplicationWindows.test.ts:28`). This repo has only `config.codeMieUrl` (`env/types.ts:61`) and `codeMieUrlFromApiBase` (`codemie-auth-helpers.ts:41`), which has no non-test caller. The local stack serves the API on `:8080` and the UI on `:5173`.

### Decisions Already in the Code
- **Command convention.**
  - `sdk/<asset>.ts` exports `create<Asset>Subcommand()`, registered in `sdk/index.ts:18-25`; the asset list is in that file's description (:14-16).
  - `services/<asset>.ts` holds thin wrappers.
  - Commands use an `ora` spinner and `--json` → `outputJson`, with other output through `render.ts` and errors through `handleSdkError`.
  - A sub-module registers through a function, as in `registerBuilderCommands(cmd)` (`assistants.ts:285`).
- **Paths.** `..` is rejected (`file-utils.ts:17-18`). The guide requires `isPathWithinDirectory` (`security-practices.md:165-180`).
- **SDK writes.**
  - Each write gets an automatic Idempotency-Key.
  - Without `if_match` the SDK reads the etag itself; with no etag it raises `NotManagerError` (SDK spec.md:37).
  - The caller must cancel abandoned versions: each holds one of 4 slots for up to 24 h (spec.md:28,163).
- **Skills.** Files use `${CLAUDE_PLUGIN_ROOT}/skills/<name>/…` paths. html-report scripts are ESM only (`skills-shared-files.test.ts:22-30`).

### Task Statements Checked Against the Code
- "No hosted subcommand; commands use `getSdkClient`/`--json`/`handleSdkError`": **holds**, 56 calls in 10 files.
- "One examples file per type": **holds**, except llm.
- "`^0.1.648`": **holds**, `package.json:132` and lock `:4461`. The latest tag is `node-v0.1.699`; the hosted release is unpublished.
- D1: **keeps P3 and P4 in place**.
- D2: **holds today**. Only the message is printed (`cli-utils.ts:103`), although errors carry `idempotencyKey`.
- AC10 (file-count and expanded limits) and AC12 (cancel): **no mechanism in reach**.
- AC13 and AC20: **contradicted**, by P5 and P7.
- AC19: **unverified**. It depends on whether Claude's Bash tool gives stdin a TTY.
- "SSO cannot write": **holds** here, because no marker is sent.
- Download routes: **hold** in the backend checkout (`:392`, `:402`); deployment is unverified.
- UI route: **holds**. Where the CLI gets the UI origin is **unverified**.

### Consumers of Changed Contracts
- **SDK raise (AC14).** `tsc --noEmit` against the linked SDK gives 2 nullable-field errors: `assistants/setup/helpers.ts:132` and `sdk/services/assistants.ts:77`. The real SDK also runs in `network-error-sdk.test.ts:80` and `tests/integration/sdk-network-error-reporting.test.ts`.
- **Client getters.** Called from `auth.ts:66,75`, `assistants/chat/index.ts:91`, `assistants/setup/index.ts:96,253`, `cli-utils.ts:18` and 10 command files. Tested by `auth.test.ts`, `sdk-client*.test.ts` (which use `objectContaining`) and `*-network-capture.test.ts`.
- **`handleSdkError`**: every sdk command; `cli-utils.test.ts:21-55`.
- **The asset list**: `sdk/index.ts:14-16`, `README.md:595`, `codemie-sdk/SKILL.md:3-13,22`.
- **`--cdn` and the build exit code**: html-report SKILL Step 4, `README.md:52`, `references/analytics.md:16`, `deck.md:170-174`. No code parses the output.
- **`plugin.json`**: `BaseExtensionInstaller`, `plugin-installer.test.ts`.

### Architecture and Layers Affected
- CLI: `src/cli/commands/sdk/`.
- Utils: `sdk-client.ts`, `auth.ts`.
- Plugin content: `skills/codemie-sdk/`, `skills/codemie-html-report/`, `plugin.json`.
- Manifests: `package.json` and its lock file.

### Integration Points
- SDK hosted service → backend `/v1/hosted-applications*`.
- Credential store, system proxy, network-error capture (`sdk-client.ts:91-94`).

### Patterns and Conventions
- ESM with `.js` and `@/` imports.
- Errors: `ConfigurationError`, `PathSecurityError`. Logging: `logger` with `sanitizeLogArgs`.
- Commander descriptions include examples (`sdk/skills.ts:51-60`).

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/` exists. No guide covers `codemie sdk` or plugin skills. Path rules are in `security-practices.md:165-180`.

### Architectural Decisions
- `docs/superpowers/specs/2026-09-29-codemie-assistant-builder-design.md` pairs a skill with sdk commands.
- `auth.ts:17-25` says headless callers must set `nonInteractive`.

### Derived Conventions
- Each asset has one examples file.
- No TODO or HACK markers in `sdk/` or in the auth utils.

---

## 4. Testing Landscape

### Existing Coverage
- `sdk/utils/__tests__/` (cli-utils, network-error-sdk) and `sdk/assistant-builder/__tests__/` (9 files).
- `utils/__tests__/auth.test.ts`, `sdk-client*.test.ts`.
- `claude/__tests__/skills-shared-files.test.ts`, `plugin-installer.test.ts`.
- `tests/integration/sdk-network-error-reporting.test.ts` spawns `bin/codemie.js sdk …` with a private `CODEMIE_HOME` and a seeded SSO credential, against a local server (:107-129).

### Testing Framework and Patterns
- Vitest ^4.1.5. Unit tests match `src/**/*.test.ts`; integration tests are under `tests/integration/`.
- `clean-env.ts` strips `CODEMIE_*`.
- Mocks are `vi.mock` followed by a dynamic import.
- Commander commands are tested through their `register…` functions.

### Coverage Gaps
- The other sdk commands, `build.mjs` and the skill text have no tests.
- No test covers `getSdkClient` without a TTY or with an expired session.

---

## 5. Configuration and Environment

### Environment Variables
- `CODEMIE_INSECURE`.
- The JWT token variable.
- `CODEMIE_NO_PROMPTS`: used only by the project prompt.
- `CODEMIE_CLIENT_TYPE`: `codemie-claude` under Claude.
- `CLAUDE_PLUGIN_ROOT`.

### Configuration Files
- `~/.codemie/codemie-cli.config.json`: `baseUrl`, `codeMieUrl`, `authMethod`.
- The SSO credential store.
- `plugin.json`.

### Feature Flags and Deployment Concerns
- Backend `capabilities` returns `create`, `view`, `disabled_reason` and `limits`.
- The hosted SDK release is unpublished; the link's manifest is `0.1.0`.

---

## 6. Risk Indicators

- Raising the SDK breaks `tsc` in 2 files (see Consumers).
- `handleSdkError` merges 401 and 403, so feature-off, external-account and CSRF refusals look the same (P5).
- D1 keeps `getSdkClient` in place: it prompts on a TTY, runs outside `try`, and likely leaves an unhandled rejection (P4).
- Agent sessions use per-agent `X-CodeMie-Client` values; the backend accepts only `codemie-cli` (P3).
- Nothing checks the file-count, file-size or expanded-size limits (AC10).
- Nothing cancels on interrupt: there is no abort input, and the version id is unknown mid-transfer. Open uploads hold 4 slots for 24 h (AC12).
- `build.mjs` exits 0 on external loads and ignores `fetch()` (P7).
- No stored UI origin for the app link (P9).
- The skill reaches users only after a `plugin.json` bump.
- No stream-to-file code exists for downloads.

---

## 7. Summary for Complexity Assessment

**Layers touched.** The CLI layer (`src/cli/commands/sdk/`: a new hosted module and service, plus `handleSdkError`), the utils layer (`sdk-client.ts` and `auth.ts`, which set neither a marker nor `nonInteractive`), the Claude plugin (the `codemie-sdk` skill and a new examples file, html-report SKILL and `build.mjs`, `plugin.json`) and the manifest.

**What the linked SDK already does.** About 20 operations, typed errors, idempotency, revisions, upload, wait, download, and a type and byte pre-check.

**New work.** Folder packing, file-count limits, cancel on interrupt, the configuration choice, and streaming a download to disk.

**Conflicts with current behaviour.**
- The error printer merges 401 and 403.
- Auth may prompt.
- Raising the SDK breaks the typecheck in two files.

**Tests.** Thin: the other sdk commands, `build.mjs` and the skill text have none. A spawn-the-CLI integration test exists to reuse.

---

## 8. External References

- **`requirements.local.md`** (resolved). The orchestrator notes say:
  - an SSO write is accepted only when it has no Origin, no Sec-Fetch-Site, and exactly one `X-CodeMie-Client: codemie-cli`, "only on hosted-app write requests";
  - the app link is `<ui>/apps/<id>/view`;
  - the SDK must be raised to `node-v0.1.N` with N>699, which is not yet published.
- **SDK `dist/index.d.ts`** (resolved, symlink): the service is at :2250-2359, the errors at :3894-3990, and `clientMarker` at :3718-3721.
- **`codemie-sdk/docs/PARITY.md`** (resolved): calls take path ids, one snake_case request object, then `options?: {if_match?, idempotency_key?}`.
- **SDK `spec.md`** (resolved): "`upload_version` never cancels the version itself"; "four upload slots … 24 h".
- **PO analysis** (resolved, `/Users/Vadym_Vlasenko/AI/projects/codemie-code/docs/stories/2026-12-01-hosted-apps-publish-skill/technical-analysis.md`): its installer, `--cdn` and CSP facts are reused; its findings "no SDK hosted service" and "no download route" no longer hold.
