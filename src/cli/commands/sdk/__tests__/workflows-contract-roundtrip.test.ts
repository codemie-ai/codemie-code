/**
 * Contract-key round-trip check.
 *
 * Live part (opt-in): needs a platform profile, CODEMIE_ROUNDTRIP=1 and
 * CODEMIE_ROUNDTRIP_PROJECT=<project name>. It creates a workflow carrying the
 * four contract keys, updates it, reads it back (the data `get --json` prints)
 * and checks no key was dropped or altered. The workflow is deleted afterwards.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { parse } from "yaml";
import type { CodeMieClient, Workflow, WorkflowSaveResult } from "codemie-sdk";
import { getSdkClient } from "../utils/cli-utils.js";
import {
  createWorkflow,
  updateWorkflow,
  getWorkflow,
  deleteWorkflow,
} from "../services/workflows.js";

export const CONTRACT_KEYS = [
  "input_schema",
  "save_validation",
  "runtime_validation",
  "require_input_contracts",
] as const;

type ContractKey = (typeof CONTRACT_KEYS)[number];
type ContractValues = Record<ContractKey, unknown>;

/** Reads the four contract keys (undefined when absent) from a YAML string. */
export function contractKeysOf(yamlText: string | undefined): ContractValues {
  const doc = (yamlText ? parse(yamlText) : undefined) as
    | Record<string, unknown>
    | undefined;
  const out = {} as ContractValues;
  for (const key of CONTRACT_KEYS) out[key] = doc?.[key];
  return out;
}

/** Returns one message per contract key that differs from the YAML sent. */
export function diffContractKeys(
  sentYaml: string,
  readBackYaml: string | undefined,
  stage: string,
): string[] {
  const sent = contractKeysOf(sentYaml);
  const got = contractKeysOf(readBackYaml);
  const problems: string[] = [];
  for (const key of CONTRACT_KEYS) {
    if (JSON.stringify(sent[key]) !== JSON.stringify(got[key])) {
      problems.push(
        `${stage}: ${key} sent ${JSON.stringify(sent[key])} but read back ${JSON.stringify(got[key])}`,
      );
    }
  }
  return problems;
}

const CONTRACT_YAML = `
input_schema:
  type: object
  required: [ticket]
  properties:
    ticket:
      type: string
save_validation: strict
runtime_validation: warn
require_input_contracts: true
custom_nodes: []
tools: []
assistants:
  - id: asst
    model: gpt-4.1
    system_prompt: You are a helpful assistant.
    tools: []
states:
  - id: asst
    assistant_id: asst
    task: Echo the ticket
    next:
      state_id: end
    resolve_dynamic_values_in_prompt: true
`;

describe("contract key comparison helper (offline)", () => {
  it("reports nothing when all four keys match", () => {
    expect(diffContractKeys(CONTRACT_YAML, CONTRACT_YAML, "create")).toEqual(
      [],
    );
  });

  it.each(CONTRACT_KEYS)("fails when %s is altered", (key) => {
    const mutated = { ...contractKeysOf(CONTRACT_YAML), [key]: "mutated" };
    const readBack = Object.entries(mutated)
      .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
      .join("\n");
    const problems = diffContractKeys(CONTRACT_YAML, readBack, "create");
    expect(problems.some((p) => p.includes(key))).toBe(true);
  });

  it.each(CONTRACT_KEYS)("fails when %s is dropped", (key) => {
    const kept = Object.entries(contractKeysOf(CONTRACT_YAML))
      .filter(([k]) => k !== key)
      .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
      .join("\n");
    expect(diffContractKeys(CONTRACT_YAML, kept, "get").length).toBe(1);
  });
});

const live =
  process.env.CODEMIE_ROUNDTRIP === "1" &&
  Boolean(process.env.CODEMIE_ROUNDTRIP_PROJECT);

function savedId(result: WorkflowSaveResult): string {
  const id = result.data?.id ?? result.id;
  if (!id) throw new Error("Save result carried no workflow id");
  return id;
}

describe.skipIf(!live)("contract keys round-trip (live platform)", () => {
  let client: CodeMieClient;
  let workflowId: string | undefined;

  beforeAll(async () => {
    client = await getSdkClient();
  });

  afterAll(async () => {
    if (workflowId) await deleteWorkflow(client, workflowId);
  });

  it("keeps all four keys after create, update and get --json", async () => {
    const project = process.env.CODEMIE_ROUNDTRIP_PROJECT as string;
    const name = `roundtrip-${Date.now()}`;
    const problems: string[] = [];

    const created = await createWorkflow(
      client,
      { project, name, description: "round-trip", mode: "Sequential" } as never,
      CONTRACT_YAML,
    );
    workflowId = savedId(created);
    const afterCreate: Workflow = await getWorkflow(client, workflowId);
    problems.push(
      ...diffContractKeys(CONTRACT_YAML, afterCreate.yaml_config, "create"),
    );

    await updateWorkflow(
      client,
      workflowId,
      { description: "round-trip updated" } as never,
      CONTRACT_YAML,
    );
    const afterUpdate: Workflow = await getWorkflow(client, workflowId);
    problems.push(
      ...diffContractKeys(CONTRACT_YAML, afterUpdate.yaml_config, "update"),
    );

    // `get --json` prints the SDK object unfiltered.
    const printed = JSON.parse(
      JSON.stringify(await getWorkflow(client, workflowId)),
    ) as Workflow;
    problems.push(
      ...diffContractKeys(CONTRACT_YAML, printed.yaml_config, "get --json"),
    );

    expect(problems).toEqual([]);
  });
});
