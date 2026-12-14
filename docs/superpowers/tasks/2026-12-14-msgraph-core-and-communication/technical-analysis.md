# Technical Research — slice: core and communication

> Sliced from ../../technical-analysis.md. Kept: auth, transport, output, safety, test harness, and the mail/calendar/teams/channels/transcripts/people/org/me/claims commands. Dropped: SharePoint, OneDrive, OneNote, Planner, To Do inventory.

**Task**: msgraph microsoft-graph cli commander sdk skill auth token outlook teams calendar sharepoint onedrive onenote planner todo
**Generated**: 2026-12-14
**Research path**: codegraph

---

## 1. Original Context

Make msgraph skill script commands (src/agents/plugins/claude/plugin/skills/msgraph/scripts/msgraph.js) into native codemie CLI commands, like `codemie sdk ...` (src/cli/commands/sdk/), i.e. `codemie msgraph ...`, and update the msgraph skill (SKILL.md) to use those commands. Commands should be varied, with flags for token/cost-efficient usage (small stable JSON output shapes, field selection, limits) and be powerful/useful. Reference design from another CLI (Echo echoctl): /Users/Vadym_Vlasenko/AI/projects/other/echo/docs/proposals/msgraph-cli-reference.md — PKCE system-browser auth, 0600 token file, small stable output shapes, dry-run-by-default writes with --yes, headless refusal, AI disclosure, body from --file, read-only `graph get` escape hatch, search per entity type, retry on 429/503, paging caps, local fake Graph switch for tests. Need requirements, contracts (command surface, output shapes, auth/token compat with current msgraph.js) and a story. Of special interest: full inventory of current msgraph.js commands/flags/auth flow (device code? client id? token cache path), how `codemie sdk` is structured (commander, output formatting, JSON flags, auth), how the msgraph skill is synced from codemie-public-skills, existing tests (tests/integration/msgraph-*.test.ts, tests/helpers/msgraph-runner.ts), and how the CLI registers top-level commands.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A — reach Microsoft 365 data/actions from the terminal / an agent.**
- `msgraph.js` (`src/agents/plugins/claude/plugin/skills/msgraph/scripts/msgraph.js`, 2128 lines, CommonJS, `'use strict'`, built-in Node modules only). Single-file CLI: `node msgraph.js <command> [--flags]`; hand-rolled `parseArgs` (:1985) camel-cases `--kebab` flags, a `BOOL` set (:1988) decides value-less flags; an option value may start with `--` unless followed by a letter. `COMMANDS` map (:2073). Exports `{ graphGetAll }` when `require()`d (:2126).
- Inventory (command → flags; Graph endpoint):
  - `login [--force]` (PKCE, see B) · `logout` (deletes cache) · `status` (prints `Logged in as:` / `NOT_LOGGED_IN` / `TOKEN_EXPIRED`) · `claims [--json]` (decodes cached JWT: upn, oid, tid, deviceid, amr, scp; exit 2 when not logged in, :1597).
  - `me [--json]` → `/me`; `--json` emits a 9-field subset (:580) — the only command with a trimmed JSON shape.
  - `emails` `[--limit N=10] [--unread] [--search Q] [--folder NAME] [--read ID] [--conversation CONV_ID] [--send TO --subject --body] [--json]`; `--draft [--to/--cc/--bcc A,B] [--subject] [--body | --body-file F] [--html] [--attach F1,F2] [--json]` → `/me/messages`, `/me/mailFolders/{f}/messages`, `/me/sendMail`; draft attachments inline <3,000,000 B, upload session ≤150 MiB in 3.2 MiB chunks (:58-60, :649). `--conversation` pages ≤500 and sorts client-side (Graph rejects `$orderby` with conversationId filter, :773). `--send` sends immediately, single recipient, Text body.
  - `calendar [--limit N=10] [--json]` → `/me/calendarView` now→Jan 1 next year; `--create TITLE --start --end [--location] [--timezone=UTC] [--body] [--attendees]` → `POST /me/events`; `--availability [--start --end]`.
  - `teams` `--chats` (`$expand=lastMessagePreview`), `--messages CHAT_ID [--max N]`, `--send MSG --chat-id ID`, `--lookup-user EMAIL`, `--dm EMAIL --send MSG` (finds existing oneOnOne in first 50 chats only), `--teams-list` (`/me/joinedTeams`, 403 → `/me/memberOf` filtered).
  - `channels --team-id` `--list` | `--members` | `--channel-id … --messages [--expand-replies]` | `--replies MSG_ID` | `--send MSG [--subject S] [--mentions-json J]`.
  - `people [--contacts] [--search] [--limit=20]` · `org [--manager] [--reports]` (no `--json` honoured).
  - `transcripts [--start --end --subject] [--meeting ID [--transcript ID [--vtt] [--output]]] [--insights]` (Copilot aiInsights v1.0 → beta fallback on 404, :1283).
- Output: human tables by default; `--json` prints **raw Graph objects** (`JSON.stringify(x, null, 2)`) for almost every list. No field selection flag. Dates printed as `(UTC)` labels / local offset labels (`fmtDt` :429, `fmtLocal` :468) — five integration tests pin these.
- Transport: `httpsRequest` (:71) idle timeout 60 s, `MSGRAPH_REQUEST_TIMEOUT_MS` env override (:97); `withRetry` (:106) retries **429 only**, 3 attempts, Retry-After ≤60 s; `graphGetAll` (:140) follows `@odata.nextLink` with `max`, `filter`, loop/foreign-host guard. Downloads follow 301/302 without auth header (:196). Errors mapped in `main` (:2102): 401/403/404/other → stderr, exit 1.
- Consumers: SKILL.md (every example is `node "${CLAUDE_PLUGIN_ROOT}/skills/msgraph/scripts/msgraph.js" …`), README.md, 6 integration tests + runner, `sync-plugin.ts` test fixture (see Consumers section).

**Purpose B — Microsoft sign-in and token reuse.**
- msgraph.js auth (:233-421): **Authorization Code + PKCE in the system browser, not device code.** `CLIENT_ID = 3d7688c6-f449-4d04-8b0d-57d94818e922`, `TENANT = common` (:35-36), 24 delegated scopes incl. `offline_access`, `Mail.ReadWrite`, `Sites.ReadWrite.All`, `Tasks.ReadWrite`, `Group.Read.All` (:39-49). Loopback `http://localhost:<random port>` with **no path** (:274, :348), 5-min timeout, `prompt=select_account` (`login` on `--force`). Every data command calls `getValidToken` → silent refresh, else **opens the browser login automatically** (:394-408) — no headless refusal.
- Cache: `~/.ms_graph_token_cache.json` (`os.homedir()`, :50), shape `{access_token, refresh_token, expires_at (unix s), username}`; no `client_id` field. Written `writeFileSync(..., {mode:0o600})` (:240) — not atomic, and mode applies only on create. Refresh when <60 s left. SKILL.md:59 states the cache is shared with other skills ("such as a notify skill").
- TS-side reusable pieces (distance: general OAuth plumbing, not Graph): `startCallbackServer` (`src/mcp/auth/callback-server.ts:69`) — loopback server, but only answers path `/callback` (:100), sanitised error page, CSP headers; `openBrowser` (`src/mcp/auth/mcp-oauth-provider.ts:348`); `openUrlInBrowser` (`src/utils/browser.ts:8`, `open` package); `writePrivateJson/Text` (`src/cli/commands/analytics/sync/private-file.ts:23`) — atomic temp+chmod+rename 0600; MCP token store encrypts at rest (`src/mcp/auth/token-store.ts:186`).

**Purpose C — headless / no-prompt detection.** `canPromptUser()` (`src/utils/interactive.ts:33`): false when stdin not a TTY, `CODEMIE_NO_PROMPTS=1`, or `CODEMIE_AGENT` set (set by `BaseAgentAdapter.ts:736` for every launched agent). Used by `getSdkClient` (`sdk/utils/cli-utils.ts:26`). msgraph.js has no equivalent.

**Purpose D — CLI command families with JSON output.** `codemie sdk` (see Patterns). None found for Microsoft Graph in TS (`grep graph.microsoft.com` hits only msgraph.js, its docs and tests).

**Other touched code**: `src/cli/program.ts` (registration), `src/cli/related-commands.ts`, `src/cli/commands/completion.ts`, `src/utils/invocation-context.ts`.

### Decisions Already in the Code
- Browser PKCE chosen over device code for Conditional Access device claims (msgraph.js header :5-19; Echo ref §2.1 same reason). README.md:57 still says "device code flow" and shows a devicelogin banner — stale.
- Plain token file over keychain/encryption (msgraph.js :239; Echo ref §2.4 reason: keychain re-prompts). Contrast: MCP tokens are encrypted (`token-store.ts:186`).
- Writes execute immediately; only `emails --draft` is non-sending by design (:703 comment).
- `--json` = raw Graph payloads (convention across commands); `me --json` is the one curated subset.
- Skill script is zero-dependency CommonJS so it runs outside the ESM repo (runner comment `tests/helpers/msgraph-runner.ts:5-6`).
- SDK commands authenticate to **CodeMie** (`getAuthenticatedClient` via `ConfigLoader`), not to Microsoft; their `--json` error contract is one `{status:"error", error}` doc on stdout then exit 1 (`cli-utils.ts:172`).
- Spinners go to stderr when `--json` (`sdk/hosted/write-commands.ts:31`).
- `--yes` convention exists for confirmations (`log/index.ts:145`, `profile/index.ts:415`, `proxy/index.ts:242`, `skills/add.ts:46`); `--dry-run` exists only on `sdk hosted-apps deploy` (`sdk/hosted/deploy.ts:583`).

### Task Statements Checked Against the Code
- "auth flow (device code?)" — contradicted: PKCE system browser (msgraph.js:344); device code only in stale README.md:57.
- "client id" — holds: `3d7688c6-…e922`, tenant `common`; Echo ref §2.2 lists the same id as CodeMie's public client.
- "token cache path" — `~/.ms_graph_token_cache.json`, 0600-on-create, no client_id.
- "like `codemie sdk ...`" — holds for structure (commander subcommand factories, `--json`, `outputJson`, `printTable`); `sdk` auth (CodeMie SSO) does not apply to Graph.
- "retry on 429/503" — partly exists: 429 only (msgraph.js:111); 503 not retried; downloads/upload PUT of `graphUpload` not retried.
- "paging caps" — exists in `graphGetAll` `max` and per-command caps (500 conversation, 200/folder, `--max`).
- "dry-run-by-default writes with --yes" / "headless refusal" — keeps in place nothing; contradicts current immediate-write behaviour of `emails --send`, `teams --send/--dm`, `channels --send`, `calendar --create`, `onedrive --upload`, `onenote --create`, `planner --create/--complete`, `todo --create/--complete`.
- "local fake Graph switch for tests" — none in code; tests stub `https.request` via `node -r stub.cjs` preload (`msgraph-runner.ts:48-69`).
- "how the msgraph skill is synced from codemie-public-skills" — manual copy: last commit `9510b61d` "sync msgraph with codemie-public-skills 0.2.0, Claude plugin 1.0.35"; SKILL.md `metadata.version: "0.2.0"`; earlier task doc notes the mirror was byte-identical (`docs/superpowers/tasks/2026-06-18-msgraph-skill-sync…/technical-analysis.md:10`). No sync script in repo. Runtime distribution is separate (see Integration Points).
- Echo statements (token file atomic rename, client_id check, 120 s refresh, curl-on-stdin) — unverified for this repo; they describe Echo, not msgraph.js.

### Consumers of Changed Contracts
Searched: `msgraph`, `msgraph.js`, `ms_graph_token_cache`, `graph.microsoft.com`, `createSdkCommand`, `program.addCommand`.
- SKILL.md / README.md — every command example uses `node …/msgraph.js`.
- `tests/helpers/msgraph-runner.ts:20` — hard-codes the script path, copies it outside the repo, writes fake cache at `$HOME/.ms_graph_token_cache.json` (:85), stubs `https.request`. `MSGRAPH_SCRIPT_UNDER_TEST` overrides path.
- `tests/integration/msgraph-existing-invocations.test.ts` (backward-compat of flag forms: `--conversation`, `--drive --recursive`, `--replies --limit`, `emails --json` keeps `bodyPreview`, `--draft --to ""`), `msgraph-calendar-timezone`, `msgraph-meeting-start-timezone`, `msgraph-utc-labels`, `msgraph-teams-list`, `msgraph-email-read` (last two ship their own stubs).
- `src/cli/commands/skills/setup/__tests__/sync-plugin.test.ts:48-60` — fixture asserts `${CLAUDE_PLUGIN_ROOT}/skills/msgraph/scripts/msgraph.js status` is rewritten to the real path.
- `src/cli/program.ts:92-122` — top-level registry; `applyRelatedHelp` (`related-commands.ts:134`) and `completion` (`completion.ts:30`) walk the live tree, so a new top-level command is picked up by both automatically.
- Analytics: skill invocations counted by name `codemie:msgraph` (`claude-named-invocations.ts:9`, tests in claude-code-otlp) — keyed on skill name, not script path.
- Other skills sharing the token cache (SKILL.md:59 "notify skill") — outside this repo, unverified.

### Architecture and Layers Affected
- CLI layer: `src/cli/program.ts`, new command family beside `src/cli/commands/sdk/`.
- Utils: `interactive.ts`, `browser.ts`, private-file writer, `logger`/`sanitizeLogArgs`.
- Agent plugin content: `src/agents/plugins/claude/plugin/skills/msgraph/` (SKILL.md, README.md, scripts/), plugin manifest version `1.0.35`.
- Tests: `tests/integration` (vitest project `cli`, `vitest.config.ts:66`).

### Integration Points
- Microsoft identity platform (`login.microsoftonline.com/common/oauth2/v2.0/{authorize,token}`) and Graph v1.0 + beta.
- Plugin distribution: `scripts/copy-plugins.js:19` copies `src/agents/plugins/claude/plugin` → `dist/…`; `ClaudePluginInstaller` installs it to `~/.codemie/claude-plugin` (`claude.plugin-installer.ts:57`); `syncPluginSkills` copies each SKILL.md to `~/.claude/skills/<name>/` replacing `${CLAUDE_PLUGIN_ROOT}` (`sync-plugin.ts:53`); called from proxy connect flows.

### Patterns and Conventions
- `sdk/index.ts:12`: `new Command('sdk')` + `addCommand(createXSubcommand())`; each subcommand file builds its own `Command`, `.option('--json')`, `ora` spinner, `outputJson`, `printTable/printDetail/printEmpty` (`sdk/utils/render.ts`, cli-table3), `handleSdkError(error, op, {json})`.
- Program uses `enablePositionalOptions()` (`program.ts:53`) — nested options are not consumed by root.
- Coding rules (AGENTS.md): ESM, `.js` import suffix, `@/` alias, typed errors, `logger.debug`, `sanitizeLogArgs`, `getCodemiePath()` for `~/.codemie` paths.

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/architecture/architecture.md` — `cli/commands/` holds Commander handlers; CLI → Registry → Plugin.
- `.ai-run/guides/security/security-practices.md`, `testing/testing-patterns.md`, `integration/exposed-api.md` — relevant by category; none mention msgraph.

### Architectural Decisions
- msgraph.js header comment (:1-22) is the only recorded auth decision. Echo reference doc (external) records the design rationale.

### Derived Conventions
- Skill scripts are self-contained; native CLI commands are TS under `src/cli/commands/<name>/` with services + utils split (sdk).

---

## 4. Testing Landscape

### Existing Coverage
- 6 `tests/integration/msgraph-*.test.ts` run the JS file as a child process with `TZ` set; cover email list/read/conversation, calendar tz/all-day labels, meeting listing, UTC labels, planner due, channel replies, teams-list fallback/paging, draft validation.
- `sync-plugin.test.ts` covers SKILL.md path rewrite.
- `sdk/**/__tests__` cover cli-utils, hosted commands (pattern for commander command tests).

### Testing Framework and Patterns
- Vitest ^4.1.5; projects `unit` (`src/**`), `cli` (`tests/integration/**`), `agent`. Graph faked by `https.request` preload, not by an HTTP server; fake token in temp HOME.

### Coverage Gaps
- No tests for login/refresh/PKCE, onedrive, onenote, todo writes, sharepoint downloads, transcripts content, 429 retry, error mapping.

---

## 5. Configuration and Environment

### Environment Variables
- `MSGRAPH_REQUEST_TIMEOUT_MS` (msgraph.js:97); `MSGRAPH_SCRIPT_UNDER_TEST` (runner); `CODEMIE_AGENT`, `CODEMIE_NO_PROMPTS` (`interactive.ts`); `CLAUDE_PLUGIN_ROOT` (skill template var). No client-id/tenant override exists.

### Configuration Files
- `~/.ms_graph_token_cache.json`; `src/agents/plugins/claude/plugin/.claude-plugin/plugin.json` (version 1.0.35).

### Feature Flags and Deployment Concerns
- None for msgraph. Skill ships inside the npm package via `copy-plugins.js`.

---

## 6. Risk Indicators

- Behaviour change for existing writes: every write except `--draft` is immediate today; a dry-run default changes what the skill's examples do (see Task Statements).
- Token cache compatibility: shared `~/.ms_graph_token_cache.json` with no `client_id` field and other skills reading it (SKILL.md:59, unverified); changing path/shape/scopes forces re-login for all.
- Redirect URI: Entra registration is `http://localhost` (no path); `startCallbackServer` only accepts `/callback` (`callback-server.ts:100`) — reuse would change the redirect URI.
- `--json` today is raw Graph objects; `msgraph-existing-invocations.test.ts` pins `bodyPreview` presence and flag forms.
- Skill uses `node …/msgraph.js` from inside an agent; with `CODEMIE_AGENT` set `canPromptUser()` is false — interplay with browser login from an agent run.
- Test harness stubs `https.request` in a CommonJS copy; a TS command in the ESM CLI cannot be driven by that preload.
- Speculative: keeping msgraph.js alongside new commands means two implementations and a public-skills mirror (codemie-public-skills, last synced 0.2.0) diverging.
- README.md stale (device code flow, partial scope table).
- Large surface: 17 commands, ~80 flags, 2128-line source.

---

## 7. Summary for Complexity Assessment

Layers touched: CLI (new top-level command family registered in `src/cli/program.ts`, structured like `src/cli/commands/sdk/` with subcommand factories, `--json`, `outputJson`/`printTable`), shared utils (browser open, private 0600 file writer, `canPromptUser`), Claude plugin content (msgraph SKILL.md/README.md, plugin.json version), and `tests/integration`. The existing source of truth is a 2128-line zero-dependency CommonJS script with 17 commands and ~80 flags covering mail, calendar, SharePoint, Teams chats/channels, OneDrive, OneNote, Planner, To Do, transcripts/AI insights, people, org and token claims.

Novelty: no Microsoft Graph code exists in TypeScript; auth is browser PKCE (client `3d7688c6-…e922`, tenant `common`, loopback `http://localhost:<port>` with no path, cache `~/.ms_graph_token_cache.json` 0600 `{access_token, refresh_token, expires_at, username}`), with general OAuth plumbing available in `src/mcp/auth/` at some distance (path `/callback`). Requested capabilities absent today: dry-run/`--yes` writes, headless refusal, AI disclosure, curated output shapes/field selection, `graph get`, `/search/query`, 503 retry, fake-Graph switch.

Tests: six integration tests drive the JS file via an `https.request` preload and pin output formats and legacy flag forms; login/refresh, many commands, and retry are untested. Key risks: write-behaviour change, shared token cache compatibility, redirect-URI path, and the skill/public-skills mirror relationship.

---

## 8. External References

- `/Users/Vadym_Vlasenko/AI/projects/other/echo/docs/proposals/msgraph-cli-reference.md` — **resolved** (Echo 0.10.15). Facts a spec needs:
  - Auth: PKCE S256, 48-byte verifier, 16-byte state, bind `127.0.0.1:0` (+`[::1]` same port), redirect `http://localhost:<port>`, `response_mode=query`, `prompt=select_account`, 5-min wait, only right-`state` requests count; identity `GET /me?$select=userPrincipalName,mail,displayName`, username = mail else UPN.
  - Client id `3d7688c6-f449-4d04-8b0d-57d94818e922`, tenant `common`, both overridable (`graph_client_id`, `graph_tenant`). Token carries all tenant-consented scopes; suggests checking `scp` per command group.
  - Token file `<config>/graph.json`, 0600 from creation, tmp+rename, `{access_token, refresh_token, expires_at, username, client_id}`; mismatched client_id = absent; refresh at <120 s; sign-out = delete.
  - Headers: `Prefer: outlook.timezone="UTC"`, `Prefer: outlook.body-content-type="text"` for mail bodies, `ConsistencyLevel: eventual` with `$search`/`$count`.
  - Errors: `Graph: <code> <message>`; non-JSON body → `{"raw": first 300 chars}`; 204 → `{}`.
  - Paging caps: calendar 500, chat msgs `$orderby=createdDateTime desc` max 400, chats `$top=50`, drive one page `$top=200`.
  - Commands (§5.2): `search <q> [--in mail,chats,files] [--limit 10] [--from] [--days]` → `{query, results, errors}`; `mail read <id> [--thread]`, `mail send|reply|draft --file body.md [--ai M] [--yes]`; `teams chats|read|send|list|channel|post`; `people <q> [--limit 8]` (≤25); `drive list|download|upload [--yes]`; `get <path>`.
  - Output shapes (§5.3): mail `{id, internet_id, conversation, subject, from{name,email}, to[], at, text (new part only), invite, auth, url}`; chat `{id, kind, topic, members[], url, last{at,from,text≤200}}`; chat message `{id, at, from, text, files[]}`; channel post `{id, at, from, subject, text, replies[]}`; person `{name, emails[], title, department, company, office}`; drive item `{id, name, folder, size, at, url, ref:"drives/<d>/items/<i>"}`; dry run `{sent:false, would:{…}, next:"Nothing was sent. Show the user exactly this; run the same command with --yes only after they agree."}`.
  - Safety (§6): dry-run default; `ECHOCTL_HEADLESS` refuses sends (drafts allowed); `--ai <model>` appends italic disclosure; body from Markdown `--file` → HTML, empty refused; recipients validated; failed draft-send deletes draft; `get` only `/`-prefixed, no `..`, GET only; every path segment percent-encoded incl. dot-only segments.
  - Tests: `ECHOCTL_TEST_GRAPH=http://127.0.0.1:<port>` loopback-only, refuses real sign-in and non-Graph hosts.
  - Search lessons: `/search/query` one entity type per request, merge, per-kind `errors`; `--from`/`--days` into KQL; strip `<c0>`/`<ddd/>`; mail hit id = `hitId`.
  - Suggested groups (§8): `auth`, `search`, `mail`, `calendar` (incl. `respond accept|tentative|decline`), `teams`, `meetings transcript`, `people find|photo`, `drive`, `graph get`; add 429/503 retry, upload sessions, `scp` checks, `$batch`, `--json` vs human.

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- `src/agents/core/AgentCLI.ts:47` class `AgentCLI` (commander program per agent; `handleRun` at :210 is the launch path). Four separate "cannot ask" rules live in it today, none of which is exported as one value:
- Silent rule, `AgentCLI.ts:250-252`: `isNonInteractiveMode = !!options.task || isNonInteractiveEnvironment() || !process.stdout.isTTY`; `shouldBeSilent = Boolean(options.silent) || isNonInteractiveMode || !!options.printConfig`. Effect is only `adapter.setSilentMode(true)` (:255-259). `CODEMIE_NO_PROMPTS` is not read here.
- Prompt rule, `src/utils/interactive.ts:23` `canPromptForProject({task})`: false when `--task`, or `CODEMIE_NO_PROMPTS==='1'`, or stdin or stdout is not a TTY. Called at `AgentCLI.ts:368` (as `canPromptForProject({task}) && !options.silent`, for the provider-settings check) and `AgentCLI.ts:403` (launch identity, without the `--silent` term). Its doc comment says "silent mode ... keep their own rules".
- Resume rule, `AgentCLI.ts:990` `shouldBlockNonInteractiveResume()`: `!stdin.isTTY || CODEMIE_NO_PROMPTS==='1'` (exported; used at :844 and by `AgentCLI-resume.test.ts:99`).
- Env-only rule, `src/utils/interactive.ts:33` `canPromptUser()`: false when stdin not TTY, `CODEMIE_NO_PROMPTS=1`, or `CODEMIE_AGENT` is set. Only consumer: `src/cli/commands/sdk/utils/cli-utils.ts:26`.
- `src/utils/interactive.ts:14` `isNonInteractiveEnvironment()` = `!process.stdin.isTTY`. Consumers: `AgentCLI.ts:251`, `BaseAgentAdapter.ts:604`, `src/providers/core/auth-validation.ts:34`, `src/cli/commands/claude-models.ts:114`, and `src/cli/commands/proxy/` (`confirm-action.ts:27`, `connect-destination.ts:201,235,440`, `connect-orchestrator.ts:1256`, `connect-scope-preflight.ts:104`, `local-replacement.ts:42`).
- `--task` and `--silent` are commander options declared at `AgentCLI.ts:105,114`. `--silent` short form `-s` is dropped for `codex`, `gemini`, `opencode` launched names (`getSilentFlags`, :88-91). `options.silent` is true only when the flag was typed; ACP launchers (`claude-acp`, `codex-acp`, `agy-acp`, `gemini-acp`, `kimi-acp`, `opencode-acp`) get `metadata.silentMode: true` from their plugin metadata (e.g. `claude/claude-acp.plugin.ts:45`) without the flag.
- ACP IDE sessions: stdin is a pipe, so `isNonInteractiveEnvironment()` and `canPromptForProject()` are already false for them (they are in the "cannot ask" set of the silent and prompt rules); the `--task` / `--silent` / `CODEMIE_NO_PROMPTS` triple does not include them. Doc comments at `agents/core/types.ts:870`, `claude/cloud-provider-conflict/gate.ts:46`, `prompt.ts:209` list "ACP, --task, no TTY, CODEMIE_NO_PROMPTS, --silent" as one non-interactive set.
- `AgentCLI.ts:450` `providerEnv = ConfigLoader.exportProviderEnvVars(config)`, then `AgentCLI.handleRun` adds keys by assignment: `CODEMIE_MODEL_SOURCE` (:456, :479), `CODEMIE_AUTH_METHOD`/`CODEMIE_JWT_TOKEN` (:464-465), `CODEMIE_PROFILE_NAME` (:469), launch-identity keys via `finalizeLaunchIdentity` (:472), `CODEMIE_CLI_VERSION` (:473), model-origin keys (:486-487), `CODEMIE_STATUS='1'` only with `--status` (:490-492), `CODEMIE_SESSION_ANALYTICS_REPORT='0'` only with `--no-analytics-report` (:496-498), `CODEMIE_PROFILE_CONFIG` (:501), resume keys (:526-527, :573, :585). It then calls `this.adapter.run(agentArgs, providerEnv, dryRun?)` at :600. No key is derived from `--task`, `--silent` or `CODEMIE_NO_PROMPTS`. Convention present at :484, :486, :527: keys that must not leak from a parent launch are always assigned (empty string when off).
- `src/agents/core/BaseAgentAdapter.ts:699` `runSession` builds the child env at :732-743: `{...process.env, ...envOverrides(providerEnv), CODEMIE_SESSION_ID, CODEMIE_AGENT: metadata.name, CODEMIE_CLIENT_TYPE, CODEMIE_REPOSITORY, CODEMIE_GIT_BRANCH?, WRAPPER_PID_ENV, WRAPPER_STARTED_AT_ENV}`. Then `primeSystemProxyEnv`, `setupProxy`, `executeOnSessionStart`, `transformEnvVars` (:813, :1452; deletes and rewrites only the adapter's `envMapping` agent-specific vars), `executeBeforeRun` (can rewrite env). `Object.assign(process.env, env)` at :837 (after dry-run return at :819-833). The child is `spawn(finalCommand, finalArgs, {stdio:'inherit', env, ...})` at :1075. Built-in agent (`codemie-code`, `isBuiltIn` + `customRunHandler`, no `cliCommand`) runs in-process at :967-976 and reads the merged `process.env`.
- `CODEMIE_AGENT` is set for every launch, interactive included (`BaseAgentAdapter.ts:736`); consumers: `session/ensure-session.ts:28`, `codemie-code.plugin.ts:62`, `codex.plugin.ts:102`, `copilot-cli.plugin.ts:183`, `opencode.plugin.ts:156`, `pi.plugin.ts:100`, `cli/commands/assistants/chat/index.ts:103`, `cli/commands/hook.ts:202,226,514,701,935,1216,1547`, `hook/config-value.ts:14`, `hook/end-metric.ts:129`, `utils/interactive.ts:36`.
- `grep CODEMIE_MSGRAPH_HEADLESS|MSGRAPH_HEADLESS` over `src/` and `bin/`: no match. Only stories/arch-review docs mention it (`docs/stories/2026-12-14-msgraph-native-cli-commands/story.md:68,159,200`; `.../children/core-and-communication/story.md:44`).
- `bin/` entry points, each `new AgentCLI(agent); await cli.run(process.argv)`: `agent-executor.js:23`, `codemie-agy(.js:17, -acp:20)`, `codemie-claude(.js:17, -acp:20)`, `codemie-codex(.js:17, -acp:20)`, `codemie-gemini(.js:17, -acp:20)`, `codemie-kimi(.js:17, -acp:17)`, `codemie-opencode(.js:17, -acp:20)`, `codemie-openwiki.js:17`, `codemie-pi.js:17`, `codemie-copilot.js:209` (sets its own launcher env before, per comment at `AgentCLI.ts:475-478`).
- `src/cli/index.ts:26`: `codemie --task <prompt>` builds `AgentCLI` for `codemie-code` (the only non-bin, non-test construction).
- Other readers of keys `AgentCLI` writes: `statusline.ts:503` (`CODEMIE_PROFILE_NAME`), `claude.models.ts:438` and `codex-models.ts:95` (`CODEMIE_MODEL_SOURCE`), `session/types.ts:43-59` (resume/session env keys), `session-origin-audit.ts:16`.
- Four independent "cannot ask" predicates (above) rather than one shared value; each caller picks its own mix of TTY, `--task`, `--silent`, `CODEMIE_NO_PROMPTS`. Reason: only the `interactive.ts:19-22` comment ("Silent mode and the resume check keep their own rules").
- `--task` is mapped per agent by `flagMappings`/`enrichArgs` after `AgentCLI` (claude `claude.plugin.ts:275`, agy `agy.plugin.ts:174` to `-p`, codex `codex.plugin.ts:248-280` to `exec`, built-in `codemie-code.plugin.ts:213,410`); `AgentCLI` passes `--task` through `collectPassThroughArgs` (:728-754). Reason: none found.
- "The launcher must set CODEMIE_MSGRAPH_HEADLESS=1 for --task, --silent and CODEMIE_NO_PROMPTS=1 runs": holds as a gap: no launcher code sets it (`AgentCLI.ts:450-501`, `BaseAgentAdapter.ts:732-743`); no existing predicate covers exactly this triple (see Purpose A: the silent rule omits `CODEMIE_NO_PROMPTS`, the prompt rule adds no-TTY and ignores `--silent` at :403, the resume rule ignores `--task`/`--silent`).
- Existing env `CODEMIE_NO_PROMPTS=1` can be set by the user or by a parent (SDK path `cli-utils.ts:26` reads it): holds as an input to `canPromptForProject`/`canPromptUser`/`shouldBlockNonInteractiveResume`; the SDK reader also treats `CODEMIE_AGENT` presence as non-interactive.
- Child env is `process.env` plus overrides: holds (`BaseAgentAdapter.ts:733-734`); a pre-set `CODEMIE_MSGRAPH_HEADLESS` in the launcher's env is inherited and not cleared.
- Every launcher in the `bin/` list above and `src/cli/index.ts:26` go through `handleRun`; any added key reaches all agents, including ACP launchers.
- Child env also merged into the launcher's own `process.env` (`BaseAgentAdapter.ts:837`), so in-process readers (built-in `codemie-code` handler at :976, `hook.ts` run via `codemie hook`, nested `codemie` commands the agent shells out to) see the same value.
- `copilot-cli` launcher `bin/codemie-copilot.js:209` also builds env before `AgentCLI`.
- Readers of the `CODEMIE_NO_PROMPTS` name: `interactive.ts:25,35`, `AgentCLI.ts:991`, tests in `utils/__tests__/interactive.test.ts`, `AgentCLI-resume.test.ts`, `AgentCLI-bedrock-gate.test.ts:158`, `sdk/utils/__tests__/cli-utils.test.ts`.
