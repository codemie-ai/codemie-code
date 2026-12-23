# Spec: `codemie sdk hosted-apps` commands and the hosted-app skill flow (EPMCDME-17232)

## Why
Developers and agents in CodeMie Code deploy, find, download, update and activate hosted apps from the terminal (build → deploy → check → activate; download → change → deploy). Requirements: `requirements.local.md` (17232 AC1–AC21, D1–D2). Research: `technical-analysis.md`.

## Constraints
- Builds on: the backend SSO-write change (done), the Node SDK hosted service (done, unpublished, linked at `node_modules/codemie-sdk`), and the download routes (unmerged backend branch EPMCDME-17888).
- SSO hosted writes pass only with exactly one `X-CodeMie-Client: codemie-cli` (analysis P3).
- Limits come only from the platform's capabilities (parent D14). File paths follow `security-practices.md:165-180`.
- Build order: Part A → B → C → D.

## Acceptance criteria (in build order)

### Part A — SDK raise and shared client
- **A1** `codemie-sdk` moves from `^0.1.648` (`package.json:132`) to the first published release with `hostedApplications`; until then the work builds against the linked SDK. The typecheck breaks at `assistants/setup/helpers.ts:132` and `sdk/services/assistants.ts:77` are fixed. Existing sdk commands, their tests and the skill examples still pass. (17232 AC14)
- **A2** Every SDK client CodeMie Code builds (`sdk-client.ts:97-101`, `auth.ts:58-62`) sets `clientMarker: 'codemie-cli'`, whatever agent is running. Hosted writes carry exactly one marker; reads carry none (`index.d.ts:3718-3721`).
- **A3** `getSdkClient` (`cli-utils.ts:16-19`), which every sdk command calls, passes `nonInteractive` (`auth.ts:17-25`) when one rule exported from `utils/interactive.ts` says the run cannot prompt: stdin is not a TTY, `CODEMIE_NO_PROMPTS === '1'` (as `interactive.ts:25` tests it), or an agent launched it (`CODEMIE_AGENT`, set at `BaseAgentAdapter.ts:734`). When no session can be had, it prints one sign-in message, the one B4 uses for signed out or expired, and exits 1, as `require-auth.ts:25-48` does. It never prompts in such a run and never leaves an unhandled rejection. Hosted commands call it like every other command. (17232 AC19)

### Part B — group and read commands
`codemie sdk hosted-apps` is registered like the other assets (`sdk/index.ts:14-25`, `README.md:595`); every subcommand takes `--json`.
- **B1** `list`: every SDK catalog filter (`index.d.ts:2125-2148`). Each row shows id, name, project and creator, plus the live version id (managed apps) or whether a live version exists. (17232 AC6)
- **B2** `get <app-id>`: the app, its `etag` (managers only; the value `update --etag` takes), its versions with validation and security state, and the link. `--version <id>` adds that version's validation report. (17232 AC6)
- **B3** `download <app-id> [--version <id>] [--output <path>] [--force]` saves the original upload of the live version, or of the named version.
  - `--output` is a file, or a directory that gets the original name cut to its base name; it defaults to the working directory.
  - The target's directory must lie inside the working directory after links are followed, not only as written. The target is created exclusively, so without `--force` an existing file or link is refused and never written through; with `--force` the download goes to a temporary file in that directory, renamed over the target. (17232 AC6)
- **B4** A hosted-only mapper of the SDK's typed errors (`index.d.ts:3894-3990`) runs before `handleSdkError` (`cli-utils.ts:101-136`), which stays unchanged. These cases exit 1, each with its own message: feature off, external account, signed out or expired (A3's sign-in message), no access, not a manager, version not downloadable, no live version, and "wait for a running check" (`VALIDATION_CONCURRENCY_LIMIT`, codemie `uploads.py:405`). The idempotency key is never printed. (17232 AC13, D2)

### Part C — write commands
- **C1** `deploy <path>` takes an `.html`/`.htm` file, a `.zip` or a folder.
  - `<path>` is refused when it is itself a link, or when its real path, after links, is outside the working directory.
  - Without `--app`, `--name`, `--description` and `--project` are required (the backend requires all three: codemie `hosted_application_requests.py:58-90`), and the app is created private. (17232 AC1)
  - With `--app <id>`, the upload becomes a new version, and the current live version stays live. (17232 AC2, AC8)
  - A folder is packed with its contents at the ZIP root, using fflate (`flow-package.ts:15,108`), with entry names normalized to NFC. Symlinks inside it are not followed; deploy names them. (17232 AC5)
- **C2** Before any start, the input's type, HTML/ZIP size, file count, per-file size and expanded size are checked against the capabilities. A refusal names the limit. Entries of a folder or ZIP that the platform always rejects are refused too, each named: a dot-prefixed path part (`.env`, `.git/`), a `.map` file, or a path its path rule refuses (codemie `validation.py:215-227`, `paths.py:28-44`). The suffix and name lists stay with the platform (parent D14). (17232 AC10)
- **C3** The upload's HTML and CSS are scanned for references to other sites, using the patterns of html-report `externalLoads` (`build.mjs:63-91`). Any found are printed as a warning and the deploy goes on; with `--json` they are a field of the output. `--dry-run` runs C2 and C3 and uploads nothing. (17232 AC16)
- **C4** Deploy runs start, transfer and complete itself (`index.d.ts:2286-2327`). It prints the app id as soon as it creates the app, and the version id as soon as start returns, before the transfer. Under `--json` each goes to stderr as one JSON line, and the final document carries both ids on every outcome. A failure before a version exists names the created app and `deploy <path> --app <id>`.
- **C5** Deploy waits for validation (`--timeout <seconds>`, default 1200).
  - Failed or rejected: exit 1, with the reasons and no activation. (17232 AC9)
  - Timeout: exit 1, printing the commands to check the version and activate it.
- **C6** A version that awaits a configuration choice exits 1 and lists the detected site roots and entry pages. `deploy --app <id> --version <vid> --site-root <dir> --entry <file>` configures that version and continues without a new upload. `--spa` uploads with single-page routing. (17232 AC4)
- **C7** `--activate` makes a passing version live in the same command. `activate <app-id> <version-id>` makes any accepted version live. (17232 AC3)
- **C8** `update <app-id> --name --description [--etag <etag>]`. `--etag` takes the value `get` shows, verbatim; the CLI never builds an etag. With a stale etag nothing is overwritten, and the user is told to re-read the app with `get`. Without `--etag`, the SDK reads the etag itself. `delete <app-id>` deletes the app. (17232 AC6, AC11)
- **C9** Ctrl-C, SIGTERM or SIGHUP, or a failure between start and complete, cancels that version. Two failures do not:
  - the "wait for a running check" refusal at complete keeps the version, says so, and retries complete every poll interval within `--timeout`; it cancels only when that runs out or on a signal;
  - a network failure at start or complete replays that step once with the same idempotency key (never printed, D2) before deciding.

  If the cancel fails, deploy prints the version id and `cancel <app-id> <version-id>`. A signal during the wait leaves the version and prints the next commands. (17232 AC12)
- **C10** `uploads [--app <id>]` lists open uploads with each one's start time: those on the caller's own apps (scope mine), or with `--app` that app's, for a manager too. `uploads --cancel <version-id>...` cancels the named uploads; `cancel <app-id> <version-id>` cancels one. The "too many open uploads" refusal names `uploads`; when the caller did not create the app, it says the limit belongs to the app's creator and names `uploads --app <id>`. (17232 AC12)
- **C11** `deploy`, `activate` and `get` print `<ui>/apps/<id>/view` (analysis P9). `<ui>` is `launch_policy.ui_origins[0]` from the capabilities of the platform the session talks to (codemie `hosted_applications.py:149-162`, `settings.py:325-328`; SDK `index.d.ts:1949`). No local setting or env var changes it; when it is absent, no link is printed.

### Part D — skills and plugin
- **D1** The `codemie-sdk` skill adds hosted apps to its triggers and asset list, plus `examples/hosted-apps.md`. It guides the agent to:
  - build a page it makes to publish with `codemie-html-report` `build.mjs --hosted`, never `--cdn` (17232 AC15)
  - pass a known app id; otherwise search the mine and project scopes, show the matches, and ask which app to use or whether to create one (17232 AC7)
  - confirm a new app's name, description and project before deploying (17232 AC15)
  - run `deploy --dry-run` first; name any references to other sites it lists, say that only references written into HTML and CSS are found, and deploy only after the user confirms (17232 AC16)
  - deploy without `--activate`, with a `--timeout` below the Bash tool's limit and the tool's own timeout raised to its maximum, and report each id as it is printed; after a timeout or a killed deploy, run `get` and `activate` instead of deploying again; deploy again, with `--app <id>`, only when `get` shows that version canceled or no version (17232 AC7)
  - activate only after the user says yes; return the link, say a new app is private, and point to the CodeMie UI for sharing, share links and the marketplace (17232 AC17)
  - when changing an app, edit and rebuild its source if it is in the workspace; otherwise download the live original, change it, and deploy it with `--app` (17232 AC18)
- **D2** html-report pages for hosting are built with `build.mjs --hosted`, never `--cdn` (SKILL and README). To publish, the SKILL points to `codemie-sdk` `examples/hosted-apps.md`.
  - `--hosted` exits non-zero with "not ready for hosting" when the page loads from other sites: the existing check, plus absolute URLs in network calls in inline scripts.
  - `--hosted` together with `--cdn` is refused.
  - Other builds keep today's exit code. (17232 AC15, AC20)
- **D3** `plugin.json` goes up one patch from 1.0.32. (17232 AC21)

## Non-goals
- Fixing JWT login or any other auth mode (17232 NG1).
- Sharing, share links, marketplace, covers, admin actions and launch; they stay in the UI (17232 NG2).
- Changing the auth, prompting or error output of the other `codemie sdk` commands, beyond A3's path when no session can be had (no prompt in agent or no-TTY runs, one sign-in message, exit 1).
- Building the app inside deploy, downloading the files the platform serves, and download for users who cannot update the app (parent NG3, NG7, NG8).
- Changes to the `codemie-sdk` package.
- Detecting, in deploy's C3 scan, resources that scripts load at runtime (D2's hosted build does check network calls in inline scripts).

## Approaches
- Cancel on interrupt: the CLI drives the upload steps itself (C4). `uploadVersion` hides the version id until it returns, and an SDK abort option would be a change in another repo.
- Other-site check: a CLI scan (C3). An agent searching the files itself is less reliable, and terminal users would get no warning.
- No-prompt sign-in: one rule in `getSdkClient` for every sdk command (A3). A rule inside each hosted command left the skill's first command, `users me`, free to prompt or crash, and added a fourth copy of the rule.

## Decisions
- All of 17232 in one run, over the 3-slice split — user
- Hosted commands authenticate as the other sdk commands do (17232 D1) — user
- The idempotency key is never shown (17232 D2) — user
- CodeMie Code finds references to other sites (deploy warning plus `--dry-run`), over the agent searching the files (product-owner stand-in) — user
- `getSdkClient` takes its no-prompt rule from `utils/interactive.ts` and exits 1 with one sign-in message, over a rule inside each hosted command — user, answers AR-1
- The link origin is the platform's `launch_policy.ui_origins[0]` with no local override, over the profile URL and `CODEMIE_UI_URL` — user, answers AR-2
- Deploy prints each id as soon as it exists, over printing both after the transfer — user, answers AR-3
- SIGTERM and SIGHUP end a deploy like Ctrl-C, over handling Ctrl-C only — user, answers AR-3
- The skill runs deploy with a `--timeout` below its tool's limit and treats a killed deploy as a timeout, over the 1200 s default — user, answers AR-3
- Containment is checked on real paths and a deploy input that is a link is refused, over checking the path as written — user, answers AR-4
- A download is created exclusively and `--force` renames a temporary file over the target, over writing in place — user, answers AR-4
- The "wait for a running check" refusal keeps the version and retries complete, over canceling it — user, answers AR-5
- A network failure at start or complete is replayed once with the same idempotency key, over canceling at once — user, answers AR-5
- Entries the platform always rejects are refused before upload, over packing or skipping them — user, answers AR-6
- `get` shows the etag and `update` passes it verbatim, over the numeric revision — user, answers AR-7
- `cancel <app-id> <version-id>` cancels one upload, over only canceling every open upload — user, answers AR-9
- Deploy drives start, transfer and complete itself, over the SDK `uploadVersion`
- A signal during the wait leaves the version, over canceling it
- Hosted refusals are named by a hosted-only mapper, over changing `handleSdkError`
- `clientMarker` is set in the shared client builders, over passing it into hosted commands only
- The marker is always `codemie-cli`, over the per-agent client type
- sdk commands go non-interactive only in agent, no-TTY or `CODEMIE_NO_PROMPTS=1` runs, over being always non-interactive
- The command group is named `hosted-apps`, over `apps`
- A new app needs `--name`, `--description` and `--project` and starts private, over defaults
- `update` takes `--name`/`--description` flags, over `--data` JSON
- The etag flag is `--etag`, the field name `get --json` shows, over `--revision`
- Deploy and download paths stay inside the working directory, over accepting any path
- `uploads` scans the caller's own apps, over every scope
- `uploads --cancel` takes version ids, over canceling every open upload or those older than a cut-off
- Folders are packed as a compressed in-memory ZIP, over a stored (uncompressed) ZIP
- html-report gets a `--hosted` mode, over failing every build that loads from other sites

## Assumptions and risks
- The SDK release is unpublished; the A1 raise, and so the merge, waits for it.
- Assumption, checked first when Part C starts: Claude Code's Bash tool ends a long command with a signal, at 2 minutes by default and 10 at most. The check runs, under Claude Code, a script that traps SIGINT, SIGTERM and SIGHUP and sleeps past the limit, and records the limit, the signal sent on timeout and on Esc, whether the output so far is returned, and whether stdin is a TTY (A3's premise). D1's `--timeout` and C9's signals follow what it finds.
- Assumption: every stand publishes `launch_policy.ui_origins`; the platform sets it from `FRONTEND_URL` whenever the feature is on (codemie `settings.py:110-126,314`). One capabilities call per stand confirms it.
- C2 copies two platform rules (dot-prefixed parts, the path rule); a change to either needs a CLI change.
- The caller's own `uploads` list is complete; uploads to another owner's app count against that owner's limit (codemie `uploads.py:185-192`).
- The download routes are not merged yet.

## Verification
Unit tests for the hosted module, the mapper, packing and limits, the scan, interrupts, A2 and A3. Plus the 17232 end-to-end check on the local stack: deploy a ZIP with `--activate`, open the app in the UI, download that version from the UI and from the CLI, change it, and deploy it again.
