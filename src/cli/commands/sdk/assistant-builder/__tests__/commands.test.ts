import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import { Command } from "commander";
import { registerBuilderCommands } from "../commands.js";

describe("registerBuilderCommands option parsing", () => {
  it("parses --assistant-version on test even when the root program defines .version()", async () => {
    const root = new Command().name("codemie").version("0.0.0").exitOverride();
    const sdk = new Command("assistants");
    registerBuilderCommands(sdk);
    const test = sdk.commands.find((c) => c.name() === "test");
    const action = vi.fn();
    test?.action(action);
    root.addCommand(sdk);

    await root.parseAsync(
      ["assistants", "test", "abc", "--scenarios", "s.json", "--out", "o", "--assistant-version", "3"],
      { from: "user" },
    );

    expect(action).toHaveBeenCalledTimes(1);
    expect(action.mock.calls[0][1]).toMatchObject({ assistantVersion: 3 });
  });
});

describe("assistants report --page-data", () => {
  async function runReport(args: string[]): Promise<void> {
    const root = new Command().name("codemie").exitOverride();
    const sdk = new Command("assistants");
    registerBuilderCommands(sdk);
    root.addCommand(sdk);
    await root.parseAsync(["assistants", "report", ...args], { from: "user" });
  }

  it("writes builder-results.json into a new folder and leaves report.html unchanged", async () => {
    const ws = await mkdtemp(join(tmpdir(), "builder-report-"));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const dir = join(ws, "iterations", "v1");
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "scenarios.json"),
        JSON.stringify({ scenarios: [{ id: "s1", title: "Scenario one", turns: ["hi"], checks: [{ id: "c1", text: "asks" }] }] }),
      );
      await writeFile(
        join(dir, "grading.json"),
        JSON.stringify({ checks: [{ scenario_id: "s1", check_id: "c1", verdict: "pass", reason: "fine" }], observations: [] }),
      );

      await runReport([ws, "--name", "X"]);
      const before = await readFile(join(dir, "report.html"));
      await expect(access(join(ws, "final-report"))).rejects.toThrow();

      const dataDir = join(ws, "final-report", "data");
      await runReport([ws, "--name", "X", "--page-data", dataDir]);
      const page = JSON.parse(await readFile(join(dataDir, "builder-results.json"), "utf-8")) as { assistant_name: string };
      expect(page.assistant_name).toBe("X");
      expect((await readFile(join(dir, "report.html"))).equals(before)).toBe(true);
    } finally {
      log.mockRestore();
      await rm(ws, { recursive: true, force: true });
    }
  });

  it("refuses a --page-data folder outside the workspace and writes nothing there", async () => {
    const root = await mkdtemp(join(tmpdir(), "builder-report-"));
    const ws = join(root, "ws");
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const exit = vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }) as never);
    try {
      const dir = join(ws, "iterations", "v1");
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "scenarios.json"),
        JSON.stringify({ scenarios: [{ id: "s1", title: "Scenario one", turns: ["hi"], checks: [{ id: "c1", text: "asks" }] }] }),
      );
      const outside = join(ws, "..", "outside");
      await expect(runReport([ws, "--page-data", outside])).rejects.toThrow("exit");
      expect(exit).toHaveBeenCalledWith(1);
      await expect(access(outside)).rejects.toThrow();
      await expect(access(join(dir, "report.html"))).rejects.toThrow();
    } finally {
      exit.mockRestore();
      errors.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  });
});
