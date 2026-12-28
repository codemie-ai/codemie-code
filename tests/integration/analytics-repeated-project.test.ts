/**
 * `codemie analytics otel --project <a> --project <b>` as a process: the repeated flags travel through
 * commander, the filter and the aggregator to the exported JSON report. The matcher, the label and the
 * collector are unit-tested apart; this guards the wiring between them and the written report.
 *
 * Project patterns match by exact path, basename or partial path (case-insensitive), so a pattern such
 * as `/b` also selects a session under `/a/b`; each row below lists the sessions it must select.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import type { ReportPayload } from '../../src/cli/commands/analytics/report/types.js';
import { describeRun, expectExit, realDir, runIsolatedCli } from '../helpers/isolated-cli.js';

const TEST_TIMEOUT_MS = 60_000;

interface FixtureSession {
  id: string;
  cwd: string;
  costUSD: number;
}

// Each session carries a distinct cost so a row's totals identify exactly which sessions were counted.
const SESSIONS: Record<'a' | 'b' | 'c' | 'ab', FixtureSession> = {
  a: { id: 'aaaaaaaa-0000-4000-8000-000000000001', cwd: '/a', costUSD: 0.01 },
  b: { id: 'bbbbbbbb-0000-4000-8000-000000000002', cwd: '/b', costUSD: 0.02 },
  c: { id: 'cccccccc-0000-4000-8000-000000000003', cwd: '/c', costUSD: 0.04 },
  ab: { id: 'abababab-0000-4000-8000-000000000004', cwd: '/a/b', costUSD: 0.08 },
};

function eventsFor(session: FixtureSession, index: number): string[] {
  const minute = String(index).padStart(2, '0');
  const attrsBase = { 'session.id': session.id, 'prompt.id': `P${index}`, 'user.email': 'dev@example.com' };
  const resource = { 'service.name': 'claude-code' };
  return [
    {
      _type: 'log',
      ts: `2026-06-19T10:${minute}:00.000Z`,
      scope: 'claude-code-otel-plugin',
      name: 'claude-code-otel-plugin',
      attrs: { event_type: 'claude.session.start', session_id: session.id, cwd: session.cwd, git_branch: 'main' },
      resource: { 'service.name': 'claude-code-otel-plugin', 'user.id': 'dev' },
    },
    {
      _type: 'log',
      ts: `2026-06-19T10:${minute}:01.000Z`,
      scope: 'com.anthropic.claude_code',
      name: 'user_prompt',
      attrs: { 'event.name': 'user_prompt', ...attrsBase, prompt: `prompt ${index}`, prompt_length: 8 },
      resource,
    },
    {
      _type: 'log',
      ts: `2026-06-19T10:${minute}:05.000Z`,
      scope: 'com.anthropic.claude_code',
      name: 'api_request',
      attrs: {
        'event.name': 'api_request',
        ...attrsBase,
        model: 'claude-opus-4-8',
        query_source: 'repl_main_thread',
        input_tokens: 1000,
        output_tokens: 500,
        cache_read_tokens: 0,
        cache_creation_tokens: 0,
        cost_usd: session.costUSD,
      },
      resource,
    },
  ].map((event) => JSON.stringify(event));
}

interface Row {
  projects: string[];
  label: string;
  expected: Array<keyof typeof SESSIONS>;
}

const ROWS: Row[] = [
  // `/b` is also a partial match of `/a/b`: the overlapping session is selected by both patterns and counted once.
  { projects: ['/a', '/b'], label: '/a, /b', expected: ['a', 'b', 'ab'] },
  { projects: ['/a', '/a/b'], label: '/a, /a/b', expected: ['a', 'ab'] },
  { projects: ['/b', '/a'], label: '/b, /a', expected: ['a', 'b', 'ab'] },
];

let sandbox: string;
let codemieHome: string;
let userHome: string;
let workDir: string;
let eventsFile: string;

describe('codemie analytics otel with a repeated --project', () => {
  beforeAll(() => {
    if (!existsSync(resolve('./dist/cli/index.js'))) {
      throw new Error('dist not found: run `npm run build` before the cli integration tests.');
    }
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-analytics-project-')));
    codemieHome = realDir(join(sandbox, 'codemie-home'));
    userHome = realDir(join(sandbox, 'user-home'));
    workDir = realDir(join(sandbox, 'work'));
    eventsFile = join(sandbox, 'otel-events.jsonl');
    const lines = Object.values(SESSIONS).flatMap((session, index) => eventsFor(session, index));
    writeFileSync(eventsFile, `${lines.join('\n')}\n`);
  });

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  describe.each(ROWS)('--project $projects', ({ projects, label, expected }) => {
    let report: ReportPayload;

    beforeAll(() => {
      const outFile = join(sandbox, `report-${projects.map((p) => p.replace(/\W/g, '_')).join('-')}.json`);
      const projectArgs = projects.flatMap((project) => ['--project', project]);
      const result = runIsolatedCli(
        { codemieHome, userHome },
        ['analytics', 'otel', '--file', eventsFile, ...projectArgs, '--export', 'json', '-o', outFile],
        { cwd: workDir, timeoutMs: 45_000 }
      );
      expectExit(result, 0);
      expect(existsSync(outFile), describeRun(result)).toBe(true);
      report = JSON.parse(readFileSync(outFile, 'utf-8')) as ReportPayload;
    }, TEST_TIMEOUT_MS);

    // @case analytics-repeated-project-option_TC_001
    it('reports the sessions of either folder once, none of the others, and labels the filter in input order', () => {
      const expectedIds = expected.map((key) => SESSIONS[key].id).sort();
      const reportedIds = report.sessions.map((session) => session.sessionId).sort();
      expect(reportedIds).toEqual(expectedIds);
      expect(reportedIds).not.toContain(SESSIONS.c.id);

      expect(report.meta.totals.sessions).toBe(expected.length);
      const expectedCost = expected.reduce((sum, key) => sum + SESSIONS[key].costUSD, 0);
      expect(report.meta.totals.totalCostUSD).toBeCloseTo(expectedCost, 6);

      expect(report.meta.projectFilter).toBe(label);
    }, TEST_TIMEOUT_MS);
  });
});
