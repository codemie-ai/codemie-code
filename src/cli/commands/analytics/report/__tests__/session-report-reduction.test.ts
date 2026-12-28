/**
 * EPMCDME-19195: the automatic session-exit report is reduced when prompt reduction is on.
 * Runs the real SessionsSource, cost enricher, aggregator, payload builder, reduction and writer.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigLoader } from '../../../../../utils/config.js';
import { runAnalytics } from '../../index.js';
import { SessionsSource } from '../../sources/sessions-source.js';
import { generateSessionReport } from '../session-report.js';
import type { ReportPayload, ReportSessionRecord } from '../types.js';

vi.mock('../../native-loader.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../native-loader.js')>()),
  loadNativeSessions: vi.fn().mockResolvedValue([]),
}));

const SESSION_ID = 'exit-reduction';
const PROMPT = '/commit EPMCDME-1234 push the Acme Bank payroll export';
const BRANCH = 'feature/EPMCDME-1234-acme';

let root: string;
let codemieHome: string;
let copilotHome: string;
let project: string;
let elsewhere: string;
let eventsFile: string;
let savedEnv: Record<'CODEMIE_HOME' | 'COPILOT_HOME', string | undefined>;
let savedIsTTY: boolean | undefined;

/** A tracked copilot-cli session with tokens, so it is not dropped from the report. */
function seedSession(startMs: number): void {
  const nativeDir = join(copilotHome, 'session-state', SESSION_ID);
  mkdirSync(nativeDir, { recursive: true });
  const at = (ms: number) => new Date(startMs + ms).toISOString();
  eventsFile = join(nativeDir, 'events.jsonl');
  writeFileSync(eventsFile, [
    { type: 'session.start', timestamp: at(0), data: { sessionId: SESSION_ID, copilotVersion: '1.0.103', startTime: at(0), context: { cwd: project, gitRoot: project, branch: BRANCH } } },
    { type: 'user.message', timestamp: at(1000), data: { text: 'hi' } },
    { type: 'assistant.message', timestamp: at(2000), data: { model: 'gpt-5.4', outputTokens: 25 } },
    { type: 'session.shutdown', timestamp: at(60_000), data: { shutdownType: 'routine', totalPremiumRequests: 1, modelMetrics: { 'gpt-5.4': { requests: { count: 1, cost: 1 }, usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 200, cacheWriteTokens: 0 } } } } },
  ].map((e) => JSON.stringify(e)).join('\n') + '\n');

  const sessions = join(codemieHome, 'sessions');
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(sessions, `completed_${SESSION_ID}.json`), JSON.stringify({
    sessionId: SESSION_ID, agentName: 'copilot-cli', provider: 'ai-run-sso', project: 'p', workingDirectory: project,
    startTime: startMs, endTime: startMs + 60_000, status: 'completed',
    correlation: { status: 'matched', agentSessionId: SESSION_ID, agentSessionFile: eventsFile, retryCount: 0 },
  }));
  writeFileSync(join(sessions, `completed_${SESSION_ID}_metrics.jsonl`), JSON.stringify({
    recordId: `${SESSION_ID}-turn-0`, sessionId: SESSION_ID, agentSessionId: SESSION_ID, timestamp: startMs + 2000,
    gitBranch: BRANCH, userPrompts: [{ count: 1, text: PROMPT }],
    tools: {}, models: ['gpt-5.4'], syncStatus: 'synced', syncAttempts: 0,
  }) + '\n');
}

/** Turns reduction on in the config file held by `configDir`. */
function turnReductionOn(configDir: string): void {
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, 'codemie-cli.config.json'), JSON.stringify({ analytics: { promptReduction: true } }));
}

function firstSession(file: string): ReportSessionRecord {
  return (JSON.parse(readFileSync(file, 'utf-8')) as ReportPayload).sessions[0];
}

async function exitReport(): Promise<ReportSessionRecord> {
  const out = join(root, 'exit.json');
  await generateSessionReport({ sessionId: SESSION_ID, outputPath: out });
  return firstSession(out);
}

async function expectReducedLikeExport(session: ReportSessionRecord): Promise<void> {
  expect(session.title).toMatch(/^\/commit EPMCDME-1234 · /);
  expect(session.title).not.toContain('Acme');
  expect(session.branch).toBe('EPMCDME-1234');
  expect(session.project).toBe('acme-bank-payroll');
  expect(session.agentSessionFile).toBeUndefined();

  const written = readFileSync(join(root, 'exit.json'), 'utf-8');
  for (const raw of [PROMPT, 'Acme', JSON.stringify(project).slice(1, -1), BRANCH]) {
    expect(written).not.toContain(raw);
  }

  const out = join(root, 'export.json');
  await runAnalytics({ session: SESSION_ID, export: 'json', output: out }, new SessionsSource());
  const exported = firstSession(out);
  for (const field of ['title', 'project', 'branch', 'agentSessionFile'] as const) {
    expect(exported[field]).toBe(session[field]);
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'exit-report-reduction-'));
  codemieHome = join(root, 'codemie-home');
  copilotHome = join(root, 'copilot-home');
  project = join(root, 'acme-bank-payroll');
  elsewhere = join(root, 'elsewhere');
  for (const dir of [codemieHome, copilotHome, join(project, '.git'), join(elsewhere, '.git')]) {
    mkdirSync(dir, { recursive: true });
  }
  savedEnv = { CODEMIE_HOME: process.env.CODEMIE_HOME, COPILOT_HOME: process.env.COPILOT_HOME };
  process.env.CODEMIE_HOME = codemieHome;
  process.env.COPILOT_HOME = copilotHome;
  savedIsTTY = process.stdout.isTTY;
  process.stdout.isTTY = false;
  vi.spyOn(process, 'cwd').mockReturnValue(elsewhere);
  vi.spyOn(ConfigLoader, 'loadMultiProviderConfig').mockResolvedValue({ userEmail: 'dev@example.com' } as never);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  seedSession(Date.now() - 3_600_000);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.stdout.isTTY = savedIsTTY as boolean;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('session-exit report under prompt reduction', () => {
  it('is reduced like the export when the global setting is on', async () => {
    turnReductionOn(codemieHome);

    await expectReducedLikeExport(await exitReport());
  });

  it("is reduced like the export when only the session's project is on", async () => {
    turnReductionOn(join(project, '.codemie'));

    await expectReducedLikeExport(await exitReport());
  });

  it("stays raw when only the current directory's project is on", async () => {
    turnReductionOn(join(elsewhere, '.codemie'));

    const session = await exitReport();

    expect(session.title).toBe(PROMPT);
    expect(session.project).toBe(project);
    expect(session.branch).toBe(BRANCH);
    expect(session.agentSessionFile).toBe(eventsFile);
  });
});
