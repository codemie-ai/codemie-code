# Spec: CLI contract validation reporting (EPMCDME-16511)

## Goal
`codemie sdk workflows validate` dry-runs a local workflow YAML; `create`/`update` and `validate` report errors, warnings and coverage, offer JSON output, and exit non-zero on errors, so developers and CI can gate on workflow contracts.

## Prerequisite
Before implementation, bump `codemie-sdk` in `package.json` (now `^0.1.648`, `package.json:132`) and `package-lock.json` to 0.1.700, whose tag node-v0.1.700 carries codemie-sdk PR #107. The installed 0.1.648 has no `workflows.dryRun`, `ContractValidationError` or `typedErrors` (analysis section 2). Result and error shapes below are taken from the SDK source at that tag; confirm the installed typings match after the bump.

## Behavior
- **validate** (new, `src/cli/commands/sdk/workflows.ts` plus a dry-run wrapper in `services/workflows.ts`): takes `--config <path>` (YAML, required) and the project, via `--project <name>` or `project` in `--data` / `--json <path>` like `create`. It calls `workflows.dryRun` as a new workflow, saves nothing, and sends Sequential mode like `create` (`services/workflows.ts`), so the platform's refusal of Autonomous never applies. Validate does not check an update to a saved workflow (D14). It is registered as `codemie sdk workflows validate`, next to create and update; no top-level alias is added.
- **Report renderer** (new, in `utils/render.ts`), used by all three commands. It prints:
  - every error: state id, path, config line when present, message, and the details text after the message when present;
  - warnings, with WARNING and UNVERIFIED labelled differently, integration warnings (`consumer_slot`, `tool_access_owner_integration`) included. An integration warning has no outcome and is labelled WARNING. `consumer_slot` has no message, so the renderer builds one from its fields, in the words the UI uses: Assistant 'assistant_ref': tool_name (credential_type) will use each user's own integration. The names stand for the field values. `tool_access_owner_integration` prints its message and step id. An issue with an unknown outcome prints that outcome as its label;
  - the omitted-warning count when above 0;
  - coverage when the response has it: validated_states of total_states, and the uncovered state ids.
  With contract linking off, only integration warnings appear and coverage is absent. That is not an error.
- **create/update**: after the success message, print warnings and coverage with the same renderer.
- **Machine-readable mode**: `--format json` on `validate`, `create` and `update`; it accepts only `json`, any other value is a usage error. On success it prints the SDK result as JSON on stdout. A platform rejection prints `{"errors": [...], "warnings": [...], "coverage": object or null, "warnings_truncated": n}` on stdout. Every other failure prints text on stderr, leaves stdout empty and exits 1. In this mode nothing else goes to stdout, and the spinner and success lines are suppressed. `--json <path>` on create/update stays an input file, unchanged.
- **Exit status**: one workflows-local handler, used by all three commands, decides what a platform rejection is: a `ContractValidationError` or any other `ApiError` with status 400. Its errors are, in this order: `ContractValidationError.errors`; `body.error.details.errors` when it is a non-empty array; else one error whose message is `body.error.details.message`; else one error whose message is the details text; else one error whose message is `body.error.message`, or the exception message when that is missing. A rejection exits 1 and prints all its errors through the renderer, replacing the single `API error` line. Every other failure (401, 403, 404, 410, 422, 5xx, network, local) goes to `handleSdkError`. A resolved result has no errors and exits 0, with or without warnings. In text mode a rejection report (errors, warnings, coverage) goes to stderr, where the API error line goes today. The report of a successful validate, create or update goes to stdout.
- **Typed errors**: `create` and `update` always request `typedErrors`, because printing every error needs structured details; it gives structured details except where the backend sends text. Requesting typed errors changes only error text; exit status 1 and options are unchanged.
- **Shared code**: `handleSdkError` (`cli-utils.ts`, used by all SDK commands) keeps its control flow and exit codes for every other command. The bump needs one change in it: `isGenericNetworkFailure` stops matching the message HTTP 500 error and matches status 500 with an empty response, so the captured network code is still printed; the control case in `network-error-sdk.test.ts` is updated to the new SDK text. The SDK also adds the server's detail text to API error messages, which changes their wording only.
- **Contract keys** (`input_schema`, `save_validation`, `runtime_validation`, `require_input_contracts`): the CLI sends the YAML as an opaque `yaml_config` string and `get --json` prints the SDK object unfiltered, so no CLI filtering may be added. The round-trip is checked against the new SDK.
- **Bundled skill**: `src/agents/plugins/claude/plugin/skills/codemie-sdk/SKILL.md` and its `examples/workflows.md` list `codemie sdk workflows validate`, `--format json` on validate, create and update, and the exit status rule.

## Acceptance criteria
1. `validate --config f.yaml --project P` dry-runs, saves nothing, and prints errors, warnings (WARNING vs UNVERIFIED, integration warnings labelled WARNING with a non-empty text), the omitted count when above 0, and coverage when present (story AC1).
2. `create`/`update` print warnings and coverage after the success message in the same form as `validate` (story AC2).
3. `--format json` on all three prints the result or the platform rejection as JSON on stdout, other failures as text on stderr with empty stdout, and rejects any value but `json`; `--json <path>` on create/update still means an input file (story AC3).
4. A platform rejection (a contract error or any 400) on any of the three exits non-zero and prints every error with state id, path, config line when present, and message; warnings only exit 0 (story AC4).
5. `input_schema`, `save_validation`, `runtime_validation` and `require_input_contracts` round-trip through create, update and `get --json` unchanged (story AC5).
6. Scripts that use neither the new keys nor the new option keep the same exit codes and options, and the success line is unchanged and still first on stdout. Warnings and coverage are added after it only when the response has them. The text of a rejected save changes; its exit code and stream do not (story AC6).
7. No runtime findings are printed anywhere under `codemie sdk workflows` (story AC7).

## Non-goals
- A command that runs or reports a workflow execution, and runtime findings (story NG1).
- Dry-running an update to a saved workflow (D14) (story NG2).
- SDK or backend changes (story NG3).
- SDK, CLI or IaC docs in codemie-docs (story NG4); the bundled codemie-sdk skill is in scope.
- Changing the `--json` meaning on any command.
- Changing `handleSdkError` for non-workflow commands beyond keeping network failures recognised after the SDK bump; the extra server detail text the new SDK adds to error lines is accepted.
- Autonomous mode support in `validate`.

## Decisions
- `--format json` on all three commands over `--output json` or `--json` on validate: log and analytics already use `--format json` for this, `--output` names a file there, and `--json` names an input file on create/update. — user
- `validate` takes the project from `--project` or the data file over a new config-profile default: matches how `create` gets its project.
- `validate` always sends Sequential mode over exposing a mode option: matches `create` and avoids the Autonomous refusal.
- `create`/`update` always request `typedErrors` over requesting them only with `--format json`: error details are needed in text mode too, and exit status and success output do not change.
- Workflows commands handle the structured rejection themselves over changing `handleSdkError`: this protects the other SDK commands.
- A platform rejection is a `ContractValidationError` or any other 400 `ApiError` over treating only contract errors as rejections: the backend sends missing-state and unparsable-config rejections as plain 400s that must reach the user as errors.
- Contract keys are not filtered or validated by the CLI over a client-side schema check: the platform owns that.
- SDK bump to 0.1.700 is a prerequisite before implementation over a shim or feature detection on 0.1.648.
- The bundled codemie-sdk skill is updated in this task over leaving it for a later docs task. — user

## Risks
- Scripts that parse the old single `API error` line see different text on rejected saves.
- The workflows command has no tests.
- The bump from 0.1.648 to 0.1.700 adds server detail text to API error lines of all SDK commands.
