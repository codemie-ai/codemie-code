import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { buildPageData, parseChangeLines } from "../report/page-data.js";
import { normalizeVerdict } from "../report/compare.js";
import { checkKey, loadWorkspace, type IterationData } from "../report/workspace.js";
import type { CheckVerdict, ScenarioResult } from "../types.js";

const ANSWER = "SECRET-ANSWER-TEXT";
const TOOL_INPUT = "SECRET-TOOL-INPUT";
const TOOL_OUTPUT = "SECRET-TOOL-OUTPUT";
const TURN = "SECRET-TURN-MESSAGE";
const REASON = "SECRET-GRADING-REASON";
const OBSERVATION = "SECRET-OBSERVATION";
const RECOMMENDATION = "SECRET-RECOMMENDATION";

function iteration(
  version: number,
  verdicts: CheckVerdict[] | null,
  options: { change?: string | null; confirm?: CheckVerdict[] | null; noScenarios?: boolean } = {},
): IterationData {
  const result: ScenarioResult = {
    scenario_id: "s1",
    status: "ok",
    turns: [{ user: TURN, assistant: ANSWER, tool_calls: [{ name: "create_issue", input: TOOL_INPUT, output_excerpt: TOOL_OUTPUT, error: false }], tokens: 3, latency_ms: 9 }],
    agent_error: null,
    tool_errors: [],
    raw_thoughts_file: "raw/s1.json",
  };
  const toMap = (list: CheckVerdict[]): Map<string, CheckVerdict> =>
    new Map(list.map((x) => [checkKey(x.scenario_id, x.check_id), x]));
  return {
    version,
    dir: `/w/v${version}`,
    scenarios: options.noScenarios
      ? null
      : { scenarios: [{ id: "s1", title: "Scenario one", turns: [TURN], checks: [{ id: "c1", text: "asks" }, { id: "c2", text: "files" }] }] },
    results: new Map([["s1", result]]),
    verdicts: verdicts ? toMap(verdicts) : null,
    observations: [OBSERVATION],
    change: options.change ?? null,
    confirm: options.confirm ? toMap(options.confirm) : null,
  };
}

const pass = (c: string): CheckVerdict => ({ scenario_id: "s1", check_id: c, verdict: "pass", reason: REASON });
const fail = (c: string): CheckVerdict => ({ scenario_id: "s1", check_id: c, verdict: "fail", reason: REASON });

describe("buildPageData", () => {
  it("carries only the allowlisted fields", () => {
    const page = buildPageData("X", [
      iteration(1, [pass("c1"), fail("c2")]),
      iteration(2, [pass("c1"), pass("c2")], {
        change: `## Changes\n- clarified filing — targets s1/c2\n## Recommendations (not applied)\n- ${RECOMMENDATION}`,
      }),
    ]);
    expect(Object.keys(page).sort()).toEqual(
      ["assistant_name", "best_version", "changes", "latest_version", "rounds", "scenarios", "scenarios_version"].sort(),
    );
    for (const scenario of page.scenarios) {
      expect(Object.keys(scenario).sort()).toEqual(["checks", "id", "title"]);
      for (const check of scenario.checks) expect(Object.keys(check).sort()).toEqual(["id", "text", "verdict"]);
    }
    for (const round of page.rounds) expect(Object.keys(round).sort()).toEqual(["graded", "passed", "total", "version"]);
    const json = JSON.stringify(page);
    for (const secret of [ANSWER, TOOL_INPUT, TOOL_OUTPUT, TURN, REASON, OBSERVATION, RECOMMENDATION]) {
      expect(json).not.toContain(secret);
    }
    expect(page.changes).toEqual([{ version: 2, lines: ["- clarified filing — targets s1/c2"] }]);
  });

  it("takes checks from the best version after a rollback and drops later change notes", () => {
    const page = buildPageData("X", [
      iteration(1, [pass("c1"), pass("c2")]),
      iteration(2, [pass("c1"), fail("c2")], { change: "## Changes\n- narrowed scope — targets a/b" }),
    ]);
    expect(page.latest_version).toBe(2);
    expect(page.best_version).toBe(1);
    expect(page.scenarios_version).toBe(1);
    expect(page.scenarios[0].checks.map((c) => c.verdict)).toEqual(["pass", "pass"]);
    expect(page.changes.some((c) => c.version === 2)).toBe(false);
    expect(page.rounds).toEqual([
      { version: 1, passed: 2, total: 2, graded: true },
      { version: 2, passed: 1, total: 2, graded: true },
    ]);
  });

  it("marks every check not_graded when no round was graded", () => {
    const page = buildPageData("X", [iteration(1, null)]);
    expect(page.best_version).toBeNull();
    expect(page.scenarios_version).toBe(1);
    expect(page.scenarios[0].checks.every((c) => c.verdict === "not_graded")).toBe(true);

    const empty = buildPageData("X", [iteration(1, null, { noScenarios: true })]);
    expect(empty.scenarios).toEqual([]);
  });

  it("maps an unknown grader verdict to not_graded", () => {
    const maybe = { ...pass("c1"), verdict: "maybe" } as unknown as CheckVerdict;
    const page = buildPageData("X", [iteration(1, [maybe, pass("c2")])]);
    expect(page.scenarios[0].checks[0].verdict).toBe("not_graded");
  });

  it("shows fail for a check that passed but failed on the confirmation run", async () => {
    const ws = await mkdtemp(join(tmpdir(), "page-data-"));
    try {
      const dir = join(ws, "iterations", "v1");
      await mkdir(join(dir, "confirm"), { recursive: true });
      await writeFile(join(dir, "scenarios.json"), JSON.stringify(iteration(1, null).scenarios));
      await writeFile(join(dir, "grading.json"), JSON.stringify({ checks: [pass("c1"), pass("c2")], observations: [] }));
      await writeFile(join(dir, "confirm", "grading.json"), JSON.stringify({ checks: [fail("c1"), pass("c2")], observations: [] }));
      const page = buildPageData("X", await loadWorkspace(ws));
      expect(page.scenarios[0].checks.map((c) => c.verdict)).toEqual(["fail", "pass"]);
    } finally {
      await rm(ws, { recursive: true, force: true });
    }
  });
});

describe("normalizeVerdict", () => {
  it("keeps the four verdicts and maps the rest to not_graded", () => {
    expect(normalizeVerdict("blocked")).toBe("blocked");
    expect(normalizeVerdict("pass")).toBe("pass");
    expect(normalizeVerdict("fail")).toBe("fail");
    expect(normalizeVerdict("error")).toBe("error");
    expect(normalizeVerdict("maybe")).toBe("not_graded");
    expect(normalizeVerdict(null)).toBe("not_graded");
    expect(normalizeVerdict(undefined)).toBe("not_graded");
  });
});

describe("parseChangeLines", () => {
  it("takes only the bullets under ## Changes", () => {
    expect(parseChangeLines("## Changes\n- a\n## Recommendations (not applied)\n- r")).toEqual(["- a"]);
    expect(
      parseChangeLines("## Expectation changes\n- e1\n## Changes\n- a\nnot a bullet\n- b\n## Expectation changes\n- e2"),
    ).toEqual(["- a", "- b"]);
    expect(parseChangeLines(null)).toEqual([]);
    expect(parseChangeLines("Tightened tone")).toEqual([]);
  });

  it("keeps the section open across ### sub-headings and accepts * bullets and indented headings", () => {
    expect(parseChangeLines("## Changes\n- a\n### Detail\n* b\n  - c\n  ## Recommendations (not applied)\n- r")).toEqual([
      "- a",
      "* b",
      "- c",
    ]);
    expect(parseChangeLines("  ## Changes\n- a")).toEqual(["- a"]);
  });
});
