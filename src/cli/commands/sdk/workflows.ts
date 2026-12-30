import { Command } from "commander";
import chalk from "chalk";
import type { CodeMieClient } from "codemie-sdk";
import ora from "ora";
import type {
  Workflow,
  WorkflowCreateParams,
  WorkflowUpdateParams,
} from "codemie-sdk";
import {
  listWorkflows,
  getWorkflow,
  createWorkflow,
  updateWorkflow,
  validateWorkflow,
  deleteWorkflow,
} from "./services/workflows.js";
import {
  getSdkClient,
  parseDataOrJsonFile,
  parseConfigInput,
  outputJson,
  handleSdkError,
  getResponseMessage,
} from "./utils/cli-utils.js";
import {
  printTable,
  printDetail,
  printEmpty,
  printListHeader,
  printSuccess,
  optional,
  yesNo,
  type TableColumn,
  type DetailRow,
} from "./utils/render.js";
import {
  toReport,
  apiErrorText,
  normalizeIssues,
  sanitizeText,
  emitJson,
  printReport,
  printSuccessReport,
  type ReportFormat,
  type WorkflowReport,
} from "./utils/workflow-report.js";
import { ApiError } from "codemie-sdk";
import type { WorkflowSaveResult } from "codemie-sdk";
import { ConfigurationError, getErrorMessage } from "@/utils/errors.js";
import { logger } from "@/utils/logger.js";
import { maskSecretsInText } from "@/utils/security.js";

function parseFormat(value: unknown): ReportFormat {
  if (value === undefined) return "text";
  if (value === "json") return "json";
  throw new ConfigurationError(
    `Invalid --format value '${String(value)}'. Only 'json' is supported.`,
  );
}

/**
 * `--json` and `--format json` both select JSON output on list and get.
 * An invalid `--format` value is reported and exits.
 */
function wantsJsonOutput(
  opts: { json?: boolean; format?: unknown },
  operation: string,
): boolean {
  try {
    return parseFormat(opts.format) === "json" || opts.json === true;
  } catch (error) {
    return handleSdkError(error, operation);
  }
}

function reportFromResult(result: WorkflowSaveResult): WorkflowReport {
  return {
    errors: [],
    warnings: normalizeIssues(result.warnings),
    coverage: result.coverage ?? null,
    warnings_truncated: result.warnings_truncated ?? 0,
  };
}

function validateSuccessLine(report: WorkflowReport): string {
  const warnings = report.warnings.length + report.warnings_truncated;
  const outcome =
    warnings > 0
      ? `No errors found; ${warnings} warning(s)`
      : "Workflow config is valid";
  if (!report.coverage) {
    return `${outcome}, but workflow contracts were not checked (the platform reported no coverage).`;
  }
  return report.coverage.analysed === false
    ? `${outcome}, but workflow contracts were not checked (the contract analysis did not complete).`
    : `${outcome}.`;
}

/** A missing validate endpoint: an old platform answers 405, or 404 if the route is unknown. */
function reportMissingEndpoint(error: ApiError): void {
  logger.error(
    "Workflow validation failed",
    maskSecretsInText(
      `HTTP ${error.statusCode}: ${sanitizeText(apiErrorText(error))}`,
    ),
  );
  process.stderr.write(
    error.statusCode === 405
      ? "The platform does not support validation yet (dry-run endpoint not available). Upgrade the platform or use create/update.\n"
      : `The validation endpoint or a resource was not found: the base URL may be wrong, or the platform may be too old to support validation. Details: ${apiErrorText(error)}\n`,
  );
}

/**
 * Print the result of a command that already succeeded. A rendering failure must not
 * look like a command failure: a script would retry and save the workflow twice.
 */
function renderSuccess(
  result: WorkflowSaveResult,
  format: ReportFormat,
  successLine: (
    result: WorkflowSaveResult,
    report: WorkflowReport,
  ) => string | undefined,
): void {
  try {
    if (format === "json") {
      emitJson(result);
      return;
    }
    const report = reportFromResult(result);
    const line = successLine(result, report);
    if (line) printSuccess(line);
    printSuccessReport(report);
  } catch (error) {
    logger.error(
      "Failed to render workflow result",
      maskSecretsInText(getErrorMessage(error)),
    );
    process.stderr.write(
      "The command succeeded, but its full result could not be displayed.\n",
    );
  }
}

/** Shared flow of validate, create and update. */
async function runWorkflowCommand(
  rawFormat: unknown,
  operation: string,
  spinnerText: string,
  execute: (client: CodeMieClient) => Promise<WorkflowSaveResult>,
  successLine: (
    result: WorkflowSaveResult,
    report: WorkflowReport,
  ) => string | undefined,
): Promise<void> {
  let format: ReportFormat;
  try {
    format = parseFormat(rawFormat);
  } catch (error) {
    handleSdkError(error, operation);
    return;
  }
  let spinner: ReturnType<typeof ora> | undefined;
  let result: WorkflowSaveResult;

  try {
    // Acquire the client before the spinner: ora swallows keystrokes, and the
    // re-login prompt must be answerable. JSON mode must never prompt.
    const client = await getSdkClient({ nonInteractive: format === "json" });
    spinner = format === "json" ? undefined : ora(spinnerText).start();
    result = await execute(client);
    spinner?.stop();
  } catch (error) {
    spinner?.stop();
    const report = toReport(error);
    if (report) {
      printReport(report, { format });
      process.exitCode = 1;
      return;
    }
    if (
      operation === "validate workflow" &&
      error instanceof ApiError &&
      (error.statusCode === 404 || error.statusCode === 405)
    ) {
      reportMissingEndpoint(error);
      process.exitCode = 1;
      return;
    }
    handleSdkError(error, operation);
    return;
  }

  renderSuccess(result, format, successLine);
}

export function createWorkflowsSubcommand(): Command {
  const cmd = new Command("workflows").description("Manage CodeMie workflows");

  cmd
    .command("list")
    .description(
      "List workflows visible to the current user\n" +
        "Examples:\n" +
        "  $ codemie sdk workflows list\n" +
        "  $ codemie sdk workflows list --page 2 --per-page 25\n" +
        "  $ codemie sdk workflows list --search 'My Workflow' --projects MyProject --format json",
    )
    .option("--json", "Output as JSON instead of a formatted table")
    .option(
      "--format <format>",
      "Output format: json is the same as --json",
    )
    .option("--page <n>", "Page number (starts at 0)", "0")
    .option("--per-page <n>", "Results per page (1-100)", "10")
    .option("--search <value>", "Search by name or description")
    .option("--projects <name>", "Filter by project name (comma-separated)")
    .action(async (opts) => {
      const asJson = wantsJsonOutput(opts, "list workflows");
      const client = await getSdkClient();
      const spinner = ora("Fetching workflows...").start();

      try {
        const params: Record<string, unknown> = {
          page: parseInt(opts.page, 10),
          per_page: parseInt(opts.perPage, 10),
        };

        if (opts.search) {
          params.search = opts.search;
        }
        if (opts.projects) {
          params.projects = opts.projects.trim().split(",");
        }

        const items = await listWorkflows(client, params);

        spinner.stop();

        if (asJson) {
          outputJson(items);
          return;
        }

        if (items.length === 0) {
          printEmpty("workflows");
          return;
        }

        printListHeader("Workflows", items.length);

        const columns: TableColumn<Workflow>[] = [
          { header: "ID", width: 40, getValue: (w) => chalk.cyan(w.id) },
          { header: "Name", width: 26, getValue: (w) => w.name },
          {
            header: "Project",
            width: 20,
            getValue: (w) => optional(w.project),
          },
          { header: "Mode", width: 14, getValue: (w) => optional(w.mode) },
          { header: "Shared", width: 8, getValue: (w) => yesNo(w.shared) },
        ];
        printTable(items, columns);
      } catch (error) {
        spinner.stop();
        handleSdkError(error, "list workflows");
      }
    });

  cmd
    .command("get <id>")
    .description("Get detailed information about a specific workflow")
    .option("--json", "Output as JSON instead of a formatted table")
    .option(
      "--format <format>",
      "Output format: json is the same as --json",
    )
    .action(async (id: string, opts) => {
      const asJson = wantsJsonOutput(opts, "get workflow");
      const client = await getSdkClient();
      const spinner = ora("Fetching workflow...").start();

      try {
        const item = await getWorkflow(client, id);
        spinner.stop();

        if (asJson) {
          outputJson(item);
          return;
        }

        const rows: DetailRow[] = [
          { label: "ID", value: chalk.cyan(item.id) },
          { label: "Name", value: item.name },
          { label: "Project", value: optional(item.project) },
          { label: "Mode", value: optional(item.mode) },
          { label: "Description", value: optional(item.description) },
          { label: "Shared", value: yesNo(item.shared) },
          {
            label: "Creator",
            value: optional(item.created_by?.name),
          },
        ];

        if (item.update_date) {
          rows.push({ label: "Updated", value: item.update_date });
        }

        printDetail(rows);
      } catch (error) {
        spinner.stop();
        handleSdkError(error, "get workflow");
      }
    });

  cmd
    .command("create")
    .description(
      "Create a new workflow with the specified configuration\n" +
        "Examples:\n" +
        '  $ codemie sdk workflows create --data \'{"name":"My Workflow","description":"Custom workflow"}\' --config workflow.yaml\n' +
        '  $ codemie sdk workflows create --json path/to/workflow.json --config workflow.yaml\n',
    )
    .option(
      "--data <string>",
      "Workflow configuration as inline JSON string",
    )
    .option(
      "--json <path>",
      "Path to JSON file with workflow configuration",
    )
    .option(
      "--config <path>",
      "Path to workflow YAML config file",
    )
    .option(
      "--format <format>",
      "Output format: json prints machine-readable results on stdout",
    )
    .action(async (opts) => {
      await runWorkflowCommand(
        opts.format,
        "create workflow",
        "Creating workflow...",
        async (client) => {
          const data = await parseDataOrJsonFile(opts.data, opts.json);
          const config = opts.config !== undefined
            ? await parseConfigInput(opts.config)
            : undefined;
          return createWorkflow(client, data as WorkflowCreateParams, config);
        },
        (result) => getResponseMessage(result),
      );
    });

  cmd
    .command("update <id>")
    .description(
      "Update an existing workflow's configuration\n" +
        "Examples:\n" +
        '  $ codemie sdk workflows update wfl_abc123 --data \'{"name":"Updated Name"}\' --config workflow.yaml\n' +
        '  $ codemie sdk workflows update wfl_abc123 --json path/to/update.json --config workflow.yaml\n',
    )
    .option("--data <string>", "Fields to update as inline JSON string")
    .option("--json <path>", "Path to JSON file with fields to update")
    .option("--config <path>", "Path to workflow YAML config file")
    .option(
      "--format <format>",
      "Output format: json prints machine-readable results on stdout",
    )
    .action(async (id: string, opts) => {
      await runWorkflowCommand(
        opts.format,
        "update workflow",
        "Updating workflow...",
        async (client) => {
          const data = await parseDataOrJsonFile(opts.data, opts.json);
          const config = opts.config !== undefined
            ? await parseConfigInput(opts.config)
            : undefined;
          return updateWorkflow(client, id, data as WorkflowUpdateParams, config);
        },
        (result) => getResponseMessage(result),
      );
    });

  cmd
    .command("validate")
    .description(
      "Dry-run a workflow YAML config without saving it. The file is checked as a new workflow, so results can differ from 'update'.\n" +
        "Examples:\n" +
        "  $ codemie sdk workflows validate --config workflow.yaml --project MyProject\n" +
        "  $ codemie sdk workflows validate --config workflow.yaml --json path/to/workflow.json --format json\n",
    )
    .requiredOption("--config <path>", "Path to workflow YAML config file")
    .option("--project <name>", "Project name (overrides a project in --data/--json)")
    .option("--data <string>", "Workflow metadata as inline JSON string")
    .option("--json <path>", "Path to JSON file with workflow metadata")
    .option(
      "--format <format>",
      "Output format: json prints machine-readable results on stdout",
    )
    .action(async (opts) => {
      await runWorkflowCommand(
        opts.format,
        "validate workflow",
        "Validating workflow...",
        async (client) => {
          const data = (opts.data || opts.json
            ? await parseDataOrJsonFile(opts.data, opts.json)
            : {}) as Record<string, unknown>;
          const project = opts.project ?? data.project;
          if (typeof project !== "string" || !project) {
            throw new ConfigurationError(
              "No project provided. Use --project <name> or a project in --data/--json.",
            );
          }
          const yaml = await parseConfigInput(opts.config);
          return validateWorkflow(
            client,
            {
              project,
              ...(typeof data.name === "string" && { name: data.name }),
              ...(typeof data.description === "string" && {
                description: data.description,
              }),
            },
            yaml,
          );
        },
        (_result, report) => validateSuccessLine(report),
      );
    });

  cmd
    .command("delete <id>")
    .description("Permanently delete a workflow")
    .action(async (id: string) => {
      const client = await getSdkClient();
      const spinner = ora("Deleting workflow...").start();

      try {
        await deleteWorkflow(client, id);
        spinner.stop();
        printSuccess(`✓ Workflow ${chalk.cyan(id)} deleted.`);
      } catch (error) {
        spinner.stop();
        handleSdkError(error, "delete workflow");
      }
    });

  return cmd;
}
