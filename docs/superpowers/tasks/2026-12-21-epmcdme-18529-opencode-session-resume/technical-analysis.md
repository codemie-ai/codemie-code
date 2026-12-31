# Technical Research

**Task**: codemie-code resume, session id, opencode plugin, AgentCLI
**Generated**: 2026-12-18
**Research path**: filesystem

---

## 1. Original Context

Jira EPMCDME-18529 (bug) in repo codemie-code. Banner prints "Session | <uuid>" (CODEMIE_SESSION_ID, CodeMie analytics id). `codemie-code --resume <uuid>` does not resume; prints OpenCode "run" help. Expected: --resume accepts banner uuid AND native OpenCode ses_* id and resumes that session; unknown id gives a clear error instead of run help; unit tests cover both id forms.
Ticket claims to VERIFY (each file:line):
- src/utils/profile.ts:100-101 prints config.sessionId as "Session".
- src/agents/core/AgentCLI.ts:529-586 maps CodeMie session id to agent id only via adapter.resolveResumeOwnership (added in #809, commit 94304a92); only claude (claude.plugin.ts:813) and agy (agy.plugin.ts:258) implement it; codemie-code and opencode do not.
- CodeMieCodePluginMetadata (src/agents/plugins/codemie-code.plugin.ts:196-230) has no flagMappings for --resume; opencode plugin maps it to -s (opencode.plugin.ts:243-248).
- AgentCLI.collectPassThroughArgs (AgentCLI.ts:728-753) forwards --resume <id>; codemie-code arg transform (codemie-code.plugin.ts:406-426) produces `run --resume <id>`.
Also note: I saw extractNativeResumeId in both codemie-code.plugin.ts:546 and opencode.plugin.ts:667 whose comments say "--resume <ses_> is the wrapper's form and travels separately" - check how much of the fix may already exist on main, and how the opencode ses_* id relates to the CodeMie session id (where the mapping is stored: session files under ~/.codemie, opencode.db, opencode.run-session.ts). Check unmerged remote branches (git branch -r, only origin/main exists in this clone; say so) and `git log --grep` for resume. Identify where tests live for these paths and what a minimal fix would touch.
Rules: repo C:\Projects\CodeMie\codemie-code is READ-ONLY (Grep/Read/git log/git show only). Wiki (read-only): knowledge/architecture/cli-architecture.md, knowledge/capabilities/cli-agents-and-providers.md (BR-CLIP-18 touches -s / --session for opencode).

---

## 2. Codebase Findings

Repo state: `main` = `origin/main` at f083737 (2026-12-18). `git branch -r` shows only origin/main (+ HEAD alias); no unmerged branches visible. Clone history is only 50 commits: `git log --grep=resume` returned nothing and commit 94304a92 (#809) is "unknown revision", so the origin of resolveResumeOwnership could not be confirmed from history. Nearest: 6dc5335 (agy, #964) touches AgentCLI.ts and session-ownership.ts.

### Existing Implementations

**Purpose A: `--resume <id>` for codemie-code resumes the session, id being the banner CodeMie uuid or native ses_***
- Banner: `src/utils/profile.ts:100-101` prints `formatRow('Session', config.sessionId)` when set.
- Commander option `--resume <session-id>` declared for every agent: `AgentCLI.ts:116`; empty value rejected `AgentCLI.ts:332-336`.
- Resume block `AgentCLI.ts:516-601`: `resumeId = options.resume ?? nativeResumeId` (control chars stripped, 538); sets env `CODEMIE_RESUME_SESSION_ID` (539) and `CODEMIE_CONTINUE_SESSION` (540). If `adapter.resolveResumeOwnership` exists it runs (545-560), prompts if external (562-589), and when `options.resume` and `ownership.nativeResumeId` differ it rewrites `options.resume` to the native id (591-599). No resolver means `options.resume` is untouched.
- Pass-through: `AgentCLI.ts:741-760` `collectPassThroughArgs` pushes every non-config-only option as `--resume <id>` (config-only list at 747 does not include `resume`).
- codemie-code plugin: `codemie-code.plugin.ts:196-232` metadata has NO `flagMappings` (grep: no match in file). `enrichArgs` (396-431): returns args unchanged if args[0] is an OpenCode subcommand (`OPENCODE_SUBCOMMANDS = run, chat, config, init, help, version`, line 44); with `--task` returns `['run', ...other, task]`; any other non-empty args become `['run', ...args]` (426-428). So `--resume <uuid>` becomes `run --resume <uuid>`, a flag the OpenCode `run` command does not have (OpenCode's flag is `-s/--session`), which matches the reported help output. `--resume` with `--task` becomes `run --resume <uuid> <task>`.
- codemie-code `extractNativeResumeId` (`codemie-code.plugin.ts:546-549`) reads only `--session`; `continuesNativeSession` (552) reads `--continue`/`-c`. Comment: `-s` is wrapper `--silent`; `--resume <ses_>` "travels separately". No `resolveResumeOwnership` in this class (grep over src/agents: only claude, agy).
- opencode plugin (`opencode/opencode.plugin.ts`): `flagMappings['--resume'] = {type:'flag', target:'-s'}` at 245-250 (claim cites 243-248; shifted). `extractNativeResumeId` (667-670) reads `--session`/`-s`; `continuesNativeSession` 673. No resolver. So `codemie-opencode --resume <ses_>` works by flag mapping; a CodeMie uuid is passed to `-s` unmapped.
- Resolvers that exist: `claude.plugin.ts:842-860` (claim says 813; shifted) and `agy.plugin.ts:258-273`. Both call `session-ownership.ts` (`resolveClaudeResumeSession` 123, `resolveResumeSession(resumeId, isAgentName, dir?)` 134-171) and return `{supported, owned, nativeResumeId, fallbackResumeCommand, auditData}` (type `core/types.ts:928`; extract hook 941; continue hook 947).
- Mapping CodeMie id to native id: JSON session records in `getCodemiePath('sessions')` (`~/.codemie/sessions`), field `sessionId` (CodeMie uuid), `agentName`, `origin`, and `correlation.agentSessionId` (native id). `resolveResumeSession` matches native id first, else `record.sessionId` or displayed filename (`completed_<id>[-gen].json`); `usableNativeId` rejects missing, `'unknown'`, or id equal to `sessionId` (50-56). Filtering is by an `isAgentName` predicate (claude: `CLAUDE_AGENT_NAMES`, line 8; agy: `isAgyAgentName`). No predicate for codemie-code / opencode exists.
- Where the native ses_ id lands for OpenCode: `opencode.run-session.ts:133-134,196-197,229-239` (record `resumeSessionId` names the session, via `CODEMIE_RESUME_SESSION_ID`, read in `ensure-session.ts:54-75` and `hook.ts:1045-1075`), `opencode.incremental-sync.ts:112-115` and `opencode.session.ts:381` (iterate `located.sessionIds` as `agentSessionId`), processors write the ses_* as conversation id (`opencode.conversations-processor.ts:187`, `opencode.metrics-processor.ts:273`). Whether the session record's `correlation.agentSessionId` ends up holding a ses_* id for codemie-code runs is NOT confirmed: `ensure-session.ts:79` sets `agentSessionId: sessionId` (the CodeMie id, placeholder), `hook.ts:998,1078` set correlation, and a run may span several ses_ ids (`sessionIds[]`). Unverified; what settles it: a real `~/.codemie/sessions/*.json` of a codemie-code run, or `hook.ts:960-1010`.
- OpenCode storage: sessions in `opencode.db` (SQLite, `opencode.sqlite-reader.ts`) or v1 JSON `storage/session/<project>/ses_*.json`; codemie-code isolates it under `~/.codemie/opencode-storage` / XDG_DATA_HOME (see `opencode.locate-transcript.test.ts:77-88`). The wrapper never queries it for resume today.

**Other touched code**: none beyond the above.

### Decisions Already in the Code
- Convention: per-agent id translation through the optional `AgentAdapter.resolveResumeOwnership` hook, not in the flag mapping (`core/types.ts:928`, `AgentCLI.ts:543`); generic matcher `resolveResumeSession(..., isAgentName)` was built agent-agnostic for agy reuse (`session-ownership.ts:130-134`).
- Decision: a resolver failure/absence proceeds without validation, passing the id through (`AgentCLI.ts:554-560`); alternative is failing on unknown id. Reason: "none found" beyond the log text.
- Decision: no id format validation ("native resume commands may accept non-UUID identifiers", `AgentCLI.ts:535-537`).
- Decision: for codemie-code `-s` is `--silent`, so only `--session` is the native form (`codemie-code.plugin.ts:547`); for opencode `-s` is native (BR-CLIP-18; wiki `cli-agents-and-providers.md:132,295,337`).
- Decision: codemie-code wraps all non-subcommand args as `run ...` (`codemie-code.plugin.ts:426`), alternative none. An unknown flag therefore lands in `run` help.
- Data direction: stored map is CodeMie id to native id (`sessionId` to `correlation.agentSessionId`); the resolver also supports native to CodeMie (nativeMatches). For OpenCode the native id may be a list per run.

### Task Statements Checked Against the Code
- profile.ts:100-101 prints sessionId as "Session": holds.
- "AgentCLI.ts:529-586 maps via resolveResumeOwnership only": holds in substance; actual range 516-601 (mapping 591-599).
- "added in #809, commit 94304a92": unverified (commit not in this 50-commit clone).
- "only claude (813) and agy (258) implement it": holds; claude is at 842, agy at 258.
- "codemie-code and opencode do not": holds (grep over src/agents).
- "CodeMieCodePluginMetadata has no flagMappings": holds. "opencode maps --resume to -s (243-248)": holds, at 245-250.
- "collectPassThroughArgs forwards --resume <id>": holds (741-760; ticket range 728-753 shifted).
- "arg transform produces `run --resume <id>`": holds (`codemie-code.plugin.ts:426-428`, range 396-431 vs 406-426).
- extractNativeResumeId comments (codemie-code 546-548, opencode 667-669): hold. They state `--resume` is handled apart; no code does that for codemie-code. So none of the fix exists on main for codemie-code.
- Banner id is CODEMIE_SESSION_ID: holds as config.sessionId; origin of the value not traced here.

### Consumers of Changed Contracts
- `AgentAdapter.resolveResumeOwnership`/`extractNativeResumeId` consumers: `AgentCLI.ts:526,543` only. Implementers: claude, agy (resolver); codex 529, copilot-cli 455, agy 245, opencode 667, codemie-code 546 (extract).
- `session-ownership.ts` `resolveResumeSession`: callers claude.plugin.ts:845, agy.plugin.ts:259, `scanSessionsForClaudeId` (177). Any signature change touches those and their tests.
- `CODEMIE_RESUME_SESSION_ID`: set `AgentCLI.ts:539,598`; read `ensure-session.ts:54`, `hook.ts:1045`, `copilot-cli.plugin.ts:131`, opencode run-session via `record.resumeSessionId` (196,233). Rewriting it to a ses_ id feeds OpenCode transcript selection (`opencode.run-session.ts:233`).
- `OPENCODE_SUBCOMMANDS`/`enrichArgs` in codemie-code: also covers `opencode-acp`? Not checked; opencode.plugin.ts has its own copy (36).
- `codemie-code` `flagMappings` (absent): `transformFlags` in `core/flag-transform.ts` is consumed by every plugin; contract test `plugins/__tests__/flag-transform-contract.test.ts`.

### Architecture and Layers Affected
CLI layer (AgentCLI), agent plugin layer (codemie-code, opencode), session-record layer (`core/session/session-ownership.ts`, `~/.codemie/sessions`), OpenCode session adapter (read-only context), banner (`utils/profile.ts`).

### Integration Points
Spawned binary `@codemieai/codemie-opencode` (`codemie-code.plugin.ts:201`) with `run`/`-s`/`--session` flags; OpenCode local DB/storage for existence of ses_*; SSO analytics (session ids shown by `codemie analytics` / `log list-sessions`).

### Patterns and Conventions
Plugin metadata object + `BaseAgentAdapter` subclass; optional adapter hooks; `flagValue`/`hasFlagBeforeSeparator` helpers for arg parsing; logger mocked in tests (`vi.mock('../../../utils/logger.js')`).

---

## 3. Documentation Findings

### Guides and Architecture Docs
Wiki: `cli-agents-and-providers.md:132` (opencode row: `-s` is OpenCode's `--session`, BR-CLIP-18), `:295`, `:337` (on main after 0.17.3, `-s` reaches OpenCode). Wiki `cli-architecture.md` not read in detail (no resume match from grep). Repo `.ai-run/guides` not checked.

### Architectural Decisions
No ADR found; BR-CLIP-18 covers `-s`/`--session` only, not `--resume` id translation.

### Derived Conventions
See Section 2 Patterns.

---

## 4. Testing Landscape

### Existing Coverage
- `src/agents/core/__tests__/AgentCLI-resume.test.ts`: resolver mocks (161-290), external-resume prompt, and "handleRun hands the launch's resume id to the plugin" (378-433) using `OpenCodePlugin.prototype.extractNativeResumeId` and `CodeMieCodePlugin.prototype.extractNativeResumeId`; `continuesNativeSession` for both (466+). Has `createAdapter`, `mockHandleRunDependencies` helpers.
- `src/agents/plugins/__tests__/opencode-session-flag.test.ts`: `-s ses_x` pass-through via `enrichArgs` + `transformFlags`.
- `src/agents/plugins/__tests__/plugin-effort-resume.test.ts`: claude `--resume` to `-r`, codex resume enrichArgs (pattern to copy).
- `src/agents/plugins/__tests__/codemie-code-plugin.test.ts`: metadata, install, onSessionStart/End; `flag-transform-contract.test.ts`.
- `claude/__tests__/claude.plugin.resume-ownership.test.ts`, `agy/__tests__/agy.plugin.test.ts:478` (resolver tests with temp session dirs).
- OpenCode session selection by `resumeSessionId`: `opencode/__tests__/opencode.run-session.test.ts:142-197`, `opencode-session-record.test.ts:125`.

### Testing Framework and Patterns
Vitest, `@group unit` headers, temp dirs and fake session JSON for ownership, mocked logger/ConfigLoader/ProviderRegistry.

### Coverage Gaps
No test for codemie-code `--resume` (either id form), no resolver test for codemie-code/opencode, no test for unknown-id error path, none for `session-ownership` with OpenCode agent names.

---

## 5. Configuration and Environment

### Environment Variables
`CODEMIE_SESSION_ID` (banner/session), `CODEMIE_RESUME_SESSION_ID`, `CODEMIE_CONTINUE_SESSION` (`session/types.ts:55,62`), `CODEMIE_SESSION_ORIGIN`, `XDG_DATA_HOME` redirect for codemie-code storage, `CODEMIE_OPENCODE_BIN`.

### Configuration Files
`~/.codemie/sessions/*.json` session records; `~/.codemie/opencode-storage`.

### Feature Flags and Deployment Concerns
None found.

---

## 6. Risk Indicators

- Speculative: the CodeMie-id to ses_* mapping may not exist in session records for codemie-code runs (`ensure-session.ts:79` placeholder; multi-ses runs `sessionIds[]`); see unverified item in Section 2.
- Speculative: translating needs a resolver for codemie-code/opencode and a rule for what `--resume` becomes in `enrichArgs` (`--session`/`-s`); `opencode-acp` inherits opencode helpers.
- Unknown-id error path: today the generic hook proceeds without validation (`AgentCLI.ts:554-560`); the unknown id behaviour for claude/agy is the external-resume prompt, not an error.
- Line numbers in the ticket are shifted in four places; claim #809 not verifiable in this clone (50 commits).
- `--resume` plus `--task` and `--resume` plus an owned subcommand take different `enrichArgs` branches (396-431).
- opencode `-s` vs codemie-code `--silent` collision constrains which flag the fix may emit.

---

## 7. Summary for Complexity Assessment

Layers: AgentCLI resume block (generic, already wired), codemie-code plugin (missing flag mapping and resolver, `enrichArgs` wrapping into `run`), optionally opencode plugin and `session-ownership.ts` for the CodeMie-id to ses_ lookup. Existing hook infrastructure (`resolveResumeOwnership`, `resolveResumeSession` with agent predicate, `extractNativeResumeId`) is reusable; claude and agy are working templates. Nothing of the codemie-code fix exists on main.

Novelty is low in structure but one fact is open: whether `correlation.agentSessionId` holds a ses_ id for OpenCode-based records, which decides whether the stored mapping suffices or the OpenCode DB must be queried. Tests: good patterns and files exist (`AgentCLI-resume.test.ts`, plugin tests, ownership tests) but no coverage for this path.

Risk factors: unverified mapping, the unknown-id error requirement (differs from current pass-through behaviour), `-s`/`--silent` ambiguity, shared `AgentCLI` code consumed by all agents.

---

## 8. External References

Named by task: repo `C:\Projects\CodeMie\codemie-code` (read). Wiki `C:\Projects\CodeMie\codemie-platform-wiki\knowledge\capabilities\cli-agents-and-providers.md` (read via grep: lines 132, 295, 337 on BR-CLIP-18 and `-s`). `knowledge/architecture/cli-architecture.md` grepped for resume/--session: no match, not read in full.

## Facts Added by Review

Researched for the names the spec relies on, after the analysis above was written. Read like the facts layer; where a line here contradicts one above, this one was read later.

- `ResumeOwnershipResult` — `src/agents/core/types.ts:763`. Fields: `supported`, `owned?`, `nativeResumeId?`, `fallbackResumeCommand?`, `auditData?`. Doc on `nativeResumeId` (`:766-770`): when set and different from the id passed, the CLI passes it to the agent instead.
- Producers: `ClaudePlugin.resolveResumeOwnership` `src/agents/plugins/claude/claude.plugin.ts:842`; `AgyPlugin.resolveResumeOwnership` `src/agents/plugins/agy/agy.plugin.ts:258`. Both call `session-ownership.ts` matchers and return `nativeResumeId: match.nativeId`.
- Declared as optional capability `AgentAdapter.resolveResumeOwnership?` `src/agents/core/types.ts:928`, with sibling `extractNativeResumeId?` `:941` and `continuesNativeSession?` `:947`.
- Consumer: `AgentCLI.handleRun` `src/agents/core/AgentCLI.ts:545-604` (only consumer). Flow:
- OpenCode and codemie-code today: neither `OpenCodePlugin` (`src/agents/plugins/opencode/opencode.plugin.ts:594`) nor `CodeMieCodePlugin` (`src/agents/plugins/codemie-code.plugin.ts:484`) defines `resolveResumeOwnership`. Searched: grep `resolveResumeOwnership` over `src` (only claude, agy, AgentCLI, types). So for both the `:546` resolver is `undefined`, the block at `:548` is skipped, the id passes through unchanged.
- `OpenCodePlugin.extractNativeResumeId` `opencode.plugin.ts:667` reads `--session` / `-s`. `CodeMieCodePlugin.extractNativeResumeId` `codemie-code.plugin.ts:546` reads `--session` only (comment: `-s` is the wrapper's `--silent`).
- `OpenCodePluginMetadata.flagMappings` `opencode.plugin.ts:245-250`: `--resume` maps to `-s` (type flag). `CodeMieCodePluginMetadata` (`codemie-code.plugin.ts:196`): no `flagMappings` or `--resume` found by grep over `src/agents` files named `*codemie-code*`.
- `OpenCodeAcpPlugin` (`opencode-acp.plugin.ts:17`) spreads `OpenCodePluginMetadata` and extends `OpenCodePlugin`, so it inherits both the mapping and `extractNativeResumeId` (noted in the comment at `opencode.plugin.ts:668`).
- CodeMie-id to native-id matcher `resolveResumeSession(resumeId, isAgentName, sessionsDir?)` `src/agents/core/session/session-ownership.ts:134` (claude wrapper `resolveClaudeResumeSession` `:123`).
- `ensureSessionFile` `src/agents/core/session/ensure-session.ts:59-82` writes `correlation: {status:'matched', agentSessionId: sessionId}`, so `agentSessionId` equals the CodeMie id and `usableNativeId` returns `undefined` for such a record. It also writes `resumeSessionId` from `CODEMIE_RESUME_SESSION_ID` (`:54,:75`) and `continuesPriorSession` (`:55,:76`).
- Grep over `src/agents/plugins/opencode` (non-test) for `agentSessionId|correlation`: no write of `ses_*` into `correlation.agentSessionId`. `ses_*` ids appear in `context.agentSessionId` of processing runs (`opencode.session.ts:381`, `opencode.incremental-sync.ts:112-114`) and as `conversationId` of payloads.
- `OpenCodeSessionAdapter.processSession` `src/agents/plugins/opencode/opencode.session.ts:366`: one pass per `ses_*` id from `runSessionIds`, each under `{...context, agentSessionId: ses_}`, results merged.
- `runSessionIds` `src/agents/plugins/opencode/opencode.run-session.ts:132`: non-`.db` file returns `[context.agentSessionId]`; `.db` with `context.agentSessionId` starting `ses_` returns it alone; else loads the record and calls `recordSessionIds` (`:142`).
- `dbCandidates` `:194`: sessions updated since `record.startTime` plus, when `record.resumeSessionId` is not among them, `readSessionsFromDb(dbPath,{id: record.resumeSessionId})` (`opencode.sqlite-reader.ts:228`, filters `id = ?` first at `:235`).
- OpenCode conversations are keyed by the OpenCode session id, not the CodeMie id. `opencode.conversations-processor.ts:186-194`: `payload.conversationId = openCodeSessionId` (`ses_*`). Recorded reason in the comment at `:187-193`: `context.agentSessionId` carries `ses_*` on the timer/Stop paths but the CodeMie UUID on the in-process SessionEnd path, and `conversationId` is the PUT path id; keying off it once filed a final turn under a second conversation. The same note covers `syncUpdates.conversations.conversationId` (`:224-225`).
- A record's run can hold several OpenCode sessions, each with its own checkpoint. Recorded at `opencode.conversations-processor.ts:131` and in `types.ts:82` ("a record can feed several conversations"). Alternative: one single-valued checkpoint (the legacy `conversationId` + `lastSyncedHistoryIndex`), still used by claude, codex, gemini processors.
- `persistedHistoryIndexOf` `src/agents/core/session/conversation-checkpoint.ts:7`: reads the map when present, else falls back to the legacy single value only when `state.conversationId === conversationId`. Legacy single checkpoint is seeded into the map on first map write (`sync-state-utils.ts:11-18`).
- Resume id handling convention: AgentCLI strips only control chars and does not validate id format, because native resume ids may be slugs or tickets (`AgentCLI.ts:538-540`).
- Resume resolution convention: per-agent `resolveResumeOwnership` calling shared `session-ownership.ts` with an agent-name predicate (claude, agy). Agent-name sets: `CLAUDE_AGENT_NAMES` `session-ownership.ts:8`; `AGY_AGENT_NAMES` `agy.plugin.ts:61`. Hook for rewriting only fires for the CodeMie `--resume` option, "a native positional resume stays as typed" (`AgentCLI.ts:596`).
- Ownership failure mode convention: an unresolved id is `owned:false` (external), handled by a confirm prompt, not an error (`AgentCLI.ts:565-582`). No existing "unknown id" error path for `--resume` found (searched `AgentCLI.ts` `:335-337` only validates non-empty).
- "session ID shown in startup banner cannot be used with --resume": the banner source was not searched in this top-up. What the code shows: for `opencode` and `codemie-code`, no resolver maps a CodeMie id to `ses_*` (no `resolveResumeOwnership`, see above), and `record.resumeSessionId` is matched to `ses_*` rows by equality (`run-session.ts:196,233`). Banner origin: unverified here.
- "resolve to the OpenCode session": the only persisted CodeMie-to-`ses_*` link found is `sync.conversations.conversationId` (single value, last write wins, `sync-state-utils.ts:118-124`) and the keys of `historyIndexByConversation`; the record's `correlation.agentSessionId` equals the CodeMie id (`ensure-session.ts:79`). Neither is read by any resume code today (grep: consumers listed below).
- "clear error on unknown id": no such error exists for `--resume` (see Decisions); `AgentCLI.ts:335-337` only rejects an empty value.
- Writers: `opencode.conversations-processor.ts:225` (via `syncUpdates`); `agy.conversations-processor.ts:109` area (writes with the map); merge by `applyProcessingSyncUpdates` `sync-state-utils.ts:118-124` (overwrites when different); `claude.session.ts:579-580` (own merge); `claude.conversations-processor.ts:228-229`.
- Readers: `persistedHistoryIndexOf` `conversation-checkpoint.ts:9` (legacy fallback), `seedLegacyCheckpoint` `sync-state-utils.ts:12`. Called from opencode `:133`, agy `:86`, copilot-cli `copilot-cli.conversations-processor.ts:361`.
- Writers: `syncProcessor.ts:221-252` (SSO conversations sync builds map per conversation id with `Math.max`), `agy.conversations-processor.ts:109` (`{[conversationId]: last.historyIndex}`), merge in `sync-state-utils.ts:90,111-117` (keeps max per key; seeds legacy single checkpoint first). Declared as processor result shape at `BaseProcessor.ts:134`.
- Readers: `persistedHistoryIndexOf` `conversation-checkpoint.ts:8` only. The codegraph index showed no references; grep found these.
- The opencode processor does not write it itself; it writes `lastSyncedHistoryIndex` + `conversationId` (`:220-229`), so the map for opencode records comes from `syncProcessor.ts:221-252` after upload. Whether that path runs for `opencode` records was not traced.
