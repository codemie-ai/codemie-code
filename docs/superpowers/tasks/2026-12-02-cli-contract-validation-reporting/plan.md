# CLI contract validation reporting (EPMCDME-16511) Implementation Plan

**Goal:** `codemie sdk workflows validate`, plus warnings, coverage, `--format json` and rejection exit status on `create`/`update`.
**Spec:** `spec.md` in this directory. Commit per task using the repository's existing convention. Imports use `.js` extensions and the `@/` alias; use `logger`, never `console.log`, for debug output. Result and error shapes come from the SDK 0.1.700 typings; read `node_modules/codemie-sdk/dist/index.d.ts` after Task 1 and adjust type names, not behavior.

## Task 1: SDK bump and network-failure matcher
- Files: `package.json:132`, `package-lock.json`, `src/cli/commands/sdk/utils/cli-utils.ts:89-96`, `src/cli/commands/sdk/utils/__tests__/network-error-sdk.test.ts:79-88`.
- Set `codemie-sdk` to `^0.1.700` and refresh the lock with `npm install codemie-sdk@0.1.700`.
- `isGenericNetworkFailure` stops comparing the message to `"HTTP 500 error"`. It matches status 500 with an empty or missing `response`, so the captured network code is still printed.
- Update the control case to the 0.1.700 error text (the SDK now appends detail text, so assert on `HTTP 500` still being present and on the absence of the network code).
- Confirm in the typings that `workflows.dryRun`, `ContractValidationError` and the `typedErrors` option exist, and that `WorkflowDryRunParams` (`name`/`description` optional, `mode` optional) is a type separate from `WorkflowCreateParams` (`name` required).
- Test-first: yes — with an `ApiError` of status 500 and an empty response, a message other than `HTTP 500 error` still prints the captured network code (fails against the old message equality).

## Task 2: Service wrappers (params builders, dry-run, typed errors)
- File: `src/cli/commands/sdk/services/workflows.ts:23-61`.
- Extract `buildNewWorkflowParams(params, yamlConfig?)` from `createWorkflow` (Sequential, `description ?? ""`, `shared ?? false`, `yaml_config`), typed as `WorkflowCreateParams`. `createWorkflow` uses it; behavior unchanged (create keeps its truthy-only `yaml_config` assignment).
- Add a separate `buildDryRunParams(params, yamlConfig: string)` typed as the SDK's `WorkflowDryRunParams`, not the create type: `mode: "Sequential"`, `project`, optional `name`/`description` only when supplied, and `yaml_config` always set from the explicit file contents, overriding any `yaml_config` in the metadata, including when the file is empty (empty string is passed through for platform validation; the file is authoritative).
- Add `validateWorkflow(client, params, yamlConfig)` that calls `client.workflows.dryRun(buildDryRunParams(...))` and returns the typed result. `params` carries only `project` plus optional `name`/`description`, so no `name` is required. Check the SDK's default timeout for this call and note it in the commit body if it is shorter than a create.
- `createWorkflow` and `updateWorkflow` pass `typedErrors: true` as the SDK option and return the typed save result instead of `unknown`. Everything else in `updateWorkflow` (the get-then-merge) stays as is.
- Test-first: yes — with a mocked client, `validateWorkflow` with no `name` calls `dryRun` once with `mode: "Sequential"` and the YAML text and never calls `create`; with an empty file string and metadata containing `yaml_config: "other"`, `dryRun` receives `yaml_config: ""`; `createWorkflow` passes `typedErrors: true`.

## Task 3: Workflow report module
- New file `src/cli/commands/sdk/utils/workflow-report.ts`. `utils/render.ts` stays generic and is not edited.
- `toReport(error): WorkflowReport | undefined` is the single handler for what a platform rejection is: a `ContractValidationError`, or any `ApiError` with status 400. Error list order: `ContractValidationError.errors`; `details.errors` when a non-empty array; else one error from `details.message`; else one from the details text; else one from `body.error.message` or the exception message. A report carries `errors`, `warnings`, `coverage`, `warnings_truncated`. Anything else returns `undefined` and the caller falls through to `handleSdkError`. An unparsable configuration on update arrives as one text without state ids or lines, so every field except the message is optional in rendering.
- `renderReport(report): string[]` returns lines. Errors: state id, path, config line when present, message, details text after the message. Warnings: WARNING and UNVERIFIED labelled differently; an unknown outcome prints that outcome as its label; integration warnings (`consumer_slot`, `tool_access_owner_integration`) are labelled WARNING. `consumer_slot` builds its text as `Assistant '<assistant_ref>': <tool_name> (<credential_type>) will use each user's own integration`. `tool_access_owner_integration` prints its message and step id. Then the omitted-warning count when above 0, and coverage as `validated_states of total_states` plus the uncovered state ids, only when present.
- `sanitizeText` strips C0 control characters and ESC from every server-supplied string. It is applied in text mode only; JSON output carries the data unchanged.
- `emitJson(data)` is the only stdout writer in JSON mode. It writes with `process.stdout.write` and callers set `process.exitCode` instead of calling `process.exit`, so a large JSON write to a pipe is not truncated. Text-mode rejection reports go to stderr; successful reports go to stdout.
- Test-first: yes — rendering a `consumer_slot` warning gives the UI-worded line labelled WARNING; an UNVERIFIED outcome differs from WARNING; `toReport` maps a 400 `ApiError` with `details.errors` to all errors and returns `undefined` for a 401, 5xx and a plain `Error`; a message with ESC and C0 characters renders without them; a 200 KB report written by `emitJson` to a pipe arrives complete.

## Task 4: Commands (validate, create, update) and help text
- File: `src/cli/commands/sdk/workflows.ts` (create `145-186`, update `188-230`).
- Add `validate` after `update`: `--config <path>` (required), `--project <name>`, `--data`, `--json <path>` (input file, as on create), `--format <json>`. Metadata is optional for validate: call `parseDataOrJsonFile` (`utils/cli-utils.ts:56`, which throws when neither flag is given) only when `--data` or `--json` is supplied; otherwise use empty metadata. So `validate --config f.yaml --project P` works with no metadata flags. Project precedence: `--project` wins over a `project` in the data file or `--data`; the value from the file is used only when the flag is absent. A missing project from both is a usage error. The config file is read as-is and passed to `validateWorkflow`, so an empty file is sent to the platform, never replaced by a `yaml_config` from metadata. Validate says in its help that the file is checked as a new workflow, so results can differ from `update`.
- Add `--format <json>` to `create` and `update`. Any value but `json` is a usage error before any network call. `--json <path>` keeps meaning an input file.
- Shared flow for all three: with `--format json` no spinner is created (JSON mode skips spinner creation entirely, per the spec), the success line is suppressed and stdout carries only `emitJson`. In text mode the spinner behaves as today. On success print the SDK result as JSON (JSON mode) or the success line first, then `renderReport` for warnings and coverage only when the response has them (text mode). In `catch`, call `toReport`. A report prints through the renderer (text to stderr, or `{"errors","warnings","coverage","warnings_truncated"}` as JSON on stdout), sets `process.exitCode = 1` and returns. Otherwise call `handleSdkError` (text on stderr, empty stdout, exit 1). A resolved result exits 0 with or without warnings.
- On older backends the dry-run endpoint may answer 404 or 405. In `validate` only, map those statuses to a hint that the platform does not support validation yet, then exit 1.
- Fix the help examples in this file that say `codemie workflows ...` (list, create, update) to `codemie sdk workflows ...`.
- Test-first: yes — with a mocked service layer: `validate --config f.yaml --project P` with neither `--data` nor `--json` calls the dry-run (no name) and prints warnings; `validate` with an empty config file and metadata `yaml_config` sends the empty string; a 400 with several errors exits 1 and prints all of them to stderr; `--format json` on success prints parseable JSON on stdout only and creates no spinner; `--format json` on a 401 leaves stdout empty and exits 1; `--format xml` is a usage error; `create` text-mode output starts with the unchanged success line; `--project` beats the data file project; a 404 on validate prints the hint.

## Task 5: Contract-key round-trip check
- File: new `src/cli/commands/sdk/__tests__/workflows-contract-roundtrip.test.ts` (an opt-in integration test, skipped unless a platform profile and `CODEMIE_ROUNDTRIP=1` are present, so the normal suite is unaffected).
- Create a workflow whose YAML carries all four keys (`input_schema`, `save_validation`, `runtime_validation`, `require_input_contracts`), update it with a changed description and the same YAML, then `get --json` it. Compare all four keys read back after create, after update and from `get --json` against the YAML sent, and assert none are dropped or altered. Delete the workflow afterwards. Typing inspection is not evidence for this. No CLI filtering is added.
- Test-first: yes — the comparison fails if any of the four keys differs after create, update or `get --json`.

## Task 6: Bundled skill
- Files: `src/agents/plugins/claude/plugin/skills/codemie-sdk/SKILL.md` and `.../examples/workflows.md`.
- Document `codemie sdk workflows validate` (new-workflow check, `--config`, `--project`, metadata flags optional), `--format json` on validate, create and update, the exit status rule (errors exit 1, warnings only exit 0), and that `--json <path>` is still the input file. Do not add runtime findings.
- Test-first: no — documentation only.

## Negative-constraint pass
- `--json` keeps its meaning on create/update: Task 4 (`--format` is separate).
- No client-side filtering of contract keys: no task touches `yaml_config` content; Task 2 passes it opaque. Round-trip is verified by a real create -> update -> get read-back of all four keys in Task 5.
- `handleSdkError` is not changed for other commands beyond the matcher: Task 1 only.
- No runtime findings, no update dry-run, no Autonomous in validate (Sequential in `buildDryRunParams`): Tasks 2 and 4.
- No docs in codemie-docs: only the bundled skill is edited (Task 6).
- Success line unchanged and first on stdout: Task 4. JSON mode creates no spinner and prints only JSON on stdout: Task 4.
