# Technical Research

**Task**: workflows validate cli sdk
**Generated**: 2026-12-02
**Research path**: filesystem

---

## 1. Original Context

Jira EPMCDME-16511, "CLI Contract Validation Reporting (codemie-code)":

Context:
* The CLI offers `codemie workflows list/get/create/update/delete`, built on the Node SDK; there is no `validate` subcommand and no execution-run or execution-report subcommand.
* `create` and `update` print only the response's success message today; warnings and coverage from a save are never shown. A rejected save already exits with status 1, but prints one `API error` line without the individual errors.
* `--json` is the JSON *output* flag on `list` and `get`, as on the other resource commands, but `--json <path>` names an input file on `create` and `update`, so a machine-readable output mode on `create`/`update` needs a different option name.
* The Node SDK work this child consumes (typed save results, `ContractValidationError`, `workflows.dryRun`) is merged in codemie-sdk PR #107 (2026-12-02) but not yet released to npm (latest release 0.1.699). The CLI declares `codemie-sdk ^0.1.648` and locks 0.1.648; both move to the first release that carries PR #107.
* The SDK's dry-run calls the platform's validate-before-save endpoint, which checks a configuration as a new workflow: it needs a project, refuses Autonomous mode and saves nothing. A clean result carries warnings and, when present, coverage. Errors come back as a rejection: contract errors as typed issues (the SDK's `ContractValidationError`), other validation failures (YAML, schema, missing states) as a generic API error whose details list the errors.
* With the platform's contract-linking feature off (the default), saves and dry-runs return only integration warnings (kinds `consumer_slot`, `tool_access_owner_integration`), with no contract warnings and no coverage.

Story: As a developer managing workflows from the terminal or CI, I want `codemie workflows validate`, `create` and `update` to report contract errors, warnings and coverage, with a machine-readable mode and a failing exit status on errors, so that I can catch broken workflows locally and gate pipelines on them.

Background: Spec AC-35 asks for CLI reporting built on the typed Node SDK results from codemie-sdk PR #107. Printing runtime findings for an execution stays deferred until the CLI has a command that runs or reports a workflow execution (out of scope, spec §10.1).

Acceptance Criteria:
1. Given a local workflow YAML file and a project, when `codemie workflows validate` runs, then it dry-runs the file as a new workflow (nothing saved) and prints the errors, the warnings (WARNING distinguishable from UNVERIFIED, integration warnings included), the number of warnings the platform omitted when above 0, and the coverage when the response carries it [AC-35, AC-41 CLI].
2. Given `create` or `update`, when the backend returns warnings, and coverage when present, on a successful save, then they are printed after the success message in the same form as `validate` [AC-35].
3. Given the machine-readable output option on `validate`, `create` or `update`, then the result is printed as JSON on stdout: the save or dry-run result on success, and the errors (with warnings and coverage when present) on a rejection; the existing `--json` input-file option on `create`/`update` keeps its current meaning unchanged (negative) [AC-35].
4. Given any of `validate`, `create` or `update`, when the platform reports errors (contract rejection or other validation failure: YAML, schema, missing states), then the command exits non-zero and prints every error (state id, path, config line when present, message) instead of one API error line; with warnings only or no findings the exit status is zero (negative) [AC-35].
5. Given a workflow using `input_schema`, `save_validation`, `runtime_validation` or `require_input_contracts`, when created and updated with the CLI and read back with `get --json`, then the keys round-trip unchanged [AC-33].
6. Given existing scripts that do not use the new keys or the new output option, when the CLI is upgraded, they keep working without changes (negative) [AC-36].
7. Given no CLI command runs or reports a workflow execution, `codemie workflows` after this change prints no runtime findings (negative, scoping) [AC-32 CLI part deferred, §10.1].

Out of Scope: execution run/show command and runtime findings; dry-running an update to a saved workflow (per-workflow validate endpoint, no SDK exposes it; `validate` checks a file as a new workflow, D14); SDK/backend changes; SDK/CLI/IaC docs.

Decisions: D14 validate dry-runs a file as a new workflow through the SDK's existing dry-run.

Open Questions: name of the machine-readable output option (one name on all three, e.g. `--output json`, vs `--json` on validate plus another name on create/update); who publishes the npm release of codemie-sdk carrying PR #107.

Constraints: lands after an npm release of codemie-sdk carrying PR #107; move package.json's codemie-sdk range and lock file to that release before implementation starts. Consumes typed SDK results (`workflows.create/update` with `typedErrors`, `workflows.dryRun`, `ContractValidationError`). The output option must not reuse `--json` on create/update (input file). Requesting typed errors on create/update also turns other validation failures into structured details; the spec decides when the CLI requests them, keeping existing scripts working (AC-36). codemie-code uses public GitHub PRs with Conventional Commits.

---

## 2. Codebase Findings

### Existing Implementations

**Purpose: run workflow CRUD from the CLI (where validate/reporting would attach)**
- `src/cli/commands/sdk/workflows.ts` (250 lines): `createWorkflowsSubcommand()` registers `list`, `get <id>`, `create`, `update <id>`, `delete <id>` on a commander `workflows` command. No `validate`. `--json` is a boolean output flag on `list`/`get` (lines ~35, ~100) and a `<path>` input-file option on `create`/`update`. `create`/`update` also take `--data <string>` and `--config <path>` (YAML file). Both end with `printSuccess(getResponseMessage(result))` only; nothing else of the result is read.
- `src/cli/commands/sdk/services/workflows.ts` (68 lines): thin SDK wrappers. `createWorkflow` forces `mode: "Sequential"`, defaults `description ""` and `shared false`, sets `yaml_config` from the file, and calls `client.workflows.create(params)`. Return type `Promise<unknown>`. `updateWorkflow` first does `client.workflows.get(id)`, merges `{...existing, ...params, icon_url}`, sets `yaml_config`, then `client.workflows.update`. No dry-run wrapper exists.
- `src/cli/commands/sdk/utils/cli-utils.ts`: `handleSdkError(error, operation)` (line ~101) is the single error path for all SDK commands. For `ApiError` it prints 401/403, 404, network-failure, or `❌ API error: ${msg}` (message only, `error.response` details not printed), then `process.exit(1)`. `ZodError` is prettified; others print message. `outputJson` (line 82) is `console.log(JSON.stringify(data,null,2))`. `getResponseMessage` returns `response.message` or "Done.". `parseConfigInput` reads the YAML file as a string. `parseDataOrJsonFile` handles `--data` / `--json <path>`.
- `src/cli/commands/sdk/utils/render.ts`: `printSuccess`, `printInfo`, `printTable`, `printDetail`, `printEmpty`, `printListHeader`, `statusColor`. No warning/coverage renderer exists.
- Sibling commands in the same dir (`assistants.ts`, `skills.ts`, `datasources.ts`, ...) use the same `--json` output-flag convention. Registered via `src/cli/commands/sdk/index.ts`.
- Other, unrelated: `src/cli/commands/workflow.ts` (singular, CI/CD workflow templates installer) and `src/workflows/`; not the SDK `workflows` command.

**Purpose: show warnings/coverage/errors of a save**: None found. Searched `warnings`, `coverage`, `ContractValidationError`, `dryRun`, `typedErrors` across `src/` — no hits in the workflows command or utils.

**Installed SDK vs ticket assumptions**
- `node_modules/codemie-sdk` is 0.1.648; `package.json:132` `"codemie-sdk": "^0.1.648"`; `package-lock.json` locks 0.1.648.
- Installed `WorkflowService` (`dist/index.d.ts:2701`) exposes `getPrebuilt, create, update, list, get, delete, run, evaluate, executions`. `create`/`update` return `Promise<AnyJson>` and take only `(params)` / `(id, params)`; no `typedErrors` option. **No `dryRun`, no `ContractValidationError`, no typed save-result types** exist in `index.d.ts` or `index.js` (grep empty). The ticket's APIs are therefore absent until the SDK is bumped.
- Installed `WorkflowCreateParamsSchema` / `UpdateParamsSchema` (`dist/index.js:1935-1952`) are `z.object({project,name,description?,yaml_config,mode,shared,icon_url?}).readonly()` (non-passthrough: unknown top-level keys are stripped). `yaml_config` is a plain string, so contract keys (`input_schema`, `save_validation`, etc.) inside the YAML pass through verbatim at this layer.
- `ApiError` (`dist/index.d.ts:2852`) has `statusCode?` and `response?: AnyJson`; the SDK is the only source of structured error details in this version.
- `Workflow` model has `yaml_config`, `mode`, `project`, etc. (what `get --json` returns, via `outputJson`).

### Decisions Already in the Code
- Convention: `--json` = boolean JSON output on read commands; on `create`/`update` it is an input-file path (`workflows.ts` create/update options). Confirmed as ticket states; changing it would break existing scripts.
- Convention: all SDK commands funnel failures through `handleSdkError` -> `process.exit(1)`; commands do `spinner.stop()` then `handleSdkError` in `catch`.
- Convention: service layer in `services/workflows.ts` takes `CodeMieClient` and returns SDK values; command layer does rendering.
- `createWorkflow` hard-codes `mode: "Sequential"` (no CLI path to Autonomous on create) — recorded reason: none found.
- `updateWorkflow` reads the saved workflow then merges (the update path needs an existing workflow; the ticket says dry-run cannot validate it).
- Imports use `.js` extensions and `@/` alias per AGENTS.md; no `any`.

### Task Statements Checked Against the Code
- "no `validate` subcommand; no execution run/report subcommand": holds (`workflows.ts` registers only list/get/create/update/delete).
- "create/update print only the success message": holds (`printSuccess(getResponseMessage(result))`).
- "rejected save exits 1 with one `API error` line": holds (`cli-utils.ts` `handleSdkError`, message only).
- "`--json` output on list/get, input file on create/update": holds.
- "CLI declares `codemie-sdk ^0.1.648`, locks 0.1.648": holds (`package.json:132`, lock, installed 0.1.648).
- "SDK PR #107 merged but not released (latest 0.1.699)": unverified (outside this repo; npm registry/SDK repo would confirm). Installed SDK lacks all PR #107 APIs.
- "SDK dry-run behaviour, platform responses, contract-linking flag default": unverified (backend/SDK outside repo; not in installed 0.1.648).
- "keys round-trip (AC-33)": consistent with code at CLI layer: YAML is sent as an opaque `yaml_config` string and `get --json` prints the SDK `Workflow` object unfiltered; round-trip depends on backend/SDK models (unverified).
- "existing scripts keep working (AC-36)": the existing `create`/`update` output and exit codes are described above; the only existing-script surface is the `--data/--json/--config` options and the `handleSdkError` text/exit 1.

### Consumers of Changed Contracts
- `handleSdkError`: used by every SDK command file under `src/cli/commands/sdk/` (assistants, categories, datasources, integrations, llm, skills, users, workflows) and tested in `src/cli/commands/sdk/utils/__tests__/cli-utils.test.ts` and `network-error-sdk.test.ts`. Any change to its output affects all of them.
- `createWorkflow` / `updateWorkflow` (services): consumed only by `workflows.ts` (grep within `src`).
- `codemie-sdk` version bump: imported across all SDK command files and `services/*`; also referenced in `package.json` / `package-lock.json`.

### Architecture and Layers Affected
CLI command layer (`src/cli/commands/sdk/workflows.ts`) -> service wrappers (`services/workflows.ts`) -> `codemie-sdk` client; shared utils (`utils/cli-utils.ts`, `utils/render.ts`). Dependency manifest (`package.json`, lock).

### Integration Points
`codemie-sdk` `CodeMieClient.workflows`; `getSdkClient()` for auth; platform `/v1/workflows` REST via SDK.

### Patterns and Conventions
Commander subcommand factories, `ora` spinner, `chalk` output, `printX` render helpers, Zod errors prettified, Vitest.

---

## 3. Documentation Findings

### Guides and Architecture Docs
`.ai-run/guides/` exists (architecture, development-practices, code-quality, testing-patterns, quality-gates, project-config, exposed-api). `exposed-api.md` covers CLI surface. `docs/COMMANDS.md:16` mentions only the singular `codemie workflow` (CI/CD) command; no SDK `workflows` docs found there. Docs changes are out of scope per ticket. `openwiki/` generated index exists (not read).

### Architectural Decisions
None specific to workflows validation found. D14 comes from the ticket/spec only.

### Derived Conventions
See "Decisions Already in the Code".

---

## 4. Testing Landscape

### Existing Coverage
- `src/cli/commands/sdk/utils/__tests__/cli-utils.test.ts`, `network-error-sdk.test.ts`: `handleSdkError` etc.
- `tests/integration/cli-commands/workflow.test.ts`: singular `workflow` CI/CD command (not the SDK `workflows` command).
- No test found for `src/cli/commands/sdk/workflows.ts` or `services/workflows.ts` (grep for the module paths in tests/src returned only cli-utils tests).

### Testing Framework and Patterns
Vitest; dynamic-import mocking per `.ai-run/guides/testing/testing-patterns.md`. Tests are written only on explicit request (AGENTS.md).

### Coverage Gaps
The `workflows` SDK command and service layer are untested; `handleSdkError` has no case for structured API error details.

---

## 5. Configuration and Environment

### Environment Variables
None specific to workflows found; client config via `getSdkClient()` (profile/ConfigLoader).

### Configuration Files
`package.json` (`codemie-sdk ^0.1.648`), `package-lock.json` (0.1.648).

### Feature Flags and Deployment Concerns
Platform-side contract-linking flag (default off) is outside this repo. Release flow: npm package; Conventional Commits enforced by `commitlint.config.cjs`.

---

## 6. Risk Indicators

- Installed/declared SDK (0.1.648) has none of the PR #107 APIs (`dryRun`, `ContractValidationError`, typed results, `typedErrors`); SDK is unreleased per the ticket, so work is blocked on the release and on which version it will be (package.json:132, lock).
- `handleSdkError` is shared by every SDK command; one-line `API error` output lives there (`cli-utils.ts:~125`). Existing mechanism for the same purpose (error display) is kept in place for non-workflow commands.
- `--json` collides: input path on create/update vs output flag elsewhere; option name is an open question (ticket).
- `create`/`update` services return `unknown` and `getResponseMessage` reads only `.message`; the shape of typed results is unverifiable here until the SDK is bumped.
- `updateWorkflow` does a pre-fetch `get` and merge; error/rejection from the update path may differ from a new-workflow dry-run (D14 limits validate to new workflows).
- Speculative: requesting typed errors on create/update changes how non-contract validation failures surface, which touches existing-script behaviour (AC-36).
- Speculative: `createWorkflow` hard-codes Sequential while the platform dry-run refuses Autonomous; `validate` mode handling needs a decision.
- No tests cover the workflows command; no docs for it in `docs/COMMANDS.md`.
- SDK Zod schemas strip unknown top-level params (installed version); behaviour in the new SDK version unverified.

---

## 7. Summary for Complexity Assessment

The change surface is the CLI SDK-command layer: `src/cli/commands/sdk/workflows.ts` (new `validate` subcommand, new output option, result rendering on create/update), `services/workflows.ts` (a dry-run wrapper, typed create/update results), and shared `utils/cli-utils.ts` / `utils/render.ts` (structured error and warning/coverage rendering), plus the `codemie-sdk` version bump in `package.json` and lock. Roughly 4-6 source files. The pattern (commander subcommand + service wrapper + `handleSdkError`) is well established, but nothing for warnings, coverage, or structured errors exists yet.

Technical novelty is moderate: it consumes SDK APIs that are not in the installed 0.1.648 and not yet released, so shapes of typed results and `ContractValidationError` could not be verified in this repo. The shared `handleSdkError` is used by all SDK commands, which raises regression risk. There is no test coverage of the workflows command or services, and no docs for it. Open questions (output option name, SDK release owner) are unresolved.

---

## 8. External References

None named by the task as a path or URL. The task references codemie-sdk PR #107 and a spec (AC-35, AC-33, AC-36, D14, §10.1) by name only; none are resolvable files in this repo or installed SDK. Not read: the spec, the PR, and npm (unverified). Observed in the installed SDK 0.1.648: see "Installed SDK vs ticket assumptions" in Section 2.
