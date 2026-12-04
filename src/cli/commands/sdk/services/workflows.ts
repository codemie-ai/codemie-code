import type {
  CodeMieClient,
  Workflow,
  WorkflowCreateParams,
  WorkflowUpdateParams,
  WorkflowListParams,
  WorkflowDryRunParams,
  WorkflowSaveResult,
} from "codemie-sdk";
import { ConfigurationError } from "@/utils/errors.js";

export async function listWorkflows(
  client: CodeMieClient,
  params?: WorkflowListParams,
): Promise<Workflow[]> {
  return client.workflows.list(params);
}

export async function getWorkflow(
  client: CodeMieClient,
  workflowId: string,
): Promise<Workflow> {
  return client.workflows.get(workflowId);
}

export function buildNewWorkflowParams(
  params: WorkflowCreateParams,
  yamlConfig?: string,
): WorkflowCreateParams {
  const paramsWithDefaults: WorkflowCreateParams = {
    ...(params as Partial<WorkflowCreateParams>),
    mode: "Sequential",
    description: params.description ?? "",
    shared: params.shared ?? false,
  } as WorkflowCreateParams;

  if (yamlConfig !== undefined) {
    (paramsWithDefaults as Record<string, unknown>).yaml_config = yamlConfig;
  }

  return paramsWithDefaults;
}

export type WorkflowValidateInput = Pick<
  WorkflowDryRunParams,
  "project" | "name" | "description"
>;

export function buildDryRunParams(
  params: WorkflowValidateInput,
  yamlConfig: string,
): WorkflowDryRunParams {
  return {
    mode: "Sequential",
    project: params.project,
    ...(params.name !== undefined && { name: params.name }),
    ...(params.description !== undefined && {
      description: params.description,
    }),
    yaml_config: yamlConfig,
  };
}

export async function validateWorkflow(
  client: CodeMieClient,
  params: WorkflowValidateInput,
  yamlConfig: string,
): Promise<WorkflowSaveResult> {
  const result = await client.workflows.dryRun(
    buildDryRunParams(params, yamlConfig),
  );
  assertSaveResult(
    result,
    "validation",
    "Run `codemie profile login` to refresh your session and try again.",
  );
  return result;
}

/**
 * The SDK spreads whatever body it gets. A non-JSON answer (an HTML login page after the
 * SSO session expired) arrives as an object with index keys and no message; reject it
 * instead of reporting success. The platform always sends a message on these routes.
 *
 * @param request - which request was answered, e.g. "create"
 * @param advice - what the user should do next; must not claim a save did or did not happen
 * @throws ConfigurationError when the result is not a save result
 */
function assertSaveResult(
  result: unknown,
  request: string,
  advice: string,
): void {
  const isObject =
    typeof result === "object" && result !== null && !Array.isArray(result);
  const record = isObject ? (result as Record<string, unknown>) : undefined;
  if (
    !record ||
    typeof record.message !== "string" ||
    Object.keys(record).some((key) => /^\d+$/.test(key))
  ) {
    throw new ConfigurationError(
      `The platform returned an unexpected response to the ${request} request (expired session or wrong URL?). ${advice}`,
    );
  }
}

export async function createWorkflow(
  client: CodeMieClient,
  params: WorkflowCreateParams,
  yamlConfig?: string,
): Promise<WorkflowSaveResult> {
  const result = await client.workflows.create(
    buildNewWorkflowParams(params, yamlConfig),
    { typedErrors: true },
  );
  assertSaveResult(
    result,
    "create",
    "It is unknown whether the workflow was created. Run `codemie profile login` to refresh your session, then check `codemie sdk workflows list` before retrying to avoid a duplicate.",
  );
  return result;
}

export async function updateWorkflow(
  client: CodeMieClient,
  workflowId: string,
  params: WorkflowUpdateParams,
  yamlConfig?: string,
): Promise<WorkflowSaveResult> {
  const existing = await client.workflows.get(workflowId);

  const mergedParams: WorkflowUpdateParams = {
    ...existing,
    ...params,
    icon_url: params.icon_url ?? existing.icon_url ?? "",
  };

  if (yamlConfig !== undefined) {
    (mergedParams as Record<string, unknown>).yaml_config = yamlConfig;
  }

  const result = await client.workflows.update(workflowId, mergedParams, {
    typedErrors: true,
  });
  assertSaveResult(
    result,
    "update",
    "It is unknown whether the workflow was updated. Run `codemie profile login` to refresh your session, then check the workflow with `codemie sdk workflows get` before retrying.",
  );
  return result;
}

export async function deleteWorkflow(
  client: CodeMieClient,
  workflowId: string,
): Promise<void> {
  await client.workflows.delete(workflowId);
}
