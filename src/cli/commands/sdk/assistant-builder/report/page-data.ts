import { bestVersion, normalizeVerdict, scoreRounds, type PageVerdict } from "./compare.js";
import { checkKey, type IterationData } from "./workspace.js";

/**
 * Results-only projection of a builder workspace for the shareable page.
 * Every field is copied explicitly: nothing from turns, results, grading reasons
 * or observations may reach this shape.
 */
export interface BuilderResultsPage {
  assistant_name: string;
  latest_version: number;
  best_version: number | null;
  scenarios_version: number;
  rounds: { version: number; passed: number; total: number; graded: boolean }[];
  scenarios: {
    id: string;
    title: string;
    checks: { id: string; text: string; verdict: PageVerdict }[];
  }[];
  changes: { version: number; lines: string[] }[];
}

/** The change.md heading whose bullets are published; improver.md owns the format. */
export const CHANGES_HEADING = "## Changes";

/** A level-2 heading (`##`, not `###`), indentation allowed. */
const LEVEL_TWO_HEADING = /^\s*##(?!#)/;
/** A `- ` or `* ` bullet, indentation allowed. */
const BULLET = /^\s*[-*] /;

/**
 * Bullet lines (`- ` or `* `) under `## Changes`, up to the next level-2 heading.
 * `###` sub-headings stay inside the section; lines are returned trimmed.
 */
export function parseChangeLines(change: string | null): string[] {
  if (!change) return [];
  const lines: string[] = [];
  let inside = false;
  for (const raw of change.split(/\r?\n/)) {
    if (LEVEL_TWO_HEADING.test(raw)) {
      inside = raw.trim() === CHANGES_HEADING;
      continue;
    }
    if (inside && BULLET.test(raw)) lines.push(raw.trim());
  }
  return lines;
}

/**
 * Project a builder workspace onto the results-only shape the shareable page publishes.
 *
 * Scenario checks and their verdicts come from `best_version`, or from the latest iteration when no round
 * was graded. Change notes of versions above that `scenarios_version` are left out, so a rolled-back change
 * never appears. Nothing from turns, answers, tool calls, grading reasons or observations is copied.
 *
 * @param assistantName - Name shown on the page
 * @param iterations - The workspace rounds in version order; must be non-empty (as `loadWorkspace` guarantees)
 * @returns The page data written to `builder-results.json`
 */
export function buildPageData(assistantName: string, iterations: IterationData[]): BuilderResultsPage {
  const scores = scoreRounds(iterations);
  const latest = iterations[iterations.length - 1];
  const best = bestVersion(scores);
  const scenariosVersion = best ?? latest.version;
  const source = iterations.find((i) => i.version === scenariosVersion) ?? latest;

  const scenarios = (source.scenarios?.scenarios ?? []).map((scenario) => ({
    id: scenario.id,
    title: scenario.title,
    checks: scenario.checks.map((check) => ({
      id: check.id,
      text: check.text,
      verdict: normalizeVerdict(source.verdicts?.get(checkKey(scenario.id, check.id))?.verdict),
    })),
  }));

  const changes = iterations
    .filter((i) => i.version <= scenariosVersion)
    .map((i) => ({ version: i.version, lines: parseChangeLines(i.change) }))
    .filter((c) => c.lines.length > 0);

  return {
    assistant_name: assistantName,
    latest_version: latest.version,
    best_version: best,
    scenarios_version: scenariosVersion,
    rounds: scores.map((r) => ({ version: r.version, passed: r.passed, total: r.total, graded: r.graded })),
    scenarios,
    changes,
  };
}
