import { describe, it, expect, vi } from "vitest";
import type { CodeMieClient } from "codemie-sdk";
import {
  createWorkflow,
  updateWorkflow,
  validateWorkflow,
} from "../workflows.js";

function makeClient() {
  const workflows = {
    create: vi.fn().mockResolvedValue({ message: "created" }),
    update: vi.fn().mockResolvedValue({ message: "updated" }),
    dryRun: vi.fn().mockResolvedValue({ message: "ok" }),
    get: vi.fn(),
  };
  return { client: { workflows } as unknown as CodeMieClient, workflows };
}

describe("validateWorkflow", () => {
  it("calls dryRun once with Sequential mode and the YAML, without create", async () => {
    const { client, workflows } = makeClient();
    const result = await validateWorkflow(client, { project: "p" }, "a: 1");
    expect(result).toEqual({ message: "ok" });
    expect(workflows.dryRun).toHaveBeenCalledTimes(1);
    expect(workflows.dryRun).toHaveBeenCalledWith({
      mode: "Sequential",
      project: "p",
      yaml_config: "a: 1",
    });
    expect(workflows.create).not.toHaveBeenCalled();
  });

  it("passes an empty file string through, overriding metadata yaml_config", async () => {
    const { client, workflows } = makeClient();
    await validateWorkflow(
      client,
      { project: "p", name: "n", yaml_config: "other" } as never,
      "",
    );
    expect(workflows.dryRun.mock.calls[0][0]).toMatchObject({
      yaml_config: "",
      name: "n",
    });
  });
});

describe("validateWorkflow response check", () => {
  it.each([
    ["empty object", {}],
    ["undefined", undefined],
    ["html spread into index keys", { 0: "<", 1: "h", message: "x" }],
  ])("rejects %s", async (_label, body) => {
    const { client, workflows } = makeClient();
    workflows.dryRun.mockResolvedValue(body);
    await expect(
      validateWorkflow(client, { project: "p" }, "a: 1"),
    ).rejects.toThrow(/unexpected response/);
  });
});

describe("createWorkflow", () => {
  it("passes typedErrors: true to the SDK", async () => {
    const { client, workflows } = makeClient();
    await createWorkflow(client, { name: "n", project: "p" } as never, "y: 1");
    expect(workflows.create).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "Sequential", yaml_config: "y: 1" }),
      { typedErrors: true },
    );
  });

  it("omits yaml_config when the config file is empty", async () => {
    const { client, workflows } = makeClient();
    await createWorkflow(client, { name: "n", project: "p" } as never, "");
    expect(workflows.create.mock.calls[0][0]).not.toHaveProperty("yaml_config");
  });

  it("keeps the yaml_config from the params when the config file is empty", async () => {
    const { client, workflows } = makeClient();
    await createWorkflow(
      client,
      { name: "n", project: "p", yaml_config: "from: data" } as never,
      "",
    );
    expect(workflows.create).toHaveBeenCalledWith(
      expect.objectContaining({ yaml_config: "from: data" }),
      { typedErrors: true },
    );
  });
});

describe("updateWorkflow", () => {
  it("keeps the stored yaml_config when the config file is empty", async () => {
    const { client, workflows } = makeClient();
    workflows.get.mockResolvedValue({ id: "w1", name: "n", yaml_config: "stored: 1" });
    await updateWorkflow(client, "w1", { name: "n2" } as never, "");
    expect(workflows.update).toHaveBeenCalledWith(
      "w1",
      expect.objectContaining({ yaml_config: "stored: 1" }),
      { typedErrors: true },
    );
  });

  it("replaces the stored yaml_config with a non-empty config file", async () => {
    const { client, workflows } = makeClient();
    workflows.get.mockResolvedValue({ id: "w1", name: "n", yaml_config: "stored: 1" });
    await updateWorkflow(client, "w1", { name: "n2" } as never, "new: 2");
    expect(workflows.update).toHaveBeenCalledWith(
      "w1",
      expect.objectContaining({ yaml_config: "new: 2" }),
      { typedErrors: true },
    );
  });
});
