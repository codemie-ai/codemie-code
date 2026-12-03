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
  assertDryRunResult(result);
  return result;
}

/**
 * The SDK spreads whatever body it gets. A non-JSON answer (an HTML login page after the
 * SSO session expired) arrives as an object with index keys and no message; reject it
 * instead of reporting a valid config.
 */
function assertDryRunResult(result: unknown): void {
  const isObject =
    typeof result === "object" && result !== null && !Array.isArray(result);
  const record = isObject ? (result as Record<string, unknown>) : undefined;
  if (
    !record ||
    typeof record.message !== "string" ||
    Object.keys(record).some((key) => /^\d+$/.test(key))
  ) {
    throw new ConfigurationError(
      "The platform returned an unexpected response to the validation request (expired session or wrong URL?). Run 'codemie setup' or log in again and retry.",
    );
  }
}

export async function createWorkflow(
  client: CodeMieClient,
  params: WorkflowCreateParams,
  yamlConfig?: string,
): Promise<WorkflowSaveResult> {
  return client.workflows.create(buildNewWorkflowParams(params, yamlConfig), {
    typedErrors: true,
  });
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

  return client.workflows.update(workflowId, mergedParams, {
    typedErrors: true,
  });
}

export async function deleteWorkflow(
  client: CodeMieClient,
  workflowId: string,
): Promise<void> {
  await client.workflows.delete(workflowId);
}
