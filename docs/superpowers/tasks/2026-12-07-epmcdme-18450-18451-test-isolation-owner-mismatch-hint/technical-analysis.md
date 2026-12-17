# Technical Research

**Task**: proxy connect copilot-otlp hooks test-isolation analytics owner-mismatch held-sessions doctor
**Generated**: 2026-12-07
**Research path**: filesystem

---

## 1. Original Context

read these tickets and prepare PR with both fixes
Major    EPMCDME-18450    [CLI Analytics][tests] Unit test connect-orchestrator.bedrock-gate writes the developer's real ~/.copilot hooks and VS Code settings    Юнит-тест, добавленный в PR codemie-ai/codemie-code#956, при запуске на машине разработчика меняет его настоящие настройки. Он перезаписывает файл хуков Copilot CLI так, что все последующие сессии copilot запускают код из рабочей копии репозитория. Ещё он добавляет в настройки VS Code путь к несуществующей временной папке. Об этом ничего не сообщается: любой разработчик или QA, запустивший npm test локально, незаметно получает изменённую рабочую среду.
Minor    EPMCDME-18451    [CLI Analytics] Owner-mismatch hold shows different fixes in status, restart and doctor, and a fix that cannot release the old owner's sessions    Если войти в CodeMie под другим аккаунтом, CodeMie правильно откладывает фоновые сессии. Но разные команды советуют разное: status и restart предлагают proxy connect --profile, а doctor предлагает profile login. После выполнения совета отложенные сессии прежнего аккаунта всё равно показывают «run: codemie proxy connect», хотя эта команда их уже не отправит. Пользователь не понимает, чьи это данные и что делать, а через 24 часа они удаляются.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose A (18450): keep connect tests off the developer's real client configs.**
- `src/cli/commands/proxy/__tests__/connect-orchestrator.bedrock-gate.test.ts:204-224` — only isolation is `vi.stubEnv('CODEMIE_HOME', home)` (mkdtemp `bedrock-gate-home-*`). HOME/USERPROFILE/APPDATA/LOCALAPPDATA/XDG_CONFIG_HOME, `COPILOT_HOME`, `CODEX_HOME` are not stubbed.
- Same file `:237-252` — `it.each` "leaves the non-Claude target %s alone" runs `connectTargets({ targets, yes: true })` for `copilotChatOtlp`, `copilotCliOtlp`, `omp`, `vscode (BYOK)`, `codexDesktop`. Mocked in this file: `writeVsCodeLanguageModelsConfig` (`:62`), `writeOmpExtension` (`:66`), `writeVsCodeClaudeCodeConfig` (`:67`), `writeClaudeCodeOtlpConfig` (`:73`), desktop. **Not mocked**: `writeCopilotChatOtlpConfig`, `writeCopilotCliOtlpConfig`, `writeCodexDesktopConfig`.
- Real writers reached:
  - `src/cli/commands/proxy/connectors/copilot-cli-otlp.ts:39-40` `getCopilotCliHookFilePath()` = `join(getCopilotHome(), 'hooks', …)`; `getCopilotHome` (`src/agents/plugins/copilot-cli/copilot-cli.paths.ts:12`) = `COPILOT_HOME` else `resolveHomeDir('.copilot')` → `os.homedir()` (honours `HOME` on POSIX). Hook entries exec `join(getDirname(import.meta.url), '../../../../../bin/codemie.js')` (`:46,65`) — under vitest that is the working copy's `bin/codemie.js` (the "runs repo code" symptom).
  - `src/cli/commands/proxy/connectors/copilot-chat-otlp.ts:73` `getVsCodeChatSettingsPath()` → `getVsCodeProductDir(false)` (`connectors/vscode.ts:98`: darwin `homedir()/Library/Application Support/Code`; win32 `APPDATA`; linux `XDG_CONFIG_HOME`). Hook file is `getCodemiePath('hooks','copilot-chat-hooks.json')` (`:78`) — inside the temp CODEMIE_HOME, so `chat.hookFilesLocations` gets the temp path that `afterEach` deletes (the "non-existent temp folder" symptom).
  - `connect-orchestrator.ts:926-960` `runCodexDesktop` throws unless the ChatGPT app is found (`findCodexDesktopApp`); on a machine with the app installed it proceeds to `getCodexDesktopConfigPath()` (`connectors/codex-desktop.ts:47`, `CODEX_HOME` else `homedir()/.codex/config.toml`) after a model discovery against the mocked daemon URL.
- Reference pattern: `src/cli/commands/proxy/__tests__/connect-orchestrator.test.ts:237-253` stubs `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `XDG_CONFIG_HOME` to a mkdtemp `clientHome`, plus `CODEMIE_HOME`, `CODEX_HOME`, `PI_CODING_AGENT_DIR`; and mocks `writeCopilotChatOtlpConfig`/`writeCopilotCliOtlpConfig` with fixed results (`:124-133`). `disconnect-orchestrator.test.ts:322-323` uses the same HOME-family stub.
- `tests/setup/clean-env.ts` removes only `CODEMIE_`, `ANTHROPIC_`, `CLAUDE_CODE_`, `OPENAI_`, `AWS_` prefixes and proxy vars; `vitest.config.ts` sets a shared `CODEMIE_HOME`. Nothing global isolates HOME or `COPILOT_HOME`.

**Purpose B (18451): one, working remediation for sessions held because no login matches the stored destination's owner.**
- `src/cli/commands/proxy/analytics-project-report.ts:127-139` `storedFindings`: when `resolveHookCredentials()` is null → warn "Background sessions are held (N session(s) held): no login for environment X is signed in as the destination's owner", fix `codemie proxy connect --profile <connectableProfile(record.profile)>` (`:155-164`: recorded SSO profile, else sole SSO profile, else `<profile>`). Count = `waiting_login` lines. Owner email is not named.
  - Consumers: `printAnalyticsProject` → `proxy start` (`start.ts:85,121`), `proxy restart` (`restart.ts:195`), `proxy connect` (`connect-orchestrator.ts:1451`); `analyticsProjectSections` → `proxy status` (`index.ts:298,342`), `proxy doctor` (`doctor/compose.ts:461,481`) → `codemie doctor` (`doctor/checks/ProxyCheck.ts:20` via `composeProxyDoctor`); `analyticsProjectFindings` → `proxy analytics status` rows (`analytics-status.ts:200`).
- `src/cli/commands/proxy/session-state.ts:121-127` `sessionState`: owner-pending entry with binding `stored_segment` and `storedLoginUrl` → `waiting_login`, command `codemie profile login --url <stored.loginUrl>`; binding `no_destination` or `other` → `codemie proxy connect` (`CONNECT_COMMAND`, `:54`).
  - `bindingOf` (`session-lines.ts:76-80`): `fpDirName(NO_DESTINATION_HOLD)` → `no_destination`; `fpDirName(spoolSegment(stored))` → `stored_segment`; anything else → `other`. `other` therefore covers both (a) entries bound to a login fingerprint (`stamp.ts:105`, owner unresolved / `holdUndelivered`) and (b) entries bound to a previous destination's segment (`stamp.ts:141-142`, `spoolSegment({environmentUrl, owner})`, `destination.ts:129`).
  - Rendered by `renderSessionLines` (`session-lines.ts:243`) in `proxy analytics status` (`analytics-command.ts:270,289`, doctor:false) and `proxy doctor` (`doctor/compose.ts:55-56`, doctor:true). `--json` `sessions[].command` carries the same string.
- Doctor login hint `LOGIN_COMMAND = 'codemie profile login'` (`doctor/sections.ts:21`) used by `authSections` (`doctor/compose.ts:214`) for stale/unauthorized daemon credentials — a different condition, but also printed by doctor.
- Release mechanics (daemon): `otlp.plugin.ts:278-326` tick → `forwardingLogin` (`otlp-spool/spool-walk.ts:40-53`: with a stored destination only a login `usableLoginFor` it); `processPendingOwner` (`owner-pending-replay.ts:221`) replays (1) `credentialFingerprint(auth)` dir, (2) `replaySegment` = own segment only when the daemon's login owner equals the destination owner (`otlp.plugin.ts:158-163`), (3) `NO_DESTINATION_HOLD` into the stored destination. Entries bound to any other segment are "untouched" (`owner-pending-replay.ts:79`) and only expire: `sweepPending` drops them after `heldRetentionMs()` = `OTLP_HELD_RETENTION_MINUTES` default 24h (`spool-config.ts:48-49`), reason `owner_unresolved_expired`.
- So an entry held under owner A's segment is released only while the stored destination is A's (same environment+owner) and a login usable for it (signed in as A at `stored.loginUrl`) exists; `codemie proxy connect` (no `--profile`) keeps the stored destination (`connect-destination.ts:394-396`) and does not re-bind it.
- `proxy connect --profile X` where X's login is owner B: `confirmConnectDestination` (`connect-destination.ts:389-425`) replaces the destination (prints "Background destination replaced: … (A) → … (B). Open sessions' queued data is held up to 24 hours, then dropped." `HELD_SENTENCE` `:355`). After that A's entries become binding `other` → "run: codemie proxy connect".

**Other touched code:** `docs/COMMANDS.md:316-317` documents the two `Waiting for login` rows (`profile login --url <its login address>` / `proxy connect` for "no destination saved, or for another destination").

### Decisions Already in the Code
- Held-session counts in findings are counts of session lines by state (`analytics-project-report.ts:5-7,49-71`); any re-labelling of states changes those counts.
- `HOLD_ROWS` is a `Record<HoldReason,…>` (compile-time completeness); `sessionState` is pure and table-driven, "first matching row wins, in the order of the spec's table" (`session-state.ts:116-121`).
- Owner email is a stored destination field (`StoredDestination.owner`), displayed already by `describeDestination` (`connect-destination.ts:352`) via `sanitizeDisplayText`. Pending entries carry only `fp` (folder name = first 32 chars), not the owner email; the old owner of an `other` segment cannot be recovered from the entry (segment is a sha256 of env+owner).
- Doctor hold-reason remedies table `HOLD_REASONS` (`doctor/delivery-sections.ts:46-52`) has only `work_consent_required`.
- Test isolation convention: stub the HOME family to a mkdtemp dir and mock client writers (connect-orchestrator.test.ts).

### Task Statements Checked Against the Code
- "test … writes the developer's real ~/.copilot hooks and VS Code settings" — holds (unmocked `writeCopilotCliOtlpConfig`/`writeCopilotChatOtlpConfig`, no HOME stub). Codex Desktop target in the same `it.each` is also unisolated (conditional on the app being installed) — not named by the ticket.
- "status and restart suggest proxy connect --profile, doctor suggests profile login" — holds partly: status/restart/start/connect and doctor all print the same finding (`proxy connect --profile`); doctor and `proxy analytics status` additionally print per-session lines with `codemie profile login --url …` (stored_segment). `proxy status` prints no session lines (COMMANDS.md:323).
- "after following the advice old-owner sessions show run: codemie proxy connect, which won't send them" — holds: binding `other` → `CONNECT_COMMAND`; replay never touches foreign segments.
- "deleted after 24 hours" — holds (`heldRetentionMs` default 24h).

### Consumers of Changed Contracts
- `sessionState` / `SessionLine.command`: `session-lines.ts` (`lineOf`), `--json` output of `proxy analytics status`, tests `session-state.test.ts:14-34`, `session-lines.test.ts`, docs `COMMANDS.md:316-317`.
- `analyticsProjectFindings` fix text: start/restart/connect/status/doctor/analytics status (listed above); tests `analytics-project-report.test.ts` (6 hits), `index.test.ts` (4), `connect-orchestrator.test.ts` (3), `doctor-compose.test.ts` (1).
- `SessionFacts.pending.binding` union `'no_destination'|'stored_segment'|'other'` (`session-state.ts:13`): produced only by `bindingOf`.

### Architecture and Layers Affected
- Tests: `src/cli/commands/proxy/__tests__/connect-orchestrator.bedrock-gate.test.ts`.
- CLI reporting layer: `session-state.ts`, `session-lines.ts`, `analytics-project-report.ts`, possibly `doctor/compose.ts`/`doctor/sections.ts`. Daemon replay (`otlp-spool/owner-pending-replay.ts`, `otlp.plugin.ts`) is read-only context.

### Integration Points
- Stored destination (`shared/analytics-collection/stored-destination.ts`), owner-pending queue (`agents/core/evidence/owner-pending.ts`), `resolveHookCredentials` (`agents/core/hook-credentials.ts`), `listSsoProfileNames` (`connect-destination.ts`).

### Patterns and Conventions
- `renderHint({ reason, command|action })` (`@/utils/hint.js`) for every remedy; `sanitizeDisplayText` for any file-derived text.
- Tests: `vi.resetModules()` + dynamic import after mocks; `vi.stubEnv` + `vi.unstubAllEnvs()`; close logger before `rm` of temp home (Windows).

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/testing/testing-patterns.md` (Vitest, dynamic-import mocking); no explicit HOME-isolation rule found.
- `docs/COMMANDS.md:310-323` — session line states and commands table.
- `docs/ARCHITECTURE-PROXY.md` §6.15 — background destination / held batches.

### Architectural Decisions
- `destination.ts:134-141`: no-destination holds go to the stored destination once saved; expire with 24h owner-pending retention.
- `owner-pending-replay.ts:73-81`: entries of any other login, environment or segment are untouched.

### Derived Conventions
- Remedy strings live as module constants (`CONNECT_COMMAND` duplicated in `session-state.ts:54` and `analytics-project-report.ts:37`).

---

## 4. Testing Landscape

### Existing Coverage
- `session-state.test.ts` (bindings → commands), `session-lines.test.ts`, `analytics-project-report.test.ts` (held finding + `connectableProfile`), `doctor-compose.test.ts`, `index.test.ts`.

### Testing Framework and Patterns
- Vitest; unit project setup `tests/setup/clean-env.ts`; mkdtemp homes; `vi.mock(..., importOriginal)` partial mocks.

### Coverage Gaps
- No test asserts that bedrock-gate (or any connect test) never touches the real HOME/`~/.copilot`/VS Code settings.
- No test covers the owner-change scenario (stored destination A → B, A's segment entries) for session lines.

---

## 5. Configuration and Environment

### Environment Variables
- `HOME`/`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`/`XDG_CONFIG_HOME` (VS Code dir, `os.homedir()`), `COPILOT_HOME`, `CODEX_HOME`, `CODEMIE_HOME`, `PI_CODING_AGENT_DIR`, `OTLP_HELD_RETENTION_MINUTES` (default 1440).

### Configuration Files
- `~/.copilot/hooks/<CLI_HOOK_FILE_NAME>`, VS Code `User/settings.json` (`chat.hookFilesLocations`), `~/.codemie/background-destination.json`, `~/.codemie/.../owner-pending/<fp32>/`.

### Feature Flags and Deployment Concerns
- None.

---

## 6. Risk Indicators

- bedrock-gate `codexDesktop` case can write the real `~/.codex/config.toml` on a machine with the ChatGPT app installed — same root cause, not named by 18450.
- Developers who already ran the test have a modified `~/.copilot/hooks/*` and a stale `chat.hookFilesLocations` entry; fixing the test does not clean them (only `codemie proxy disconnect --copilot-otlp` would).
- Binding `other` merges login-fingerprint holds (released by the same login resolving its owner) with previous-destination segment holds (released only by restoring that destination); one command cannot fit both.
- The previous owner's email is not derivable from a pending entry (segment = hash), so naming "whose data" needs another source (e.g. destination history) or stays generic.
- Remedy strings appear in 4 test files and `docs/COMMANDS.md`; `CONNECT_COMMAND` defined in two modules.
- Speculative: the findings fix `proxy connect --profile <recorded>` replaces the destination when that profile is signed in as another account — the advice itself triggers the orphaning.

---

## 7. Summary for Complexity Assessment

18450 is a test-only change in one file: `connect-orchestrator.bedrock-gate.test.ts` lacks the HOME-family stubs and copilot writer mocks that `connect-orchestrator.test.ts:124-133,237-253` already uses. The fix has an established in-repo pattern; the only open point is the unnamed `codexDesktop` case with the same exposure.

18451 lives in the CLI reporting layer: `analytics-project-report.ts` (held finding and its `proxy connect --profile` fix, shown by start/restart/connect/status/doctor/`codemie doctor`/analytics status) and `session-state.ts` + `session-lines.ts` (per-session `waiting_login` command: `profile login --url` for the stored segment, `proxy connect` for `no_destination` and `other`). The daemon's replay rules (`owner-pending-replay.ts`, `otlp.plugin.ts:158-163`) fix what can release a hold: only a login usable for the stored destination releases its segment; entries of a previous destination's segment are never replayed and expire after 24h. No new mechanism exists for previous-owner holds; `bindingOf` cannot distinguish login-fingerprint holds from foreign-segment holds without new logic.

Tests exist for each touched function (session-state, session-lines, analytics-project-report, doctor-compose, index); remedy strings are asserted in several and documented in `docs/COMMANDS.md:316-317`. Key risks: the merged `other` binding, no recoverable old-owner identity, and doc/test string churn. Overall: small test fix plus a medium, multi-file reporting change.

---

## 8. External References

None named by the task (ticket texts are inline; PR #956 referenced only as origin — last commit on the test file is `ca24ac71`).
