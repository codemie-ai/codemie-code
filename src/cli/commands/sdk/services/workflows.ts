import type {
  CodeMieClient,
  Workflow,
  WorkflowCreateParams,
  WorkflowUpdateParams,
  WorkflowListParams,
  WorkflowDryRunParams,
  WorkflowSaveResult,
} from "codemie-sdk";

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

  if (yamlConfig) {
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
  return client.workflows.dryRun(buildDryRunParams(params, yamlConfig));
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

  if (yamlConfig) {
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
