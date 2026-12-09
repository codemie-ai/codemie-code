import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError, ContractValidationError } from "codemie-sdk";

const svc = vi.hoisted(() => ({
  listWorkflows: vi.fn(),
  getWorkflow: vi.fn(),
  validateWorkflow: vi.fn(),
  createWorkflow: vi.fn(),
  updateWorkflow: vi.fn(),
}));
const oraMock = vi.hoisted(() =>
  vi.fn(() => ({ start: vi.fn().mockReturnThis(), stop: vi.fn() })),
);
const sdkErr = vi.hoisted(() => vi.fn());

vi.mock("ora", () => ({ default: oraMock }));
vi.mock("../services/workflows.js", () => ({
  deleteWorkflow: vi.fn(),
  ...svc,
}));
vi.mock("../utils/cli-utils.js", async (orig) => {
  const actual = await orig<typeof import("../utils/cli-utils.js")>();
  return {
    ...actual,
    getSdkClient: vi.fn(async () => ({})),
    handleSdkError: (e: unknown, op: string) => {
      process.exitCode = 1;
      sdkErr(e, op);
    },
  };
});

import { getSdkClient } from "../utils/cli-utils.js";
import { createWorkflowsSubcommand } from "../workflows.js";

let dir: string;
let out: string;
let err: string;

async function run(...args: string[]): Promise<void> {
  await createWorkflowsSubcommand().parseAsync(args, { from: "user" });
}

function file(name: string, content: string): string {
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wfcmd-"));
  out = "";
  err = "";
  process.exitCode = undefined;
  vi.clearAllMocks();
  sdkErr.mockReset();
  vi.spyOn(process.stdout, "write").mockImplementation((s) => {
    out += String(s);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((s) => {
    err += String(s);
    return true;
  });
  vi.spyOn(console, "log").mockImplementation((...a) => {
    out += a.join(" ") + "\n";
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
  process.exitCode = undefined;
});

describe("workflows list/get", () => {
  const workflow = { id: "w1", name: "My Workflow", project: "MyProject" };
  const reads = [
    { args: ["list"], operation: "list workflows", result: [workflow], service: svc.listWorkflows },
    { args: ["get", "w1"], operation: "get workflow", result: workflow, service: svc.getWorkflow },
  ];

  it.each(reads)("keeps the JSON flags equivalent for $operation", async ({ args, result, service }) => {
    service.mockResolvedValue(result);
    await run(...args, "--json");
    const legacy = out;
    expect(JSON.parse(legacy)).toEqual(result);

    for (const flags of [["--format", "json"], ["--format=json"]]) {
      out = "";
      await run(...args, ...flags);
      expect(out).toBe(legacy);
    }
  });

  it.each(reads)("defaults to formatted output for $operation", async ({ args, result, service }) => {
    service.mockResolvedValue(result);
    await run(...args);
    expect(out).toContain(workflow.name);
    expect(out).toContain("Project");
    expect(out.trimStart()).not.toMatch(/^(?:\{|\[)/);
  });

  it.each(reads.flatMap((read) => [
    { ...read, flags: ["--format", "yaml", "--json"] },
    { ...read, flags: ["--json", "--format", "yaml"] },
  ]))("rejects $flags before initializing the SDK for $operation", async ({ args, operation, result, service, flags }) => {
    service.mockResolvedValue(result);
    const exit = new Error("SDK error handler exited");
    sdkErr.mockImplementation(() => { throw exit; });

    await expect(run(...args, ...flags)).rejects.toBe(exit);
    expect(sdkErr).toHaveBeenCalledWith(expect.objectContaining({
      message: "Invalid --format value 'yaml'. Only 'json' is supported.",
    }), operation);
    expect(process.exitCode).toBe(1);
    expect(getSdkClient).not.toHaveBeenCalled();
    expect(service).not.toHaveBeenCalled();
    expect(out).toBe("");
  });

  it("runs the advertised list project-filter example", async () => {
    svc.listWorkflows.mockResolvedValue([workflow]);
    const list = createWorkflowsSubcommand().commands.find((cmd) => cmd.name() === "list");
    const example = list?.helpInformation().match(/\$ codemie sdk workflows (list --search .+)/)?.[1];
    expect(example).toContain("--projects MyProject");
    const args = example?.match(/'[^']*'|\S+/g)?.map((arg) => arg.replace(/^'|'$/g, "")) ?? [];

    await run(...args);
    expect(svc.listWorkflows).toHaveBeenCalledWith({}, expect.objectContaining({
      search: "My Workflow",
      projects: ["MyProject"],
    }));
    expect(JSON.parse(out)).toEqual([workflow]);
  });
});

describe("workflows validate", () => {
  it("dry-runs with no metadata flags and prints warnings", async () => {
    svc.validateWorkflow.mockResolvedValue({
      warnings: [{ outcome: "UNVERIFIED", message: "check me" }],
    });
    const cfg = file("f.yaml", "states: []");
    await run("validate", "--config", cfg, "--project", "P");
    expect(svc.validateWorkflow).toHaveBeenCalledWith({}, { project: "P" }, "states: []");
    expect(out).toContain("UNVERIFIED check me");
    expect(process.exitCode).toBeUndefined();
  });

  it("sends an empty config file as the empty string, ignoring metadata yaml_config", async () => {
    svc.validateWorkflow.mockResolvedValue({});
    const cfg = file("empty.yaml", "");
    await run("validate", "--config", cfg, "--data", '{"project":"P","yaml_config":"x: 1"}');
    expect(svc.validateWorkflow.mock.calls[0][2]).toBe("");
  });

  it("prints every error of a 400 to stderr and exits 1", async () => {
    svc.validateWorkflow.mockRejectedValue(
      new ContractValidationError("bad", { errors: [{ message: "e1" }, { message: "e2" }] }),
    );
    const cfg = file("f.yaml", "a");
    await run("validate", "--config", cfg, "--project", "P");
    expect(err).toContain("ERROR e1");
    expect(err).toContain("ERROR e2");
    expect(out).toBe("");
    expect(process.exitCode).toBe(1);
    expect(sdkErr).not.toHaveBeenCalled();
  });

  it("--format json on success prints parseable JSON on stdout and creates no spinner", async () => {
    svc.validateWorkflow.mockResolvedValue({ warnings: [{ message: "w" }] });
    const cfg = file("f.yaml", "a");
    await run("validate", "--config", cfg, "--project", "P", "--format", "json");
    expect(JSON.parse(out)).toEqual({ warnings: [{ message: "w" }] });
    expect(err).toBe("");
    expect(oraMock).not.toHaveBeenCalled();
  });

  it("text mode creates the client before the spinner starts", async () => {
    svc.validateWorkflow.mockResolvedValue({});
    const cfg = file("f.yaml", "a");
    await run("validate", "--config", cfg, "--project", "P");
    expect(getSdkClient).toHaveBeenCalledWith({ nonInteractive: false });
    const clientOrder = vi.mocked(getSdkClient).mock.invocationCallOrder.at(-1) ?? 0;
    expect(clientOrder).toBeLessThan(oraMock.mock.invocationCallOrder[0]);
  });

  it("--format json on a 401 leaves stdout empty and exits 1", async () => {
    svc.validateWorkflow.mockRejectedValue(new ApiError("nope", 401));
    const cfg = file("f.yaml", "a");
    await run("validate", "--config", cfg, "--project", "P", "--format", "json");
    expect(out).toBe("");
    expect(sdkErr).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("--format xml is a usage error before any network call", async () => {
    const cfg = file("f.yaml", "a");
    await run("validate", "--config", cfg, "--project", "P", "--format", "xml");
    expect(svc.validateWorkflow).not.toHaveBeenCalled();
    expect(sdkErr).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("--project beats the project in the data file", async () => {
    svc.validateWorkflow.mockResolvedValue({});
    const cfg = file("f.yaml", "a");
    await run("validate", "--config", cfg, "--project", "Flag", "--data", '{"project":"File"}');
    expect(svc.validateWorkflow.mock.calls[0][1].project).toBe("Flag");
  });

  it("uses the data project when --project is absent and errors when both missing", async () => {
    svc.validateWorkflow.mockResolvedValue({});
    const cfg = file("f.yaml", "a");
    await run("validate", "--config", cfg, "--data", '{"project":"File"}');
    expect(svc.validateWorkflow.mock.calls[0][1].project).toBe("File");
    svc.validateWorkflow.mockClear();
    await run("validate", "--config", cfg);
    expect(svc.validateWorkflow).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("bounds the 404 details to a short excerpt", async () => {
    svc.validateWorkflow.mockRejectedValue(new ApiError("n".repeat(3000), 404));
    const cfg = file("f.yaml", "a");
    await run("validate", "--config", cfg, "--project", "P");
    expect(err).toContain("too old to support validation");
    expect(err.length).toBeLessThan(1500);
    expect(process.exitCode).toBe(1);
  });

  it("prints a hint on 404 and exits 1", async () => {
    svc.validateWorkflow.mockRejectedValue(new ApiError("nf", 404));
    const cfg = file("f.yaml", "a");
    await run("validate", "--config", cfg, "--project", "P");
    expect(err).toContain("too old to support validation");
    expect(err).toContain("nf");
    expect(process.exitCode).toBe(1);
  });
});

describe("workflows create/update", () => {
  it("create text mode starts with the unchanged success line", async () => {
    svc.createWorkflow.mockResolvedValue({
      message: "Workflow created",
      warnings: [{ message: "w1" }],
    });
    await run("create", "--data", '{"name":"n"}');
    const lines = out.split("\n");
    expect(lines[0]).toContain("✓ Workflow created");
    expect(out).toContain("WARNING w1");
  });

  it("create --format json prints only the SDK result as JSON", async () => {
    svc.createWorkflow.mockResolvedValue({ message: "ok", id: "1" });
    await run("create", "--data", '{"name":"n"}', "--format", "json");
    expect(JSON.parse(out)).toEqual({ message: "ok", id: "1" });
    expect(oraMock).not.toHaveBeenCalled();
  });

  it("update prints a rejection report on stderr and exits 1", async () => {
    svc.updateWorkflow.mockRejectedValue(
      new ContractValidationError("bad", { errors: [{ message: "boom" }] }),
    );
    await run("update", "w1", "--data", '{"name":"n"}');
    expect(err).toContain("ERROR boom");
    expect(process.exitCode).toBe(1);
  });

  it("update --format xml is a usage error", async () => {
    await run("update", "w1", "--data", "{}", "--format", "xml");
    expect(svc.updateWorkflow).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
});

describe("workflows --format json", () => {
  const commands = [
    ["validate", "validateWorkflow", ["--config", "CFG", "--project", "P"]],
    ["create", "createWorkflow", ["--data", '{"name":"n"}']],
    ["update", "updateWorkflow", ["w1", "--data", '{"name":"n"}']],
  ] as const;

  it.each(commands)("%s opts into noninteractive sign-in without a JSON error envelope", async (cmd, fn, args) => {
    svc[fn].mockResolvedValue({});
    const cfg = file("f.yaml", "a");
    await run(cmd, ...args.map((a) => (a === "CFG" ? cfg : a)), "--format", "json");
    expect(getSdkClient).toHaveBeenCalledWith({ nonInteractive: true });
  });

  it.each(commands)("%s rejection prints JSON report on stdout, empty stderr, exit 1", async (cmd, fn, args) => {
    svc[fn].mockRejectedValue(
      new ContractValidationError("bad", { errors: [{ message: "boom" }] }),
    );
    const cfg = file("f.yaml", "a");
    await run(cmd, ...args.map((a) => (a === "CFG" ? cfg : a)), "--format", "json");
    expect(JSON.parse(out).errors[0].message).toBe("boom");
    expect(err).toBe("");
    expect(process.exitCode).toBe(1);
  });
});
