/**
 * A native Gemini chat through `codemie analytics --include-external` as a process: discovery, parse,
 * synthesis and the report, in a private CODEMIE_HOME and user home. The chat is the shape the Gemini CLI
 * writes (a ConversationRecord), so this guards the wiring between discovery and synthesis, which the
 * unit tests of the synthesis alone cannot.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import type { ReportPayload } from '../../src/cli/commands/analytics/report/types.js';
import { costForUsage } from '../../src/utils/cost-calculator.js';
import { lookupPrice } from '../../src/utils/pricing.js';
import { describeRun, expectExit, realDir, runIsolatedCli } from '../helpers/isolated-cli.js';

const TEST_TIMEOUT_MS = 60_000;

const PROJECT_HASH = 'qahash0000000000000000000000000000000000000000000000000000000000';
const CHAT_FILE = 'session-2026-10-29T10-00-qa000001.json';

const chat = {
  sessionId: '33333333-0000-4000-8000-000000000001',
  projectHash: PROJECT_HASH,
  startTime: '2026-10-29T10:00:00.000Z',
  lastUpdated: '2026-10-29T10:01:10.000Z',
  messages: [
    { id: 'm1', timestamp: '2026-10-29T10:00:00.000Z', type: 'user', content: 'QA-BUG4 first prompt' },
    {
      id: 'm2', timestamp: '2026-10-29T10:00:20.000Z', type: 'gemini', content: 'First answer', model: 'gemini-2.5-pro',
      tokens: { input: 120, output: 30, cached: 0, thoughts: 5, tool: 0, total: 155 },
    },
    { id: 'm3', timestamp: '2026-10-29T10:00:40.000Z', type: 'user', content: 'QA-BUG4 second prompt' },
    {
      id: 'm4', timestamp: '2026-10-29T10:01:10.000Z', type: 'gemini', content: 'Second answer', model: 'gemini-2.5-flash',
      tokens: { input: 200, output: 40, cached: 100, thoughts: 0, tool: 0, total: 340 },
    },
  ],
};

let sandbox: string;
let report: ReportPayload;

describe('a native Gemini chat through codemie analytics --include-external', () => {
  beforeAll(() => {
    if (!existsSync(resolve('./dist/cli/index.js'))) {
      throw new Error('dist not found: run `npm run build` before the cli integration tests.');
    }
    sandbox = realDir(mkdtempSync(join(tmpdir(), 'codemie-analytics-gemini-')));
    const codemieHome = realDir(join(sandbox, 'codemie-home'));
    const userHome = realDir(join(sandbox, 'user-home'));
    const project = realDir(join(sandbox, 'project'));
    const geminiHome = join(userHome, '.gemini');
    const chatsDir = join(geminiHome, 'tmp', PROJECT_HASH, 'chats');
    mkdirSync(chatsDir, { recursive: true });
    writeFileSync(join(chatsDir, CHAT_FILE), JSON.stringify(chat));
    const outFile = join(sandbox, 'report.json');

    // The helper does not strip GEMINI_*, so GEMINI_HOME names this sandbox rather than the developer's own.
    const result = runIsolatedCli(
      { codemieHome, userHome },
      ['analytics', '--include-external', 'always', '--agent', 'gemini', '--export', 'json', '-o', outFile],
      { cwd: project, env: { GEMINI_HOME: geminiHome }, timeoutMs: 45_000 }
    );

    expectExit(result, 0);
    expect(existsSync(outFile), describeRun(result)).toBe(true);
    report = JSON.parse(readFileSync(outFile, 'utf-8')) as ReportPayload;
  }, TEST_TIMEOUT_MS);

  afterAll(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  // @case gemini_native_report_TC_001
  it('reports the real turns, models and title of the chat', () => {
    expect(report.sessions).toHaveLength(1);
    const [session] = report.sessions;

    expect(session.turns).toBe(2);
    expect(session.models).toHaveLength(2);
    expect(session.models).toEqual(expect.arrayContaining(['gemini-2.5-pro', 'gemini-2.5-flash']));
    expect(session.title).toBe('QA-BUG4 first prompt');
    expect(report.meta.totals.turns).toBe(2);
  }, TEST_TIMEOUT_MS);

  // @case gemini_native_report_TC_002
  it('reports a chat CodeMie did not launch, with no project or branch and the span of its messages', () => {
    const [session] = report.sessions;

    expect(session.provider).toBe('native-external');
    expect(session.project).toBe('Unknown');
    expect(session.branch).toBe('Unknown');
    expect(session.startTime).toBe(Date.parse('2026-10-29T10:00:00.000Z'));
    expect(session.durationMs).toBe(70_000);
  }, TEST_TIMEOUT_MS);

  // @case gemini_native_report_TC_003
  it('keeps the tokens and per-model cost of the chat as they were', () => {
    const [session] = report.sessions;

    expect(session.tokens).toMatchObject({ input: 320, output: 70, cacheRead: 100, total: 495 });
    const byModel = Object.fromEntries(session.perModelCost.map((cost) => [cost.model, cost]));
    expect(byModel['gemini-2.5-pro'].tokens).toMatchObject({ input: 120, output: 30, cacheRead: 0, total: 155 });
    expect(byModel['gemini-2.5-flash'].tokens).toMatchObject({ input: 200, output: 40, cacheRead: 100, total: 340 });

    // Each model is charged its own rates for its own tokens. Derived from the price table rather than a
    // literal, so a price refresh moves both sides, while swapped costs between the models still fail.
    for (const cost of session.perModelCost) {
      const price = lookupPrice(cost.model);
      expect(price, `no price for ${cost.model}`).not.toBeNull();
      expect(cost.costUSD).toBeGreaterThan(0);
      expect(cost.costUSD).toBeCloseTo(costForUsage(cost.tokens, price!), 10);
    }

    const priced = session.perModelCost.reduce((sum, cost) => sum + cost.costUSD, 0);
    expect(session.costUSD).toBeGreaterThan(0);
    expect(session.costUSD).toBeCloseTo(priced, 10);
  }, TEST_TIMEOUT_MS);
});
