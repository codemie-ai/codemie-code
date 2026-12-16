import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { logger } from '@/utils/logger.js';
import { createStatus, readStatus, writeStatus } from '../session-status.js';
import { readSessionState, updateSessionState } from '@/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.state.js';
import { appendSpool } from '../spool-io.js';

import {
  COPILOT_CLI_OTLP_AGENT,
  MAX_WAIT_MS,
  POLL_INTERVAL_MS,
  enrichSessionUsage,
  repeatedRunEnd,
  resetScheduledForTests,
  scheduleCopilotUsageEnrichment,
} from '../copilot-usage-enrichment.js';

const SID = 'c73ecba6-c21a-415d-b40f-cb0cdb416155';
const END_MS = 1792477566318;

// The lifecycle event the hook already built: carries every resolved identity/project field.
const sessionEnd = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'agent.session.end',
  session_id: SID,
  timestamp: new Date(END_MS).toISOString(),
  user_email: '',
  developer_name: 'dev@example.com',
  identity_source: 'git',
  codemie_project_name: 'github_copilot_analytics',
  codemie_cli_version: '0.15.9',
  git_branch: 'EPMCDME-16018',
  repo_remote: 'org/repo',
  story_id: 'EPMCDME-16018',
  story_source: 'branch',
  platform: 'copilot-cli',
  client_version: '',
  cwd: 'Projects/repo',
  schema_version: 2,
  event_id: 'hook-event-id',
  ...extra,
});

// Real session.shutdown of a Copilot 1.0.83 session (OpenAI convention: inputTokens = whole prompt).
const shutdownLine = (atMs: number): string =>
  JSON.stringify({
    type: 'session.shutdown',
    timestamp: new Date(atMs).toISOString(),
    data: {
      totalPremiumRequests: 1,
      modelMetrics: {
        'gpt-6-luna': {
          requests: { count: 2 },
          usage: { inputTokens: 58303, outputTokens: 67, cacheReadTokens: 29102, cacheWriteTokens: 29195, reasoningTokens: 0 },
        },
      },
    },
  });
const startLine = JSON.stringify({ type: 'session.start', timestamp: '2026-10-20T06:25:51.670Z', data: { startTime: '2026-10-20T06:25:51.670Z' } });

let dir: string;
let eventsFile: string;
const savedEnv = { home: process.env.CODEMIE_HOME, copilot: process.env.COPILOT_HOME, userHome: process.env.HOME, userProfile: process.env.USERPROFILE };

async function spooled(): Promise<Record<string, unknown>[]> {
  let text = '';
  try {
    text = await readFile(join(dir, 'codemie', 'proxy', 'otlp-spool', `${SID}.hooks.ndjson`), 'utf-8');
  } catch {
    return [];
  }
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(JSON.parse(l).hookEvent) as Record<string, unknown>);
}

/** A fake clock: every sleep advances time, so bounded loops finish instantly. */
function fakeClock() {
  let t = 0;
  const sleeps: number[] = [];
  return { sleeps, sleep: async (ms: number) => { sleeps.push(ms); t += ms; }, now: () => t };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cop-enrich-'));
  process.env.CODEMIE_HOME = join(dir, 'codemie');
  // The daemon reads the default root (never its own COPILOT_HOME), so point the home at the temp dir.
  delete process.env.COPILOT_HOME;
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  await mkdir(join(dir, '.copilot', 'session-state', SID), { recursive: true });
  eventsFile = join(dir, '.copilot', 'session-state', SID, 'events.jsonl');
  resetScheduledForTests();
  vi.mocked(logger.warn).mockClear();
});

afterEach(async () => {
  process.env.CODEMIE_HOME = savedEnv.home;
  process.env.COPILOT_HOME = savedEnv.copilot;
  process.env.HOME = savedEnv.userHome;
  process.env.USERPROFILE = savedEnv.userProfile;
  if (savedEnv.home === undefined) delete process.env.CODEMIE_HOME;
  if (savedEnv.copilot === undefined) delete process.env.COPILOT_HOME;
  if (savedEnv.userHome === undefined) delete process.env.HOME;
  if (savedEnv.userProfile === undefined) delete process.env.USERPROFILE;
  await rm(dir, { recursive: true, force: true });
});

describe('enrichSessionUsage', () => {
  it('emits a usage request per model and a summary once session.shutdown is there', async () => {
    await writeFile(eventsFile, `${startLine}\n${shutdownLine(END_MS + 1200)}\n`);
    const clock = fakeClock();

    expect(await enrichSessionUsage(sessionEnd(), clock.sleep, clock.now)).toBe('enriched');

    const events = await spooled();
    expect(events.map((e) => e.type)).toEqual(['agent.usage.request', 'agent.session.summary']);
    // 58303 prompt = 6 fresh + 29102 cache read + 29195 cache write; nothing dropped or doubled.
    expect(events[0]).toMatchObject({
      session_id: SID,
      model: 'gpt-6-luna',
      input_tokens: 6,
      output_tokens: 67,
      cache_read_tokens: 29102,
      cache_creation_5m_tokens: 29195,
    });
    expect(events[1]).toMatchObject({ is_final: true, primary_model: 'gpt-6-luna', started_at: '2026-10-20T06:25:51.670Z' });
  });

  it('carries the lifecycle event identity: same user, project, repo, branch and platform', async () => {
    await writeFile(eventsFile, `${startLine}\n${shutdownLine(END_MS + 1200)}\n`);
    const clock = fakeClock();
    await enrichSessionUsage(sessionEnd(), clock.sleep, clock.now);
    for (const e of await spooled()) {
      expect(e).toMatchObject({
        codemie_project_name: 'github_copilot_analytics',
        git_branch: 'EPMCDME-16018',
        repo_remote: 'org/repo',
        platform: 'copilot-cli',
        developer_name: 'dev@example.com',
      });
      expect(e.event_id).not.toBe('hook-event-id');
    }
  });

  it('reduces every row and the summary when the hook-built template is reduced', async () => {
    await writeFile(eventsFile, `${startLine}\n${shutdownLine(END_MS + 1200)}\n`);
    const clock = fakeClock();
    expect(await enrichSessionUsage(sessionEnd({ analytics_reduction: true }), clock.sleep, clock.now)).toBe('enriched');

    const events = await spooled();
    expect(events.map((e) => e.type)).toEqual(['agent.usage.request', 'agent.session.summary']);
    for (const e of events) {
      expect(e.analytics_reduction).toBe(true);
      expect(e).toMatchObject({ session_id: SID, platform: 'copilot-cli', codemie_project_name: 'github_copilot_analytics' });
      expect(e).not.toHaveProperty('developer_name', 'dev@example.com');
    }
    expect(events[0]).toMatchObject({ input_tokens: 6, output_tokens: 67 });
  });

  it('binds reduction in a status whose hooks were already scanned unstamped when the template is reduced', async () => {
    await writeFile(eventsFile, `${startLine}\n${shutdownLine(END_MS + 1200)}\n`);
    await writeStatus(SID, { ...createStatus(), reductionScanned: true });
    const clock = fakeClock();
    expect(await enrichSessionUsage(sessionEnd({ analytics_reduction: true }), clock.sleep, clock.now)).toBe('enriched');

    expect((await readStatus(SID))?.reduction).toBe(true);
  });

  it('reduces when the template has no flag but the session binding says reduced', async () => {
    await writeFile(eventsFile, `${startLine}\n${shutdownLine(END_MS + 1200)}\n`);
    await writeStatus(SID, { ...createStatus(), reduction: true });
    const clock = fakeClock();
    await enrichSessionUsage(sessionEnd(), clock.sleep, clock.now);
    for (const e of await spooled()) expect(e.analytics_reduction).toBe(true);
  });

  it('leaves rows unchanged when neither the template nor the session is reduced', async () => {
    await writeFile(eventsFile, `${startLine}\n${shutdownLine(END_MS + 1200)}\n`);
    const clock = fakeClock();
    await enrichSessionUsage(sessionEnd(), clock.sleep, clock.now);
    for (const e of await spooled()) {
      expect(e).not.toHaveProperty('analytics_reduction');
      expect(e.developer_name).toBe('dev@example.com');
    }
  });

  it('retries while session.shutdown is temporarily absent, then emits when it lands', async () => {
    await writeFile(eventsFile, `${startLine}\n`);
    let polls = 0;
    const sleep = async (ms: number): Promise<void> => {
      polls += 1;
      clock.sleeps.push(ms);
      if (polls === 3) await writeFile(eventsFile, `${startLine}\n${shutdownLine(END_MS + 1200)}\n`);
    };
    const clock = fakeClock();

    expect(await enrichSessionUsage(sessionEnd(), sleep, clock.now)).toBe('enriched');
    expect(polls).toBe(3);
    expect(clock.sleeps.every((ms) => ms === POLL_INTERVAL_MS)).toBe(true);
  });

  it('stops after the bounded wait when session.shutdown never appears', async () => {
    await writeFile(eventsFile, `${startLine}\n`);
    const clock = fakeClock();

    expect(await enrichSessionUsage(sessionEnd(), clock.sleep, clock.now)).toBe('timeout');

    expect(clock.sleeps.length).toBeLessThanOrEqual(Math.ceil(MAX_WAIT_MS / POLL_INTERVAL_MS) + 1);
    expect(await spooled()).toEqual([]);
  });

  it('ignores a shutdown older than the sessionEnd (resumed session) and times out', async () => {
    await writeFile(eventsFile, `${startLine}\n${shutdownLine(END_MS - 60_000)}\n`);
    const clock = fakeClock();
    expect(await enrichSessionUsage(sessionEnd(), clock.sleep, clock.now)).toBe('timeout');
    // The timeout fallback flushes usage rows only — never a final summary, which would need this shutdown.
    expect((await spooled()).every((e) => e['type'] === 'agent.usage.request')).toBe(true);
  });

  it('does not emit twice: a second run over the same session adds nothing', async () => {
    await writeFile(eventsFile, `${startLine}\n${shutdownLine(END_MS + 1200)}\n`);
    const clock = fakeClock();
    expect(await enrichSessionUsage(sessionEnd(), clock.sleep, clock.now)).toBe('enriched');
    expect(await enrichSessionUsage(sessionEnd(), clock.sleep, clock.now)).toBe('duplicate');
    expect((await spooled()).filter((e) => e.type === 'agent.usage.request')).toHaveLength(1);
  });

  it('uses stable event ids so a re-sent batch is deduplicated by the backend', async () => {
    await writeFile(eventsFile, `${startLine}\n${shutdownLine(END_MS + 1200)}\n`);
    const clock = fakeClock();
    await enrichSessionUsage(sessionEnd(), clock.sleep, clock.now);
    const first = (await spooled()).map((e) => e.event_id);
    await rm(join(dir, 'codemie'), { recursive: true, force: true });
    await enrichSessionUsage(sessionEnd(), clock.sleep, clock.now);
    expect((await spooled()).map((e) => e.event_id)).toEqual(first);
    expect(new Set(first).size).toBe(first.length);
  });

  it('attaches no price_meta, even for a priceable model: the hook stop pass and its summaries own it', async () => {
    const record = JSON.stringify({
      type: 'session.usage_record',
      timestamp: new Date(END_MS + 600).toISOString(),
      data: { usage: { model: 'claude-sonnet-4.5', apiCallId: 'api-1', inputTokens: 10, outputTokens: 2, initiator: 'user' } },
    });
    await writeFile(eventsFile, `${startLine}\n${record}\n${shutdownLine(END_MS + 1200)}\n`);
    const clock = fakeClock();
    expect(await enrichSessionUsage(sessionEnd(), clock.sleep, clock.now)).toBe('enriched');
    const events = await spooled();
    expect(events.map((e) => e.type)).toEqual(['agent.usage.request', 'agent.session.summary']);
    expect(events[0]).toMatchObject({ model: 'claude-sonnet-4-5' });
    expect(events.some((e) => 'price_meta' in e)).toBe(false);
  });

  describe('price_meta for a model the stop pass never saw', () => {
    const usageRecord = (model: string, id: string, atMs: number): string => JSON.stringify({
      type: 'session.usage_record',
      timestamp: new Date(atMs).toISOString(),
      data: { usage: { model, apiCallId: id, inputTokens: 10, outputTokens: 2, initiator: 'user' } },
    });
    const sessionLines = (): string => `${startLine}
${usageRecord('claude-sonnet-4.5', 'a1', END_MS + 400)}
`
      + `${usageRecord('gpt-5.2', 'a2', END_MS + 800)}
${shutdownLine(END_MS + 1200)}
`;
    const models = (meta: unknown): string[] => Object.keys((meta as { models: Record<string, unknown> }).models);

    it('puts the rates of a model first seen in the final slice on its row and on the final summary', async () => {
      await updateSessionState(SID, { priceMetaModels: ['claude-sonnet-4-5'] });
      await writeFile(eventsFile, sessionLines());
      const clock = fakeClock();
      expect(await enrichSessionUsage(sessionEnd(), clock.sleep, clock.now)).toBe('enriched');

      const events = await spooled();
      const rows = events.filter((e) => e.type === 'agent.usage.request');
      const summary = events.find((e) => e.type === 'agent.session.summary')!;
      // The covered model's row stays as it was; the new model's row carries the meta of both models.
      expect(rows.find((r) => r.model === 'claude-sonnet-4-5')).not.toHaveProperty('price_meta');
      expect(models(rows.find((r) => r.model === 'gpt-5.2')?.price_meta)).toEqual(['claude-sonnet-4-5', 'gpt-5.2']);
      expect(models(summary.price_meta)).toEqual(['claude-sonnet-4-5', 'gpt-5.2']);
      expect(summary).toMatchObject({ is_final: true });
    });

    it('attaches nothing when the stop pass already covered every model of the session', async () => {
      await updateSessionState(SID, { priceMetaModels: ['claude-sonnet-4-5', 'gpt-5.2'] });
      await writeFile(eventsFile, sessionLines());
      const clock = fakeClock();
      expect(await enrichSessionUsage(sessionEnd(), clock.sleep, clock.now)).toBe('enriched');
      expect((await spooled()).some((e) => 'price_meta' in e)).toBe(false);
    });
  });

  it('emits only the final summary when the shutdown carries no model usage', async () => {
    await writeFile(eventsFile, `${startLine}\n${JSON.stringify({ type: 'session.shutdown', timestamp: new Date(END_MS + 1200).toISOString(), data: {} })}\n`);
    const clock = fakeClock();
    expect(await enrichSessionUsage(sessionEnd(), clock.sleep, clock.now)).toBe('enriched');
    const events = await spooled();
    expect(events.map((e) => e.type)).toEqual(['agent.session.summary']);
    expect(events[0]).toMatchObject({ is_final: true, api_calls: 0 });
  });

  it('uses a recorded session-state root under the home directory, and ignores one outside it', async () => {
    const savedProfile = { home: process.env.HOME, profile: process.env.USERPROFILE };
    process.env.HOME = dir;
    process.env.USERPROFILE = dir;
    // On POSIX, a root outside home is still trusted when it is owned by the current user (an
    // explicit COPILOT_HOME elsewhere) — and an `mkdtemp` directory this very process created
    // always is. Force that ownership check to fail so "outside" is actually rejected here, the
    // same way it already is on a platform with no `process.getuid` (e.g. Windows).
    const getuidSpy = typeof process.getuid === 'function' ? vi.spyOn(process, 'getuid') : undefined;
    try {
      const stateDir = join(dir, 'codemie', 'otlp', 'copilot-cli');
      await mkdir(stateDir, { recursive: true });
      const place = async (root: string): Promise<void> => {
        await mkdir(join(root, SID), { recursive: true });
        await writeFile(join(root, SID, 'events.jsonl'), `${startLine}\n${shutdownLine(END_MS + 1200)}\n`);
      };

      const inside = join(dir, 'alt', 'session-state');
      await place(inside);
      await writeFile(join(stateDir, `${SID}.session.json`), JSON.stringify({ sessionStateRoot: inside }));
      const clock = fakeClock();
      expect(await enrichSessionUsage(sessionEnd(), clock.sleep, clock.now)).toBe('enriched');

      await rm(join(dir, 'codemie', 'proxy'), { recursive: true, force: true });
      const outsideBase = await mkdtemp(join(tmpdir(), 'cop-outside-'));
      const outside = join(outsideBase, 'session-state');
      await place(outside);
      await writeFile(join(stateDir, `${SID}.session.json`), JSON.stringify({ sessionStateRoot: outside }));
      await rm(eventsFile, { force: true });
      resetScheduledForTests();
      getuidSpy?.mockReturnValue(-1);
      const clock2 = fakeClock();
      expect(await enrichSessionUsage(sessionEnd(), clock2.sleep, clock2.now)).toBe('timeout');
      await rm(outsideBase, { recursive: true, force: true });
    } finally {
      getuidSpy?.mockRestore();
      if (savedProfile.home === undefined) delete process.env.HOME; else process.env.HOME = savedProfile.home;
      if (savedProfile.profile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile.profile;
    }
  });

  it('enriches a resumed session again: usage from an earlier sessionEnd does not count as a duplicate', async () => {
    await writeFile(eventsFile, `${startLine}\n${shutdownLine(END_MS + 1200)}\n`);
    const clock = fakeClock();
    expect(await enrichSessionUsage(sessionEnd(), clock.sleep, clock.now)).toBe('enriched');

    const resumedEndMs = END_MS + 3_600_000;
    await writeFile(eventsFile, `${startLine}\n${shutdownLine(END_MS + 1200)}\n${shutdownLine(resumedEndMs + 1200)}\n`);
    const resumed = sessionEnd({ timestamp: new Date(resumedEndMs).toISOString() });

    expect(await enrichSessionUsage(resumed, clock.sleep, clock.now)).toBe('enriched');
  });

  it('enriches a delayed native end only through its own shutdown and preserves the resumed run state', async () => {
    const firstShutdown = END_MS + 1_200;
    const resumeStart = END_MS + 10_000;
    const sessionStateRoot = join(dir, 'custom', 'session-state');
    await mkdir(join(sessionStateRoot, SID), { recursive: true });
    expect(await updateSessionState(SID, { sessionStateRoot })).toBe(true);
    const at = (ms: number) => new Date(ms).toISOString();
    const transcriptEvent = (type: string, ms: number, data: Record<string, unknown>) =>
      JSON.stringify({ type, timestamp: at(ms), data });
    const tool = (toolCallId: string, ms: number) => [
      transcriptEvent('tool.execution_start', ms, { toolCallId, toolName: 'read_agent', arguments: {} }),
      transcriptEvent('tool.execution_complete', ms + 1, { toolCallId, success: true }),
    ];
    await writeFile(join(sessionStateRoot, SID, 'events.jsonl'), [
      startLine,
      transcriptEvent('hook.start', END_MS - 300, { hookType: 'preToolUse', input: { toolCallId: 'hooked-tool' } }),
      ...tool('hooked-tool', END_MS - 200),
      ...tool('first-run-tool', END_MS - 100),
      shutdownLine(firstShutdown),
      transcriptEvent('session.resume', resumeStart, {}),
      ...tool('resumed-run-tool', resumeStart + 100),
      shutdownLine(resumeStart + 1_200),
    ].join('\n') + '\n');
    const firstEnd = sessionEnd();
    const spool = [firstEnd, {
      type: 'agent.session.start', session_id: SID, timestamp: at(resumeStart), source: 'resume',
    }].map((event) => JSON.stringify({ agentName: COPILOT_CLI_OTLP_AGENT, hookEvent: JSON.stringify(event) }));
    await appendSpool(SID, 'hooks', spool.join('\n') + '\n');

    const clock = fakeClock();
    expect(await enrichSessionUsage(firstEnd, clock.sleep, clock.now)).toBe('enriched');

    const events = await spooled();
    const summaries = events.filter((event) => event.type === 'agent.session.summary');
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ ended_at: at(firstShutdown), is_final: true, tool_calls: 2 });
    for (const type of ['agent.tool.start', 'agent.tool.end']) {
      expect(events.filter((event) => event.type === type).map((event) => event.tool_use_id)).toEqual(['first-run-tool']);
    }
    expect(readSessionState(SID).sessionStateRoot).toBe(sessionStateRoot);
  });

  it('rejects an unsafe session id before any filesystem read or spool append', async () => {
    const decoyDir = join(dir, 'decoy');
    await mkdir(decoyDir, { recursive: true });
    await writeFile(join(decoyDir, 'events.jsonl'), `${startLine}\n${shutdownLine(END_MS + 1200)}\n`);
    const clock = fakeClock();

    const outcome = await enrichSessionUsage(sessionEnd({ session_id: '../../decoy' }), clock.sleep, clock.now);

    expect(outcome).toBe('error');
    expect(clock.sleeps).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unsafe session id'));
    expect(existsSync(join(dir, 'codemie', 'decoy.hooks.ndjson'))).toBe(false);
  });

  it('reports a spool failure as an error (logged above debug), not as a timeout', async () => {
    await writeFile(eventsFile, `${startLine}\n${shutdownLine(END_MS + 1200)}\n`);
    // A regular file where the spool directory must be makes the append fail.
    await mkdir(join(dir, 'codemie'), { recursive: true });
    await writeFile(join(dir, 'codemie', 'proxy'), 'not a directory');
    const clock = fakeClock();

    expect(await enrichSessionUsage(sessionEnd(), clock.sleep, clock.now)).toBe('error');
    expect(logger.warn).toHaveBeenCalledWith('[otlp-ingest] copilot usage enrichment error', expect.anything());
  });
});

describe('scheduleCopilotUsageEnrichment', () => {
  it('schedules once for a Copilot session end, even if the batch is delivered twice', async () => {
    await writeFile(eventsFile, `${startLine}\n${shutdownLine(END_MS + 50)}\n`);
    scheduleCopilotUsageEnrichment(COPILOT_CLI_OTLP_AGENT, [sessionEnd()]);
    scheduleCopilotUsageEnrichment(COPILOT_CLI_OTLP_AGENT, [sessionEnd()]);
    await vi.waitFor(async () => expect((await spooled()).length).toBe(2));
    await new Promise((r) => setTimeout(r, 100));
    expect((await spooled()).filter((e) => e.type === 'agent.usage.request')).toHaveLength(1);
  });

  it('emits only the final summary (api_calls 0) when the shutdown carries no model usage', async () => {
    const noUsage = `${startLine}\n${JSON.stringify({ type: 'session.shutdown', timestamp: new Date(END_MS + 50).toISOString(), data: {} })}\n`;
    await writeFile(eventsFile, noUsage);
    scheduleCopilotUsageEnrichment(COPILOT_CLI_OTLP_AGENT, [sessionEnd()]);

    await vi.waitFor(async () => expect((await spooled()).length).toBe(1));
    expect((await spooled())[0]).toMatchObject({ type: 'agent.session.summary', is_final: true, api_calls: 0 });
  });

  it('does not schedule an unsafe session id', async () => {
    const decoyDir = join(dir, 'decoy');
    await mkdir(decoyDir, { recursive: true });
    await writeFile(join(decoyDir, 'events.jsonl'), `${startLine}\n${shutdownLine(END_MS + 50)}\n`);

    scheduleCopilotUsageEnrichment(COPILOT_CLI_OTLP_AGENT, [sessionEnd({ session_id: '../../decoy' })]);
    await new Promise((r) => setTimeout(r, 100));

    expect(existsSync(join(dir, 'codemie', 'decoy.hooks.ndjson'))).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('skips null and non-object elements without throwing, still scheduling the valid ones', async () => {
    await writeFile(eventsFile, `${startLine}\n${shutdownLine(END_MS + 50)}\n`);
    const batch = [null, 'x', 42, sessionEnd()] as unknown as Record<string, unknown>[];

    expect(() => scheduleCopilotUsageEnrichment(COPILOT_CLI_OTLP_AGENT, batch)).not.toThrow();

    await vi.waitFor(async () => expect((await spooled()).length).toBe(2));
  });

  it('ignores other lifecycle events of a Copilot session', async () => {
    await writeFile(eventsFile, `${startLine}\n${shutdownLine(END_MS + 50)}\n`);
    scheduleCopilotUsageEnrichment(COPILOT_CLI_OTLP_AGENT, [sessionEnd({ type: 'agent.prompt.submit' })]);
    await new Promise((r) => setTimeout(r, 100));
    expect(await spooled()).toEqual([]);
  });

  it('never touches Claude Code batches, even one carrying a session end', async () => {
    await writeFile(eventsFile, `${startLine}\n${shutdownLine(END_MS + 50)}\n`);
    scheduleCopilotUsageEnrichment('claude-code-otlp', [sessionEnd()]);
    await new Promise((r) => setTimeout(r, 100));
    expect(await spooled()).toEqual([]);
  });
});

describe('repeatedRunEnd', () => {
  const NO_TRANSCRIPT_LINE =
    '[otlp-ingest] copilot late end skipped with no transcript events: its run is read from the held start hooks only (none held: the whole session is one run)';
  const heldStart = { type: 'agent.session.start', session_id: SID, timestamp: new Date(END_MS - 60_000).toISOString() };
  const heldEnd = sessionEnd();
  const repeated = sessionEnd({ event_id: 'repeated-end-id', timestamp: new Date(END_MS + 10).toISOString() });
  const held = async (): Promise<Record<string, unknown>[]> => [heldStart, heldEnd];

  beforeEach(() => vi.mocked(logger.debug).mockClear());

  it('no transcript, a held start and end, a repeated end → the held end, and the debug line once', async () => {
    expect(await repeatedRunEnd(COPILOT_CLI_OTLP_AGENT, SID, [repeated], held)).toEqual({ end: heldEnd, summarized: false });

    const lines = vi.mocked(logger.debug).mock.calls.filter(([message]) => message === NO_TRANSCRIPT_LINE);
    expect(lines).toEqual([[NO_TRANSCRIPT_LINE, { sessionId: SID, heldStarts: 1 }]]);
  });

  it('no transcript, no held start, a held end and a repeated end → the held end, and the debug line once', async () => {
    const endOnly = async (): Promise<Record<string, unknown>[]> => [heldEnd];
    expect(await repeatedRunEnd(COPILOT_CLI_OTLP_AGENT, SID, [repeated], endOnly)).toEqual({ end: heldEnd, summarized: false });

    const lines = vi.mocked(logger.debug).mock.calls.filter(([message]) => message === NO_TRANSCRIPT_LINE);
    expect(lines).toEqual([[NO_TRANSCRIPT_LINE, { sessionId: SID, heldStarts: 0 }]]);
  });

  it('no transcript, a held start and no held end, a repeated end → undefined, no such debug line', async () => {
    const startOnly = async (): Promise<Record<string, unknown>[]> => [heldStart];
    expect(await repeatedRunEnd(COPILOT_CLI_OTLP_AGENT, SID, [repeated], startOnly)).toBeUndefined();

    expect(vi.mocked(logger.debug)).not.toHaveBeenCalledWith(NO_TRANSCRIPT_LINE, expect.anything());
  });

  it('no transcript, no held start, two held ends a minute apart, a repeated end → the earlier end, the debug line once', async () => {
    const earlierEnd = sessionEnd({ event_id: 'earlier-end-id', timestamp: new Date(END_MS - 60_000).toISOString() });
    const twoEnds = async (): Promise<Record<string, unknown>[]> => [heldEnd, earlierEnd];
    expect(await repeatedRunEnd(COPILOT_CLI_OTLP_AGENT, SID, [repeated], twoEnds)).toEqual({ end: earlierEnd, summarized: false });

    const lines = vi.mocked(logger.debug).mock.calls.filter(([message]) => message === NO_TRANSCRIPT_LINE);
    expect(lines).toEqual([[NO_TRANSCRIPT_LINE, { sessionId: SID, heldStarts: 0 }]]);
  });

  it('a transcript with events → the same held end, no such debug line', async () => {
    const transcriptStart = new Date(END_MS - 30_000).toISOString();
    await writeFile(eventsFile, `${JSON.stringify({ type: 'session.start', timestamp: transcriptStart, data: { startTime: transcriptStart } })}\n`);

    expect(await repeatedRunEnd(COPILOT_CLI_OTLP_AGENT, SID, [repeated], held)).toEqual({ end: heldEnd, summarized: false });

    expect(vi.mocked(logger.debug)).not.toHaveBeenCalledWith(NO_TRANSCRIPT_LINE, expect.anything());
  });
});
