# Technical Research

**Task**: analytics prompt-reduction object-keys skills
**Generated**: 2026-12-15
**Research path**: filesystem

---

## 1. Original Context

Jira EPMCDME-19112, Bug, verbatim essentials:

Title: [CLI Analytics][prompt reduction] Free text used as an object key is sent: a wrong skill name from the model reaches the session summary unreduced.
Precondition: codemie-code main cabe67b2 (0.17.8, includes PR #898). Claude Code with CodeMie hooks connected, prompt reduction on for the project. Found while testing EPMCDME-17748 (case C-14, AC10).
Description: Inside the kept fields, reduction checks values but copies object keys as they are. In agent.session.summary the `skills` field is an object whose keys are the names the model passed to the Skill tool. If the model passes free text instead of a skill name, that text is sent.
Steps: In a project with reduction on, run a Claude Code session in which the model calls the Skill tool with free text as name, e.g. input {"skill": "review the SECRET contract"}. Let the session end and look at the agent.session.summary event that is sent.
Actual: "skills": {"review the SECRET contract": 1}. The same happens with a hand-made hook payload that has free text as a key in `tools`.
Expected (AC10): free text is dropped or replaced with REDACTED:<FIELD>. The same text inside a list is already replaced: `commands` gives REDACTED:COMMANDS.
Cause (reporter): reduceNested (src/agents/core/analytics-reduction.ts:223) checks strings and list items against NESTED_IDENTIFIER_RE, but writes out[entryKey] without checking entryKey (lines ~235-236). The unit test covers lists only.
Note for the fix: AC4 keeps skill names unchanged, so a real skill name with a space in it should not be lost. (AC4/AC10 come from EPMCDME-17748; look for their definition in the repo docs/specs, e.g. docs/superpowers/ and docs/ — find what AC4 and AC10 say and which skill names legitimately contain spaces or other non-identifier characters.)
Impact: Low (needs model to call a skill with a non-skill name; text written by the model can repeat prompt words).

---

## 2. Codebase Findings

### Existing Implementations

Purpose A: reduce the value tree under a kept field (strings, lists, objects) so free text cannot ride along.
- `src/agents/core/analytics-reduction.ts:188` `reduceValue(key, value, keepList)`: numbers/booleans/null pass; `keepList.nested[key]` plus a plain object goes to `reduceRecord`; a kept key goes to `reduceKept`; anything else becomes `placeholder(key)` (a list becomes `[placeholder]`).
- `analytics-reduction.ts:210` `NESTED_IDENTIFIER_RE = /^[A-Za-z0-9_.:@/+-]{1,128}$/` (module-private, not exported). Allows `:` `.` `/` `@` `+` `-` `_`; rejects any whitespace and any other punctuation.
- `analytics-reduction.ts:216` `reduceKept`: a string under a kept key is returned verbatim (top-level kept strings such as `cwd` are not regex-checked); a container goes to `reduceNested`.
- `analytics-reduction.ts:223-241` `reduceNested(key, value)`: string tested against the regex, otherwise `placeholder(key)`; array items recurse with the same `key`; plain object: `out[entryKey] = reduceNested(entryKey, value[entryKey])` (lines 235-236). `entryKey` is used as the placeholder name for a value but is never tested and is copied to the output. Confirmed as the reporter describes.
- `analytics-reduction.ts:244-258` `reduceRecord`: `out[key]` copies every top-level key of the record as written (line 246-248); only the value is reduced. Consumers that feed it a record with data-derived keys (see Consumers) copy the key too.
- Placeholder naming: `placeholder('skills')` gives `REDACTED:SKILLS`; list item under `commands` gives `REDACTED:COMMANDS` (test at `__tests__/analytics-reduction.test.ts:243-247`).

Purpose B: how a skill name reaches `agent.session.summary.skills`.
- `src/agents/plugins/claude/session/claude-named-invocations.ts:~186-191` (`extractOrderedNamedInvocations`): for a `tool_use` named `Skill` with string `input.skill`, `item.input.skill.trim()` is counted with `bump(skillInvocations, skill)` (`:72`). No syntactic validation of the name; only trim and non-empty. Agent launches (`subagent_type`) and slash commands go the same way into `agentInvocations`/`commandInvocations`.
- `src/agents/plugins/claude-code-otlp/transcript/session-summary.ts:144` `skills: named.skillInvocations`, `:145` `agents: named.agentInvocations`, `:143` `tools: acc.toolCalls`, `:146` `commands: acc.commandsInOrder` (array). `acc.toolCalls[item.name]` is keyed by the transcript's `tool_use.name` (`claude-code-otlp/transcript/orchestrator.ts:465-470`), also unvalidated.
- Same keyed shape from Copilot: `src/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.usage.ts:25,83-86,147-150` `tools: Record<name, {calls, errors}>` (name from native activity).
- The Skill tool's per-call event carries the name as `skill_name` (string, kept by the keep-list, verbatim at top level; `claude-code-otlp/event-fields/tool-fields.ts`, `fork-skill.ts:181`).
- Skill names seen in code and tests: `codemie:msgraph`, `tech-lead`, `codemie-humanizer` (`claude/session/__tests__/claude-named-invocations.test.ts:32-36,146`); `src/agents/core/metrics/types.ts:67` documents `"codemie:msgraph": 3`; Pi names are `<plugin>/<name>` (`pi/session/pi-named-invocations.ts:~82`). No test fixture or doc in the repo has a skill name containing a space. Pi's wrapper pattern `<skill name="([^"]+)"` (`pi-named-invocations.ts:~89`) would admit one, nothing shows it does. Whether Claude Code skill names can contain spaces is outside this repository (unverified).

Purpose C: where the keep-lists apply `reduceRecord` (all routes share the one reducer).
- `src/agents/core/hook-event-keep-list.ts:17-89` `HOOK_EVENT_KEEP_LIST`; `reduceHookEvent` (`:100`) is called from `OtlpAgentAdapter.ts:649`, `copilot-cli-otlp.usage.ts:286`, `copilot-cli-otlp.unhooked-tools.ts:72`; `cowork-events.ts:420` calls `reduceRecord` with the same list directly. Kept containers with data-derived object keys: `tools` (`{Bash:{calls,errors}}`), `skills`, `agents` (name -> count), `price_meta` (`models` keyed by model name) and `usage` (array of objects with fixed keys). `commands`, `models`, `client_versions`, `ticket_mentions` are arrays (no keys). `title`, `compactions`, `branch_counts` are not kept (redacted whole).
- `src/providers/plugins/sso/session/processors/metrics/metrics-types.ts:126-139` `METRICS_KEEP_LIST` (all kept name fields are string arrays, applied at `metrics-api-client.ts:80`).
- `src/providers/plugins/sso/proxy/plugins/otlp-spool/otlp-reader.ts:44-59` `OTLP_ATTRIBUTE_KEEP_LIST` with `nested.tool_parameters = {keep: skill_name, mcp_server_name, mcp_tool_name}`; `otlp-json-reduction.ts:~44-52` parses the model-written JSON string and runs `reduceRecord(parsed, toolParameters)`, so every top-level key of the model's tool parameters is copied by line 246-248 (value redacted, key kept). Has its own `IDENTIFIER_RE` (same pattern, `:~30`) for `name` fields; it walks values only.
- `src/cli/commands/analytics/report/redact.ts:~28-34,62` `REPORT_SESSION_KEEP_LIST`: `tools`, `skillInvocations`, `agentInvocations`, `commandInvocations` are arrays of `{name, count}` objects (`report/types.ts`), so names are values, not keys, and a free-text name becomes `REDACTED:NAME` today. `perModelCost`, `costSeries`, `modelTimeline`, `dispatches` are arrays of fixed-key objects.

Other touched code: tests `src/agents/core/__tests__/analytics-reduction.test.ts` (Section 4).

### Decisions Already in the Code
- Allowlist at field level; nested strings must match the identifier regex. Chosen after code review finding "Keep-listed keys pass non-string values verbatim" (`docs/superpowers/tasks/2026-11-24-epmcdme-17748-prompt-reduction/code-review-final.json:74-82`: "kept keys keep strings; nested containers keep scalars and identifier-like strings only"; test "kept keys with non-string values"). The review and its fix addressed values; keys are not mentioned. Alternative and reason for leaving keys out: none found.
- A value that fails the regex becomes `placeholder(<containing key>)`: in lists the list's key, in objects the entry's key (`REDACTED:BRANCH-...` style names come from `placeholder`). For a key that fails there is no recorded convention (drop the entry, or rename it).
- Fail-closed convention (`ARCHITECTURE-OTLP-PLUGIN.md:439`): a field that cannot be reduced is dropped or sent as `REDACTED:FAILED`.
- The key-to-value shape of `skills`/`tools`/`agents` is the backend contract (name -> count, name -> `{calls, errors}`); `hook-event-keep-list.ts:64-66` says "a kept container keeps scalars and identifier-like strings only". A renamed key could collide with another renamed key (two free-text names both mapping to one placeholder key): how collisions are treated is not defined anywhere.
- `maskSecretsDeep` (`src/utils/security.ts`) deliberately skips `tools` (`ARCHITECTURE-OTLP-PLUGIN.md:117`), so no earlier stage cleans keys of the session summary; reduction is the only guard.

### Task Statements Checked Against the Code
- "reduceNested (analytics-reduction.ts:223) ... writes out[entryKey] without checking entryKey (lines ~235-236)": holds (lines 235-236).
- "The unit test covers lists only": holds for free text (`analytics-reduction.test.ts:191-197` nests free text in an array item and an object value; `:243-247` list under `commands`). The only object-key assertions are positive: `tools: { Bash: { calls: 2, errors: 0 } }` (`:222-233`) and `price_meta.models` (`:235-241`).
- "The same happens with a hand-made hook payload that has free text as a key in `tools`": holds by code reading (`tools` is in `HOOK_EVENT_KEEP_LIST`, goes `reduceKept` to `reduceNested`, key copied); not run.
- "`commands` gives REDACTED:COMMANDS": holds (`:243-247`).
- "AC4 keeps skill names unchanged, so a real skill name with a space in it should not be lost": AC4 text is "its name is sent unchanged: in the prompt and in the separate command, skill and agent type fields, whether or not it is an sdlc-factory one" (`.../2026-11-24-epmcdme-17748-prompt-reduction/story.md:46`; spec.md:51). It names no character set. Decision D6 (`story.md:80`): "Every command and skill name is sent as is ... because the backend uses them." A skill name with a space: no instance found in repo; plugin-namespaced `plugin:skill` is allowed by the regex. Whether real names with spaces exist: unverified (outside the repo; would be settled by Claude Code's skill naming rules or a recorded transcript).
- AC10 text (`story.md:52`, `spec.md:57`): "Every other string or string-list field is dropped or becomes `REDACTED:<FIELD>`"; "kept containers keep only identifier-like strings". Keys of an object are neither a "string field" nor named in the AC. Consistent with the reporter's reading but not explicit.
- "Impact: Low": the producer side does no validation of `input.skill` (`claude-named-invocations.ts:~186`), so any string the model writes reaches `skills`; same for tool names (`orchestrator.ts:465`).

### Consumers of Changed Contracts
The contract is the output shape of `reduceNested`/`reduceKept`/`reduceRecord` for kept object containers.
- `HOOK_EVENT_KEEP_LIST` consumers: `OtlpAgentAdapter.ts:649` (`buildEvent`, all hook adapters), `copilot-cli-otlp.usage.ts:286`, `copilot-cli-otlp.unhooked-tools.ts:72`, `cowork-events.ts:420`.
- Kept objects reaching them: `tools`, `skills`, `agents` (session summary; `price_meta` `models` keyed by model name, `usage` array). Backend consumers outside the repo read `skills`/`tools`/`agents` as name -> count maps (unverified, outside the repository). The dashboards' `REDACTED:MODEL-RAW` incident (`ARCHITECTURE-OTLP-PLUGIN.md:424`) shows a changed value breaks backend pricing.
- Model-name keys (`price_meta.models`: `claude-opus-4-5`, Bedrock `anthropic.claude-...:0`, `provider/model`) pass the regex; a model name containing a space or other character outside the set would be affected the same way (none found in `model-normalizer.ts`/`parsers.ts`).
- `reduceRecord` top-level key copy (`:246`) is used with the OTLP `tool_parameters` JSON (`otlp-json-reduction.ts:50`) and with `METRICS_KEEP_LIST`/`REPORT_SESSION_KEEP_LIST` (fixed field names). Only the `tool_parameters` route takes record keys from model-written JSON.
- Event id: `claude-code-otlp.event-id.ts:60` builds the `agent.session.summary` id from phase + `ended_at` (not from the skills map), so changing keys does not change the id.
- Documentation describing the rule: `docs/ARCHITECTURE-OTLP-PLUGIN.md:424` (keep-lists, "identifier, type name or fixed enum"), `docs/PROXY-AND-ANALYTICS.md:139-141` ("What is sent" / "What is hidden"); neither mentions object keys. Code comment `hook-event-keep-list.ts:64-66`, `analytics-reduction.ts:212-215`. Spec `spec.md:57` states "kept containers keep only identifier-like strings".

### Architecture and Layers Affected
Daemon-safe leaf core module `src/agents/core/analytics-reduction.ts` (layer: agent core / shared utilities), exercised by plugin layer (`claude-code-otlp`, `copilot-*`), proxy plugin layer (`otlp-spool`, SSO metrics) and CLI (`analytics/report`).

### Integration Points
`analytics-reduction.ts` imports only `logger`, `ticket-parser.js`, `prompt-grammar.js`. Importers listed above. No external service involved.

### Patterns and Conventions
ES modules with `.js` imports, `@/` alias, `placeholder(kind)` naming, never-throwing reducers with `logger.warn` on failure (`analytics-reduction.ts:247-255`), keep-lists as `KeepList {keep, nested}`. Guides read: `.ai-run/guides/architecture/architecture.md` (5-layer plugin architecture; one line on OTLP adapters pointing to `docs/ARCHITECTURE-OTLP-PLUGIN.md`) and `.ai-run/guides/security/security-practices.md` (identifier-rewrite rules for proxy headers/`user` body field; secret masking; nothing about analytics key reduction).

---

## 3. Documentation Findings

### Guides and Architecture Docs
- `.ai-run/guides/architecture/architecture.md`, `.ai-run/guides/security/security-practices.md`: no rule on reducing object keys. Security guide's "no silent normalization of authoritative identifiers" concerns auth/attribution headers and `user`, not analytics names.
- Reduction docs that would need a sentence if key handling is changed: `docs/ARCHITECTURE-OTLP-PLUGIN.md:424-439`, `docs/PROXY-AND-ANALYTICS.md:139-160`.

### Architectural Decisions
EPMCDME-17748 spec: `docs/superpowers/tasks/2026-11-24-epmcdme-17748-prompt-reduction/spec.md` (AC4 line 51, AC10 line 57, D6 in `story.md:80`, task dir also holds `plan.md`, `technical-analysis.md`, `code-review-final.json`). The current task dir `docs/superpowers/tasks/2026-12-15-epmcdme-19112-free-text-object-key/` holds only `state.local.json`.

### Derived Conventions
Names kept = single token matching `[A-Za-z0-9_.:@/+-]{1,128}`; anything else is replaced by `REDACTED:<FIELD>`.

---

## 4. Testing Landscape

### Existing Coverage
`src/agents/core/__tests__/analytics-reduction.test.ts` (318 lines, Vitest): `reduceRecord` (`:50-99`, unlisted strings/arrays/objects, nested keep-list, failure becomes `REDACTED:FAILED`), "kept keys with non-string values (CR-002)" (`:185-197`: identifiers in a kept array/object kept; free text in an object value and nested list replaced), `HOOK_EVENT_KEEP_LIST` model usage and session summary (`:208-247`: `tools: {Bash:{calls,errors}}` kept, `price_meta.models` key kept, `commands` free text replaced), nested undefined (`:263`). No test has free text as an object key, and none has a skill or agent map with a `plugin:skill` key.
Other tests touching the same reducer: `src/agents/core/__tests__/reduction-decision.test.ts`, `otlp-spool/__tests__/spool-io.test.ts`, `metrics-api-client.reduction.test.ts`, `report/__tests__/redact.test.ts`, `cowork/__tests__/cowork-events.test.ts`, `claude-code-otlp/__tests__/claude-code-otlp.plugin.test.ts` (reduced-event cases around `:2084`).

### Testing Framework and Patterns
Vitest, direct calls to `reduceRecord`/`reduceHookEvent` with literal records and `toEqual`; `JSON.stringify(out)` negative-contains checks for leaked text (`:191-197`). Project policy: tests are written only when explicitly requested.

### Coverage Gaps
Object keys (free text, whitespace, over 128 chars, `__proto__`-like names) under kept containers; `skills`/`agents` maps; `tool_parameters` top-level keys through `otlp-json-reduction`.

---

## 5. Configuration and Environment

### Environment Variables
None specific to this reducer.

### Configuration Files
Reduction is switched by `analytics.promptReduction` in `.codemie/codemie-cli.config.json` / global config and the opted-in projects file (`docs/ARCHITECTURE-OTLP-PLUGIN.md:437`); not touched by the bug.

### Feature Flags and Deployment Concerns
The reducer runs in the hook process and in the proxy daemon (daemon-safe leaf module); a daemon already running keeps the old code until restarted (Speculative; not verified).

---

## 6. Risk Indicators

- The same copy-the-key pattern is at `analytics-reduction.ts:235-236` (nested) and `:246-248` (top level of `reduceRecord`); `otlp-json-reduction.ts:50` feeds model-written JSON keys into the latter (`tool_parameters`), a second route to the same leak.
- `tools` and `agents` maps share the defect with `skills` (keys come from `tool_use.name` and `subagent_type`, `orchestrator.ts:465`, `claude-named-invocations.ts:~196`); Copilot `tools` too.
- Existing mechanism the task statement keeps in place: "AC4 keeps skill names unchanged" keeps the verbatim name path (`NESTED_IDENTIFIER_RE`, `reduceNested`) for skill keys; consumers are the backend skills dashboards (outside the repo) and the report/summary events listed above (see Consumers).
- Speculative: two distinct rejected keys that map to one replacement would collapse into one entry; counts may need summing, and the output may need a collision rule. Spec decides.
- Speculative: a real skill name with a space cannot be told from free text by the regex; AC4 and AC10 are not reconciled on this in the docs. No example name with a space found in the repo.
- Speculative: the regex is private; `otlp-json-reduction.ts` carries a duplicate `IDENTIFIER_RE`, so a regex change would need to touch both.
- Docs (`ARCHITECTURE-OTLP-PLUGIN.md:424`, `PROXY-AND-ANALYTICS.md:139`) do not state key handling.
- Impact Low per ticket, but the leak is user-prompt-derived text on a privacy feature (AC10).

---

## 7. Summary for Complexity Assessment

The defect sits in one daemon-safe leaf function, `reduceNested` (`analytics-reduction.ts:233-238`), with the same key copy in `reduceRecord` (`:246-248`). The reducer is shared by four routes (hook events, native OTLP `tool_parameters`, managed metrics, local report), but only hook events and the OTLP `tool_parameters` JSON carry data-derived object keys; metrics and report keep names as array items or `{name,count}` values, which are already regex-checked. In `agent.session.summary` the kept keyed maps are `tools`, `skills`, `agents` (and `price_meta.models`, model-name keys); `skills`/`agents` keys come from model-written `input.skill`/`subagent_type` with only `trim()` applied.

Unit coverage for the module is solid for values and lists (318-line Vitest file) but has no negative case for object keys; the positive key cases are `tools: {Bash: ...}` and `price_meta.models`. No tests exercise `skills`/`agents` maps. Docs (`ARCHITECTURE-OTLP-PLUGIN.md`, `PROXY-AND-ANALYTICS.md`, spec AC10) state the rule for values and lists only. The task is a localized change in one module plus tests and possibly docs; the main open point is the AC4/AC10 relationship for skill names containing characters the identifier regex rejects (none found in the repo; unverified outside it), and what output a rejected key should have (drop or placeholder, collisions).

---

## 8. External References

None named by the task (AC4/AC10 were located in the repo: `docs/superpowers/tasks/2026-11-24-epmcdme-17748-prompt-reduction/story.md:46,52` and `spec.md:51,57`; quoted in Section 2). Claude Code's own rules for skill names are outside this repository and were not available to confirm.
