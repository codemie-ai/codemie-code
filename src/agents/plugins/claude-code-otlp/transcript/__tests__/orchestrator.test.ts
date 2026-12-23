/**
 * Tests for the `Stop`/`PreCompact`/`SessionEnd`/`SubagentStop` transcript pass openers
 * (`openMainTranscriptPass`, `openSubagentPass`, `openSessionEndPass`).
 *
 * None of them forward anything to the spool themselves — each returns `{ events, finalize }`;
 * the caller (`OtlpAgentAdapter.processOtlpEvent`) sends `events` and only then calls
 * `finalize(accepted)`, which commits the parse state (and releases the lock) when `accepted` is
 * true. Most tests here only care about the derived `events`, so `mainEvents`/`subagentEvents`
 * below open a pass and immediately finalize it with `accepted: true` — the same thing a
 * successful send does — to keep the bulk of this file reading like the old
 * "collect and assert" shape. The commit-after-send contract itself (state unchanged on a
 * rejected send, lock released either way) has its own `finalize` describe block further down.
 *
 * `CODEMIE_HOME` points at a fresh temp directory per test so `loadParseState`/`saveParseState`
 * never touch the real `~/.codemie`.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from '@/utils/logger.js';
import { stampCoworkEvent } from '@/telemetry/runtime/cowork/cowork-events.js';
import { reduceHookEvent } from '@/agents/core/hook-event-keep-list.js';
import { claudeConfirmedNames } from '../../claude-code-otlp.confirmed-names.js';

const { resolveSessionEnvFieldsMock, resolveVolatileSessionEnvFieldsMock } = vi.hoisted(() => ({
  resolveSessionEnvFieldsMock: vi.fn(),
  resolveVolatileSessionEnvFieldsMock: vi.fn(),
}));

// Mocked so `openSessionEnvCheckPass` tests control exactly what a "full" vs. "cheap" recompute
// returns, instead of this file's real settings/plugin/MCP files leaking into the result.
vi.mock('../../event-fields/session-env-fields.js', () => ({
  resolveSessionEnvFields: resolveSessionEnvFieldsMock,
  resolveVolatileSessionEnvFields: resolveVolatileSessionEnvFieldsMock,
  sessionEnvFieldsEqual: (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b),
}));

// Lets a test make the per-session lock wait time out, as it does when a sibling hook holds the lock too long.
const lockWait = vi.hoisted(() => ({ timeOut: false }));
vi.mock('../parse-state.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../parse-state.js')>();
  return {
    ...actual,
    acquireParseStateLock: async (sessionId: string) => {
      if (lockWait.timeOut) throw new Error(`Timed out waiting for the parse-state lock (session ${sessionId})`);
      return actual.acquireParseStateLock(sessionId);
    },
  };
});

// Lets a test make price_meta building fail, as a missing or unusable bundled price file does.
const priceMetaFault = vi.hoisted(() => ({ throw: false }));
vi.mock('@/utils/price-meta.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/price-meta.js')>();
  return {
    ...actual,
    buildPriceMeta: (...args: Parameters<typeof actual.buildPriceMeta>) => {
      if (priceMetaFault.throw) throw new Error('Bundled LiteLLM price file is missing or unusable');
      return actual.buildPriceMeta(...args);
    },
  };
});

import {
  openMainTranscriptPass,
  openPostCompactPass,
  openSessionStartPass,
  openSessionEnvCheckPass,
  openSubagentPass,
  openSessionEndPass,
  isSessionReopenedIdle,
  markReopenedActive,
  type MainTranscriptTrigger,
  type SubagentFile,
} from '../orchestrator.js';

/** Opens a main-transcript pass and commits it immediately, as a successful send would. */
async function mainEvents(
  sessionId: string,
  transcriptPath: string,
  trigger: MainTranscriptTrigger
): Promise<Record<string, unknown>[]> {
  const pass = await openMainTranscriptPass(sessionId, transcriptPath, trigger);
  await pass.finalize(true);
  return pass.events;
}

/** Opens a subagent pass and commits it immediately, as a successful send would. */
async function subagentEvents(
  sessionId: string,
  subagentFile: SubagentFile
): Promise<Record<string, unknown>[]> {
  const pass = await openSubagentPass(sessionId, subagentFile);
  await pass.finalize(true);
  return pass.events;
}

let codemieHome: string;
let transcriptDir: string;

function usageLine(opts: {
  uuid: string;
  messageId: string;
  requestId?: string;
  outputTokens: number;
  model?: string;
  isApiErrorMessage?: boolean;
  gitBranch?: string;
  stopReason?: string;
  timestamp?: string;
  requestedModel?: string;
  attributionSkill?: string;
}): string {
  return JSON.stringify({
    gitBranch: opts.gitBranch ?? 'main',
    cwd: '/repo',
    timestamp: opts.timestamp ?? '2026-10-01T00:00:00.000Z',
    uuid: opts.uuid,
    ...(opts.requestId ? { requestId: opts.requestId } : {}),
    ...(opts.requestedModel ? { requestedModel: opts.requestedModel } : {}),
    ...(opts.attributionSkill ? { attributionSkill: opts.attributionSkill } : {}),
    ...(opts.isApiErrorMessage ? { isApiErrorMessage: opts.isApiErrorMessage } : {}),
    message: {
      id: opts.messageId,
      role: 'assistant',
      model: opts.model ?? 'claude-sonnet-4-5-20250929',
      stop_reason: opts.stopReason ?? '',
      usage: {
        input_tokens: 100,
        output_tokens: opts.outputTokens,
        cache_read_input_tokens: 5,
        cache_creation_input_tokens: 0,
        service_tier: 'standard',
        speed: 'standard',
        inference_geo: '',
        cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
        server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
      },
    },
  });
}

function noUsageLine(uuid: string): string {
  return JSON.stringify({
    gitBranch: 'main',
    cwd: '/repo',
    timestamp: '2026-10-01T00:00:00.000Z',
    uuid,
    message: { role: 'user', content: 'hello' },
  });
}

beforeEach(() => {
  codemieHome = mkdtempSync(join(tmpdir(), 'codemie-home-'));
  process.env.CODEMIE_HOME = codemieHome;
  transcriptDir = mkdtempSync(join(tmpdir(), 'codemie-transcript-'));
});

afterEach(async () => {
  delete process.env.CODEMIE_HOME;
  // Flush and close the singleton logger's write stream before deleting the temp
  // home: it opens the log file asynchronously, and Windows refuses to rmdir a
  // directory ('logs') that still holds an open handle (ENOTEMPTY).
  await logger.close();
  try { rmSync(codemieHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best-effort */ }
  rmSync(transcriptDir, { recursive: true, force: true });
});

function writeTranscript(fileName: string, lines: string[]): string {
  const filePath = join(transcriptDir, fileName);
  writeFileSync(filePath, lines.map((l) => l + '\n').join(''), 'utf-8');
  return filePath;
}

type ForwardedEvent = Record<string, unknown>;

function parseAll(raw: ForwardedEvent[]): ForwardedEvent[] {
  return raw;
}

/**
 * Write a subagent fixture transcript (plus its sidecar `.meta.json`) under
 * `<transcriptDir>/<sessionId>/subagents/agent-<agentId>.jsonl`, matching
 * `findSubagentFiles()`'s own discovery convention. Returns the `SubagentFile` shape
 * `findSubagentFiles()` would discover for it.
 */
function writeSubagentFixture(
  sessionId: string,
  agentId: string,
  lines: string[],
  meta: Record<string, unknown> = {}
): { agentId: string; filePath: string } {
  const subagentsDir = join(transcriptDir, sessionId, 'subagents');
  mkdirSync(subagentsDir, { recursive: true });
  const filePath = join(subagentsDir, `agent-${agentId}.jsonl`);
  writeFileSync(filePath, lines.map((l) => l + '\n').join(''), 'utf-8');
  writeFileSync(join(subagentsDir, `agent-${agentId}.meta.json`), JSON.stringify(meta), 'utf-8');
  return { agentId, filePath };
}

describe('openMainTranscriptPass — idempotent reparse', () => {
  it('returns agent.usage.request events with identical request_id/message_id/model triples across a crash-before-save re-parse', async () => {
    const { saveParseState, createParseState } = await import('../parse-state.js');

    const sessionId = 'session-idempotent';
    const transcriptPath = writeTranscript('transcript-idempotent.jsonl', [
      noUsageLine('uuid-0'),
      usageLine({ uuid: 'uuid-1', messageId: 'msg-1', outputTokens: 50 }),
      usageLine({ uuid: 'uuid-2', messageId: 'msg-2', outputTokens: 75, stopReason: 'end_turn' }),
    ]);

    const first = parseAll(await mainEvents(sessionId, transcriptPath, 'Stop'));

    const firstPairs = first
      .filter((e) => e.type === 'agent.usage.request')
      .map((e) => `${e.request_id}::${e.message_id}::${e.model}`)
      .sort();

    expect(firstPairs).toHaveLength(2);

    // Simulate "a re-parse after a crash before state was saved": the transcript file is fully
    // there, but the persisted state is wound back to fresh (as if the first run's save never
    // happened).
    await saveParseState(sessionId, createParseState());

    const second = parseAll(await mainEvents(sessionId, transcriptPath, 'Stop'));

    const secondPairs = second
      .filter((e) => e.type === 'agent.usage.request')
      .map((e) => `${e.request_id}::${e.message_id}::${e.model}`)
      .sort();

    expect(secondPairs).toHaveLength(2);
    expect(secondPairs).toEqual(firstPairs);
  });
});

describe('openMainTranscriptPass — Stop trigger', () => {
  it('omits API-error placeholders from usage events and summary api_calls', async () => {
    const sessionId = 'session-synthetic-model';
    const transcriptPath = writeTranscript('transcript-synthetic-model.jsonl', [
      usageLine({ uuid: 'uuid-1', messageId: 'msg-1', outputTokens: 50 }),
      usageLine({
        uuid: 'uuid-2',
        messageId: 'msg-2',
        outputTokens: 0,
        model: '<synthetic>',
        isApiErrorMessage: true,
      }),
    ]);

    const events = parseAll(await mainEvents(sessionId, transcriptPath, 'Stop'));
    const usageEvents = events.filter((event) => event.type === 'agent.usage.request');
    const summary = events.find((event) => event.type === 'agent.session.summary');

    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0].message_id).toBe('msg-1');
    expect(usageEvents[0].is_api_error).toBe(false);
    expect(summary?.models).toEqual(['claude-sonnet-4-5-20250929']);
    expect(summary?.primary_model).toBe('claude-sonnet-4-5-20250929');
    expect(summary?.api_calls).toBe(1);
  });

  it('keeps an already-emitted normal request counted when a matching API-error row arrives later', async () => {
    const sessionId = 'session-late-api-error-collision';
    const transcriptPath = writeTranscript('transcript-late-api-error-collision.jsonl', [
      usageLine({
        uuid: 'uuid-normal',
        requestId: 'req-collision',
        messageId: 'msg-normal',
        outputTokens: 50,
        model: 'claude-sonnet-4-5-20250929',
      }),
    ]);

    const firstEvents = await mainEvents(sessionId, transcriptPath, 'Stop');
    const firstUsageEvents = firstEvents.filter((event) => event.type === 'agent.usage.request');
    expect(firstUsageEvents).toHaveLength(1);
    expect(firstUsageEvents[0].request_id).toBe('req-collision');

    appendFileSync(
      transcriptPath,
      `${usageLine({
        uuid: 'uuid-api-error',
        requestId: 'req-collision',
        messageId: 'msg-api-error',
        outputTokens: 0,
        model: 'claude-sonnet-4-5-20250929',
        isApiErrorMessage: true,
      })}\n`
    );

    const laterEvents = await mainEvents(sessionId, transcriptPath, 'Stop');
    const laterUsageEvents = laterEvents.filter((event) => event.type === 'agent.usage.request');
    const summary = laterEvents.find((event) => event.type === 'agent.session.summary');

    expect(laterUsageEvents).toHaveLength(0);
    expect(summary?.api_calls).toBe(1);
    expect(summary?.models).toEqual(['claude-sonnet-4-5-20250929']);
  });

  it('recovers a normal request from a legacy persisted API-error key', async () => {
    const { createParseState, saveParseState } = await import('../parse-state.js');
    const { parseUsageLine } = await import('../usage-request.js');
    const sessionId = 'session-legacy-api-error-key';
    const model = 'claude-sonnet-4-5-20250929';
    const legacyError = parseUsageLine(
      usageLine({
        uuid: 'uuid-legacy-error',
        requestId: 'req-legacy',
        messageId: 'msg-legacy-error',
        outputTokens: 0,
        model,
        isApiErrorMessage: true,
      }),
      'main',
      '',
      '',
      ''
    );
    if (!legacyError) {
      throw new Error('Expected the API-error transcript row to parse as a usage request');
    }

    const legacyState = createParseState();
    legacyState.openRequests[`req-legacy::${model}`] = legacyError;
    await saveParseState(sessionId, legacyState);
    const transcriptPath = writeTranscript('transcript-legacy-api-error-key.jsonl', [
      usageLine({
        uuid: 'uuid-legacy-normal',
        requestId: 'req-legacy',
        messageId: 'msg-legacy-normal',
        outputTokens: 50,
        model,
      }),
    ]);

    const events = await mainEvents(sessionId, transcriptPath, 'Stop');
    const usageEvents = events.filter((event) => event.type === 'agent.usage.request');
    const summary = events.find((event) => event.type === 'agent.session.summary');

    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0].is_api_error).toBe(false);
    expect(summary?.api_calls).toBe(1);
  });

  it('reports zero api_calls when the transcript contains only an API-error placeholder', async () => {
    const sessionId = 'session-only-api-error';
    const transcriptPath = writeTranscript('transcript-only-api-error.jsonl', [
      usageLine({
        uuid: 'uuid-error',
        messageId: 'msg-error',
        outputTokens: 0,
        model: '<synthetic>',
        isApiErrorMessage: true,
      }),
    ]);

    const events = parseAll(await mainEvents(sessionId, transcriptPath, 'Stop'));
    const usageEvents = events.filter((event) => event.type === 'agent.usage.request');
    const summary = events.find((event) => event.type === 'agent.session.summary');

    expect(usageEvents).toHaveLength(0);
    expect(summary?.api_calls).toBe(0);
    expect(summary?.models).toEqual([]);
    expect(summary?.primary_model).toBe('');
  });

  it('returns one agent.usage.request event per distinct request plus one incremental agent.session.summary', async () => {

    const sessionId = 'session-stop-basic';
    const transcriptPath = writeTranscript('transcript-stop.jsonl', [
      usageLine({ uuid: 'uuid-1', messageId: 'msg-1', outputTokens: 50 }),
      usageLine({ uuid: 'uuid-2', messageId: 'msg-2', outputTokens: 75 }),
    ]);

    const raw = await mainEvents(sessionId, transcriptPath, 'Stop');
    expect(raw).toHaveLength(3);

    const events = parseAll(raw);
    const usageEvents = events.filter((e) => e.type === 'agent.usage.request');
    const summaryEvents = events.filter((e) => e.type === 'agent.session.summary');

    expect(usageEvents).toHaveLength(2);
    expect(summaryEvents).toHaveLength(1);
    expect(summaryEvents[0].is_final).toBe(false);
    expect(summaryEvents[0].ended_at).toBe('2026-10-01T00:00:00.000Z');
  });
});

describe('openMainTranscriptPass — PreCompact trigger', () => {
  it('returns usage-request events but never a session summary', async () => {

    const sessionId = 'session-precompact';
    const transcriptPath = writeTranscript('transcript-precompact.jsonl', [
      usageLine({ uuid: 'uuid-1', messageId: 'msg-1', outputTokens: 50 }),
    ]);

    const events = parseAll(await mainEvents(sessionId, transcriptPath, 'PreCompact'));
    const usageEvents = events.filter((e) => e.type === 'agent.usage.request');
    const summaryEvents = events.filter((e) => e.type === 'agent.session.summary');

    expect(usageEvents).toHaveLength(1);
    expect(summaryEvents).toHaveLength(0);
  });
});

/** A `type: 'user'` transcript line on `gitBranch`, with optional extra fields. */
function userLine(content: unknown, extra: Record<string, unknown> = {}, gitBranch = 'feature'): string {
  return JSON.stringify({
    type: 'user',
    gitBranch,
    cwd: '/repo',
    timestamp: '2026-10-01T00:00:00.000Z',
    message: { role: 'user', content },
    ...extra,
  });
}

function commandText(name: string): string {
  return `<command-name>/${name}</command-name>\n<command-message>${name}</command-message>\n<command-args></command-args>`;
}

/** The `<local-command-caveat>` marker line Claude Code writes immediately before a local command's wrapper line. */
function caveatLine(gitBranch = 'feature'): string {
  return userLine('<local-command-caveat>Caveat: local commands</local-command-caveat>', { isMeta: true }, gitBranch);
}

/** An assistant usage line, optionally invoking the `Skill` tool alongside its own usage. */
function skillAwareLine(opts: {
  uuid: string;
  messageId: string;
  outputTokens: number;
  skill?: string;
  requestedModel?: string;
  attributionSkill?: string;
}): string {
  const content: unknown[] = [{ type: 'text', text: 'ok' }];
  if (opts.skill) {
    content.push({ type: 'tool_use', id: `tool-${opts.uuid}`, name: 'Skill', input: { skill: opts.skill } });
  }
  return JSON.stringify({
    gitBranch: 'main',
    cwd: '/repo',
    timestamp: '2026-10-01T00:00:00.000Z',
    uuid: opts.uuid,
    ...(opts.requestedModel ? { requestedModel: opts.requestedModel } : {}),
    ...(opts.attributionSkill ? { attributionSkill: opts.attributionSkill } : {}),
    message: {
      id: opts.messageId,
      role: 'assistant',
      model: 'claude-sonnet-4-5-20250929',
      stop_reason: '',
      content,
      usage: {
        input_tokens: 100,
        output_tokens: opts.outputTokens,
        cache_read_input_tokens: 5,
        cache_creation_input_tokens: 0,
        service_tier: 'standard',
        speed: 'standard',
        inference_geo: '',
        cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
        server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
      },
    },
  });
}

describe('openMainTranscriptPass — compactions', () => {
  it('does not count PreCompact hook fires; compaction_count comes from compact_boundary lines', async () => {

    const sessionId = 'session-compaction-hook';
    const transcriptPath = writeTranscript('transcript-compaction-hook.jsonl', [
      usageLine({ uuid: 'uuid-1', messageId: 'msg-1', outputTokens: 50 }),
    ]);

    await mainEvents(sessionId, transcriptPath, 'PreCompact');
    await mainEvents(sessionId, transcriptPath, 'PreCompact');
    const events = parseAll(await mainEvents(sessionId, transcriptPath, 'Stop'));

    const summary = events.filter((e) => e.type === 'agent.session.summary')[0];
    expect(summary.compaction_count).toBe(0);
    expect(summary.compactions).toEqual([]);
  });

  it('reports a boundary line as a completed compaction on the next summary', async () => {

    const sessionId = 'session-compaction-boundary';
    const transcriptPath = writeTranscript('transcript-compaction-boundary.jsonl', [
      usageLine({ uuid: 'uuid-1', messageId: 'msg-1', outputTokens: 50 }),
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        timestamp: '2026-10-01T00:10:00.000Z',
        compactMetadata: { trigger: 'auto', preTokens: 1000, postTokens: 300, durationMs: 60_000 },
      }),
    ]);

    const events = parseAll(await mainEvents(sessionId, transcriptPath, 'Stop'));
    const summary = events.filter((e) => e.type === 'agent.session.summary')[0];

    expect(summary.compaction_count).toBe(1);
    expect(summary.compaction_pre_tokens).toBe(1000);
  });

  it('surfaces a new boundary line as an agent.session.compact.done record, via openPostCompactPass only', async () => {
    const sessionId = 'session-compaction-done';
    const transcriptPath = writeTranscript('transcript-compaction-done.jsonl', [
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        timestamp: '2026-10-01T00:10:00.000Z',
        compactMetadata: { trigger: 'auto', preTokens: 1000, postTokens: 300, durationMs: 60_000 },
      }),
    ]);

    const pass = await openPostCompactPass(sessionId, transcriptPath, 2_000);
    await pass.finalize(true);

    expect(pass.events).toEqual([
      {
        type: 'agent.session.compact.done',
        session_id: sessionId,
        pre_tokens: 1000,
        post_tokens: 300,
        dropped_tokens: 700,
        duration_ms: 60_000,
        timestamp: '2026-10-01T00:10:00.000Z',
      },
    ]);
  });

  it('never surfaces agent.session.compact.done on Stop/PreCompact/StopFailure/SessionEnd — only openPostCompactPass derives it', async () => {
    const boundaryLine = JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      timestamp: '2026-10-01T00:10:00.000Z',
      compactMetadata: { trigger: 'auto', preTokens: 1000, postTokens: 300, durationMs: 60_000 },
    });

    for (const trigger of ['Stop', 'PreCompact', 'StopFailure', 'SessionEnd'] as const) {
      const sessionId = `session-compaction-not-done-${trigger}`;
      const transcriptPath = writeTranscript(`transcript-compaction-not-done-${trigger}.jsonl`, [boundaryLine]);

      const pass = await openMainTranscriptPass(sessionId, transcriptPath, trigger);
      await pass.finalize(true);

      expect(pass.events.some((e) => e.type === 'agent.session.compact.done')).toBe(false);
    }
  });

  it('does not re-surface agent.session.compact.done for a boundary line already reported by an earlier PostCompact pass', async () => {
    const warnSpy = vi.spyOn(logger, 'warn');
    const debugSpy = vi.spyOn(logger, 'debug');
    try {
      const sessionId = 'session-compaction-done-once';
      const transcriptPath = writeTranscript('transcript-compaction-done-once.jsonl', [
        JSON.stringify({
          type: 'system',
          subtype: 'compact_boundary',
          timestamp: '2026-10-01T00:10:00.000Z',
          compactMetadata: { trigger: 'auto', preTokens: 1000, postTokens: 300, durationMs: 60_000 },
        }),
      ]);

      const first = await openPostCompactPass(sessionId, transcriptPath, 2_000);
      await first.finalize(true);
      expect(first.events.some((e) => e.type === 'agent.session.compact.done')).toBe(true);

      const second = await openPostCompactPass(sessionId, transcriptPath, 2_000);
      await second.finalize(true);
      expect(second.events.some((e) => e.type === 'agent.session.compact.done')).toBe(false);
      // "Already accounted for" is not the same as "not found": only the latter is a warning.
      expect(
        warnSpy.mock.calls.some(([message]) => String(message).includes('compact_boundary not found'))
      ).toBe(false);
      expect(
        debugSpy.mock.calls.some(([message]) => String(message).includes('compact_boundary already accounted for'))
      ).toBe(true);
    } finally {
      warnSpy.mockRestore();
      debugSpy.mockRestore();
    }
  });

  it('reports a second, later compaction without re-reporting the first', async () => {
    const sessionId = 'session-compaction-twice';
    const transcriptPath = writeTranscript('transcript-compaction-twice.jsonl', [
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        timestamp: '2026-10-01T00:10:00.000Z',
        compactMetadata: { trigger: 'auto', preTokens: 1000, postTokens: 300, durationMs: 60_000 },
      }),
    ]);

    const first = await openPostCompactPass(sessionId, transcriptPath, 2_000);
    await first.finalize(true);
    expect(first.events.filter((e) => e.type === 'agent.session.compact.done')).toHaveLength(1);

    appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        timestamp: '2026-10-01T00:20:00.000Z',
        compactMetadata: { trigger: 'auto', preTokens: 2000, postTokens: 500, durationMs: 30_000 },
      }) + '\n'
    );

    const second = await openPostCompactPass(sessionId, transcriptPath, 2_000);
    await second.finalize(true);
    const secondDone = second.events.filter((e) => e.type === 'agent.session.compact.done');
    expect(secondDone).toHaveLength(1);
    expect(secondDone[0].timestamp).toBe('2026-10-01T00:20:00.000Z');
  });

  it('collects each boundary once when another boundary lands during PostCompact with no saved marker', async () => {
    const sessionId = 'session-compaction-delayed-boundary';
    const transcriptPath = writeTranscript('transcript-compaction-delayed-boundary.jsonl', [
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        timestamp: '2026-10-01T00:10:00.000Z',
        compactMetadata: { trigger: 'auto', preTokens: 1000, postTokens: 300, durationMs: 60_000 },
      }),
    ]);

    const passPromise = openPostCompactPass(sessionId, transcriptPath, 250);
    await new Promise((resolve) => setTimeout(resolve, 50));
    appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        timestamp: '2026-10-01T00:20:00.000Z',
        compactMetadata: { trigger: 'auto', preTokens: 2000, postTokens: 500, durationMs: 30_000 },
      }) + '\n'
    );

    const pass = await passPromise;
    await pass.finalize(true);

    const compactDone = pass.events.filter((event) => event.type === 'agent.session.compact.done');
    expect(compactDone).toHaveLength(2);
    expect(compactDone.map((event) => event.timestamp)).toEqual([
      '2026-10-01T00:10:00.000Z',
      '2026-10-01T00:20:00.000Z',
    ]);
  });

  it('waits (lock-free) past a compact_boundary line that lands just after PostCompact fires, rather than missing it', async () => {
    const sessionId = 'session-compaction-race';
    const transcriptPath = writeTranscript('transcript-compaction-race.jsonl', []);

    const passPromise = openPostCompactPass(sessionId, transcriptPath, 2_000);

    // The boundary line lands on disk shortly after the hook fires — after the pass's first,
    // immediate read already came up empty, but well inside the polling wait budget.
    await new Promise((resolve) => setTimeout(resolve, 50));
    appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        timestamp: '2026-10-01T00:10:00.000Z',
        compactMetadata: { trigger: 'auto', preTokens: 1000, postTokens: 300, durationMs: 60_000 },
      }) + '\n'
    );

    const pass = await passPromise;
    await pass.finalize(true);

    expect(pass.events).toEqual([
      {
        type: 'agent.session.compact.done',
        session_id: sessionId,
        pre_tokens: 1000,
        post_tokens: 300,
        dropped_tokens: 700,
        duration_ms: 60_000,
        timestamp: '2026-10-01T00:10:00.000Z',
      },
    ]);
  });

  it('gives up quietly — no synthetic/duplicate event — once the wait budget is exhausted with no boundary line ever appearing', async () => {
    const sessionId = 'session-compaction-never';
    const transcriptPath = writeTranscript('transcript-compaction-never.jsonl', [
      usageLine({ uuid: 'uuid-1', messageId: 'msg-1', outputTokens: 50 }),
    ]);
    const warnSpy = vi.spyOn(logger, 'warn');

    try {
      // A tiny real budget — the boundary line never shows up in this test either way, so this just
      // keeps the test fast instead of waiting out the full production budget.
      const pass = await openPostCompactPass(sessionId, transcriptPath, 50);
      await pass.finalize(true);

      // The one usage line is still reported; no agent.session.compact.done shows up anywhere.
      expect(pass.events).toHaveLength(1);
      expect(pass.events.some((e) => e.type === 'agent.session.compact.done')).toBe(false);
      // A genuinely missing boundary is still the one case that warns.
      expect(
        warnSpy.mock.calls.some(([message]) => String(message).includes('compact_boundary not found'))
      ).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('returns immediately instead of waiting out the budget when the transcript does not exist', async () => {
    const sessionId = 'session-compaction-missing-transcript';
    const transcriptPath = join(transcriptDir, 'no-such-transcript.jsonl');
    const started = Date.now();

    const pass = await openPostCompactPass(sessionId, transcriptPath, 5_000);
    await pass.finalize(true);

    // The budget is 5s — a missing file must short-circuit it rather than poll for the full time.
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(pass.events.some((e) => e.type === 'agent.session.compact.done')).toBe(false);
  });

  it('collects a boundary line whose trailing newline lands only after the first incremental read', async () => {
    const sessionId = 'session-compaction-partial-line';
    const transcriptPath = join(transcriptDir, 'transcript-compaction-partial-line.jsonl');
    const boundary = JSON.stringify({
      type: 'system',
      subtype: 'compact_boundary',
      timestamp: '2026-10-01T00:10:00.000Z',
      compactMetadata: { trigger: 'auto', preTokens: 1000, postTokens: 300, durationMs: 60_000 },
    });
    // Written without its trailing newline: the first polls see an incomplete line, which the
    // incremental reader must not lose once the newline arrives.
    writeFileSync(transcriptPath, boundary, 'utf-8');

    const passPromise = openPostCompactPass(sessionId, transcriptPath, 1_500);
    // Past the first poll (t=0) and the one at ~500ms, so both read an incomplete line.
    await new Promise((resolve) => setTimeout(resolve, 600));
    appendFileSync(transcriptPath, '\n');

    const pass = await passPromise;
    await pass.finalize(true);

    expect(pass.events.filter((event) => event.type === 'agent.session.compact.done')).toHaveLength(1);
  });

  it('does not hold the per-session lock during the lock-free wait, so a sibling pass is never blocked by it', async () => {
    const sessionId = 'session-compaction-no-lock-contention';
    const transcriptPath = writeTranscript('transcript-compaction-no-lock-contention.jsonl', []);
    const siblingTranscriptPath = writeTranscript('transcript-compaction-no-lock-contention-sibling.jsonl', [
      usageLine({ uuid: 'uuid-1', messageId: 'msg-1', outputTokens: 50 }),
    ]);

    // No boundary line ever appears, so openPostCompactPass spends its whole wait budget
    // lock-free, then takes the lock and holds it until its finalize below. A sibling
    // openMainTranscriptPass for the same session must complete while that wait is still running.
    // Asserted by order, not by a wall-clock limit: a sibling that reached the lock only after a
    // short budget ran out would queue behind the pass and wait out the 10 s lock budget, which a
    // slow Windows runner did.
    let postCompactWaitOver = false;
    const postCompactPromise = openPostCompactPass(sessionId, transcriptPath, 2_000).then((pass) => {
      postCompactWaitOver = true;
      return pass;
    });

    const sibling = await openMainTranscriptPass(sessionId, siblingTranscriptPath, 'Stop');
    await sibling.finalize(true);

    expect(postCompactWaitOver).toBe(false);
    expect(sibling.events.some((e) => e.type === 'agent.usage.request')).toBe(true);

    const postCompactPass = await postCompactPromise;
    await postCompactPass.finalize(true);
  });
});

describe('openMainTranscriptPass — summary transcript signals', () => {
  async function runFinalSummary(
    sessionId: string,
    lines: string[]
  ): Promise<ForwardedEvent> {
    const transcriptPath = writeTranscript(`${sessionId}.jsonl`, lines);
    const events = parseAll(await mainEvents(sessionId, transcriptPath, 'SessionEnd'));
    return events.filter((e) => e.type === 'agent.session.summary')[0];
  }

  const editResult = userLine(
    [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }],
    { toolUseResult: { structuredPatch: [{ lines: [' ctx', '-old', '+new1', '+new2'] }] } }
  );

  it('derives lines, turns, commands, compactions, versions, title and branch from the transcript', async () => {
    const summary = await runFinalSummary('session-signals', [
      JSON.stringify({ type: 'ai-title', aiTitle: 'First title' }),
      userLine('hello', { version: '2.1.295' }),
      usageLine({ uuid: 'uuid-1', messageId: 'msg-1', outputTokens: 50 }),
      editResult,
      userLine([{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }], {
        toolUseResult: {
          type: 'create',
          structuredPatch: [],
          originalFile: null,
          content: 'one\ntwo\nthree\n',
        },
      }),
      userLine(commandText('commit')),
      userLine(commandText('plan')),
      userLine(commandText('plan')),
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        timestamp: '2026-10-01T00:10:00.000Z',
        compactMetadata: { trigger: 'auto', preTokens: 1000, postTokens: 300, durationMs: 60_000 },
      }),
      JSON.stringify({ type: 'ai-title', aiTitle: 'Latest title' }),
    ]);

    // 2 from the Edit patch + 3 content lines of the created file.
    expect(summary.lines_added).toBe(5);
    expect(summary.lines_removed).toBe(1);
    // 'hello' + three command lines; the tool_result-only line is not a prompt.
    expect(summary.turns).toBe(4);
    expect(summary.commands).toEqual(['commit', 'plan', 'plan']);
    expect(summary.primary_command).toBe('commit');
    expect(summary.compaction_count).toBe(1);
    expect(summary.compactions).toEqual([
      {
        start: '2026-10-01T00:09:00.000Z',
        end: '2026-10-01T00:10:00.000Z',
        duration_ms: 60_000,
        trigger: 'auto',
        pre_tokens: 1000,
        post_tokens: 300,
        dropped_tokens: 700,
      },
    ]);
    expect(summary.client_versions).toEqual(['2.1.295']);
    expect(summary.title).toBe('Latest title');
    expect(summary.git_branch).toBe('feature');
  });

  it('counts typed prompts as turns, not an interrupt line or a task notification', async () => {
    const summary = await runFinalSummary('session-turns-text-rule', [
      userLine('first'),
      userLine([{ type: 'text', text: '[Request interrupted by user]' }]),
      userLine('<task-notification><task-id>t1</task-id></task-notification>'),
      userLine('second'),
    ]);

    expect(summary.turns).toBe(2);
  });

  it('excludes commands Claude Code marks local via a preceding caveat line, but still counts model-calling commands', async () => {
    const summary = await runFinalSummary('session-local-only-commands', [
      userLine('hello'),
      caveatLine(),
      userLine(commandText('context')),
      userLine('<local-command-stdout>ok</local-command-stdout>'),
      caveatLine(),
      userLine(commandText('usage')),
      userLine('<local-command-stdout>ok</local-command-stdout>'),
      userLine(commandText('compact')),
    ]);

    expect(summary.turns).toBe(2); // 'hello' + '/compact'; /context and /usage are marked local
  });

  it('leaves lines_* null when the transcript has no applied edit result', async () => {
    const summary = await runFinalSummary('session-no-edits', [
      userLine('hello'),
      usageLine({ uuid: 'uuid-1', messageId: 'msg-1', outputTokens: 50 }),
    ]);

    expect(summary.lines_added).toBeNull();
    expect(summary.lines_removed).toBeNull();
  });

  it('recomputes the signals from the whole file on a later pass (cumulative, not just new lines)', async () => {

    const sessionId = 'session-cumulative';
    const transcriptPath = writeTranscript('transcript-cumulative.jsonl', [userLine('first'), editResult]);
    await mainEvents(sessionId, transcriptPath, 'Stop');

    writeFileSync(transcriptPath, [userLine('first'), editResult, userLine('second'), editResult].map((l) => l + '\n').join(''));
    const events = parseAll(await mainEvents(sessionId, transcriptPath, 'SessionEnd'));
    const summary = events.filter((e) => e.type === 'agent.session.summary')[0];

    expect(summary.turns).toBe(2);
    expect(summary.lines_added).toBe(4);
    expect(summary.lines_removed).toBe(2);
  });
});

describe('openMainTranscriptPass — branch_counts', () => {
  it('counts user lines only, not assistant usage lines', async () => {

    const sessionId = 'session-branch-user-only';
    const transcriptPath = writeTranscript('transcript-branch-user-only.jsonl', [
      userLine('one', {}, 'feature'),
      usageLine({ uuid: 'uuid-1', messageId: 'msg-1', outputTokens: 50, gitBranch: 'main' }),
      usageLine({ uuid: 'uuid-2', messageId: 'msg-2', outputTokens: 50, gitBranch: 'main' }),
      userLine('two', {}, 'feature'),
    ]);

    const events = parseAll(await mainEvents(sessionId, transcriptPath, 'Stop'));
    const summary = events.filter((e) => e.type === 'agent.session.summary')[0];

    expect(summary.branch_counts).toEqual({ feature: 2 });
    expect(summary.branch_dominant).toBe('feature');
  });

  it('resolves a tied branch_dominant to the later branch', async () => {

    const sessionId = 'session-branch-tie';
    const transcriptPath = writeTranscript('transcript-branch-tie.jsonl', [
      userLine('one', {}, 'main'),
      userLine('two', {}, 'feature'),
    ]);

    const events = parseAll(await mainEvents(sessionId, transcriptPath, 'Stop'));
    const summary = events.filter((e) => e.type === 'agent.session.summary')[0];

    expect(summary.branch_dominant).toBe('feature');
  });
});

describe('openMainTranscriptPass — api_calls', () => {
  it("surfaces the session's full agent.usage.request record count on the summary event", async () => {

    const sessionId = 'session-api-calls';
    const transcriptPath = writeTranscript('transcript-api-calls.jsonl', [
      usageLine({ uuid: 'uuid-1', messageId: 'msg-1', outputTokens: 50 }),
      usageLine({ uuid: 'uuid-2', messageId: 'msg-2', outputTokens: 75 }),
    ]);

    const events = parseAll(await mainEvents(sessionId, transcriptPath, 'Stop'));
    const usageEvents = events.filter((e) => e.type === 'agent.usage.request');
    const summaryEvents = events.filter((e) => e.type === 'agent.session.summary');

    expect(summaryEvents).toHaveLength(1);
    expect(summaryEvents[0].api_calls).toBe(usageEvents.length);
    expect(summaryEvents[0].api_calls).toBe(2);
  });

  it('counts skill-scoped main-thread requests toward api_calls, same as plain main-thread ones', async () => {
    const sessionId = 'session-api-calls-skill';
    const transcriptPath = writeTranscript('transcript-api-calls-skill.jsonl', [
      skillAwareLine({ uuid: 'u1', messageId: 'msg-1', outputTokens: 10, skill: 'brainstorming' }),
      // Scoped 'skill' (brainstorming active since msg-1), but still a main-thread request.
      skillAwareLine({ uuid: 'u2', messageId: 'msg-2', outputTokens: 20 }),
    ]);

    const events = parseAll(await mainEvents(sessionId, transcriptPath, 'Stop'));
    const usageEvents = events.filter((e) => e.type === 'agent.usage.request');
    const summary = events.find((e) => e.type === 'agent.session.summary');

    expect(usageEvents.find((e) => e.message_id === 'msg-2')).toMatchObject({ scope_kind: 'skill' });
    expect(summary?.api_calls).toBe(usageEvents.length);
    expect(summary?.api_calls).toBe(2);
  });

  it('still excludes subagent-scoped (agent) requests from api_calls, even alongside skill-scoped main requests', async () => {
    const sessionId = 'session-api-calls-mixed-scopes';
    const mainTranscriptPath = writeTranscript(`${sessionId}.jsonl`, [
      skillAwareLine({ uuid: 'u1', messageId: 'msg-1', outputTokens: 10, skill: 'brainstorming' }),
      skillAwareLine({ uuid: 'u2', messageId: 'msg-2', outputTokens: 20 }),
    ]);
    writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'uuid-a1-1', messageId: 'msg-a1-1', outputTokens: 30 }),
    ]);

    const pass = await openSessionEndPass(sessionId, mainTranscriptPath, '/repo');
    await pass.finalize(true);

    const summary = pass.events.find((e) => e.type === 'agent.session.summary');
    // 2 main-thread requests (1 main + 1 skill); the subagent's request must not inflate this.
    expect(summary?.api_calls).toBe(2);
  });

  it('excludes a forked skill subagent\'s already-persisted requests from a later Stop summary (EPMCDME-15968 regression)', async () => {
    const sessionId = 'session-api-calls-forked-skill';
    const file = writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'uuid-a1-1', messageId: 'msg-a1-1', outputTokens: 30 }),
      usageLine({ uuid: 'uuid-a1-2', messageId: 'msg-a1-2', outputTokens: 40 }),
      usageLine({ uuid: 'uuid-a1-3', messageId: 'msg-a1-3', outputTokens: 50 }),
    ]);
    // A forked skill's subagent — its usage is persisted as scope_kind='skill' (same as a
    // main-thread inline skill) via its own SubagentStop, *before* the main Stop below runs.
    const subagentPass = await subagentEvents(sessionId, { ...file, skillName: 'code-review' });
    expect(subagentPass.filter((e) => e.type === 'agent.usage.request')).toHaveLength(3);

    const mainTranscriptPath = writeTranscript(`${sessionId}.jsonl`, [
      usageLine({ uuid: 'u1', messageId: 'msg-1', outputTokens: 10 }),
      usageLine({ uuid: 'u2', messageId: 'msg-2', outputTokens: 20 }),
    ]);
    const events = await mainEvents(sessionId, mainTranscriptPath, 'Stop');
    const summary = events.find((e) => e.type === 'agent.session.summary');

    // 2 main-thread requests only; the forked skill's 3 already-persisted subagent requests
    // (scope_kind='skill', but with their own agentId) must not inflate this.
    expect(summary?.api_calls).toBe(2);
  });
});

describe('openMainTranscriptPass — skill scoping', () => {
  it('scopes the request that invokes a Skill tool as main, scopes subsequent requests as skill, and clears on the next genuine user turn', async () => {

    const sessionId = 'session-skill-scope';
    const transcriptPath = writeTranscript('transcript-skill-scope.jsonl', [
      // The invoking turn itself still belongs to whatever was active before it (main, here).
      skillAwareLine({ uuid: 'u1', messageId: 'msg-1', outputTokens: 10, skill: 'brainstorming' }),
      // Now inside the skill's context.
      skillAwareLine({ uuid: 'u2', messageId: 'msg-2', outputTokens: 20 }),
      skillAwareLine({ uuid: 'u3', messageId: 'msg-3', outputTokens: 30 }),
      // A fresh user prompt leaves the skill context.
      userLine('new unrelated prompt'),
      skillAwareLine({ uuid: 'u4', messageId: 'msg-4', outputTokens: 40 }),
    ]);

    const events = await mainEvents(sessionId, transcriptPath, 'Stop');
    const usage = events.filter((e) => e.type === 'agent.usage.request');
    const byMessageId = (id: string): Record<string, unknown> => {
      const found = usage.find((e) => e.message_id === id);
      if (!found) throw new Error(`missing usage event for ${id}`);
      return found;
    };

    expect(byMessageId('msg-1')).toMatchObject({ scope_kind: 'main', scope_name: '' });
    expect(byMessageId('msg-2')).toMatchObject({ scope_kind: 'skill', scope_name: 'brainstorming' });
    expect(byMessageId('msg-3')).toMatchObject({ scope_kind: 'skill', scope_name: 'brainstorming' });
    expect(byMessageId('msg-4')).toMatchObject({ scope_kind: 'main', scope_name: '' });
  });

  it('switches scope_name when a second, different Skill is invoked while already inside one', async () => {

    const sessionId = 'session-skill-switch';
    const transcriptPath = writeTranscript('transcript-skill-switch.jsonl', [
      skillAwareLine({ uuid: 'u1', messageId: 'msg-1', outputTokens: 10, skill: 'brainstorming' }),
      skillAwareLine({ uuid: 'u2', messageId: 'msg-2', outputTokens: 20, skill: 'code-review' }),
      skillAwareLine({ uuid: 'u3', messageId: 'msg-3', outputTokens: 30 }),
    ]);

    const events = await mainEvents(sessionId, transcriptPath, 'Stop');
    const usage = events.filter((e) => e.type === 'agent.usage.request');

    // msg-1 invokes 'brainstorming' but is itself scoped by whatever was active before it (main).
    expect(usage.find((e) => e.message_id === 'msg-1')).toMatchObject({ scope_kind: 'main', scope_name: '' });
    // msg-2 invokes 'code-review' but is itself still scoped under 'brainstorming' (active since msg-1).
    expect(usage.find((e) => e.message_id === 'msg-2')).toMatchObject({ scope_kind: 'skill', scope_name: 'brainstorming' });
    expect(usage.find((e) => e.message_id === 'msg-3')).toMatchObject({ scope_kind: 'skill', scope_name: 'code-review' });
  });

  it('persists activeSkill across hook invocations (fresh CLI process per hook)', async () => {

    const sessionId = 'session-skill-persisted';
    const transcriptPath = writeTranscript('transcript-skill-persisted.jsonl', [
      skillAwareLine({ uuid: 'u1', messageId: 'msg-1', outputTokens: 10, skill: 'brainstorming' }),
    ]);
    await mainEvents(sessionId, transcriptPath, 'Stop');

    writeFileSync(
      transcriptPath,
      skillAwareLine({ uuid: 'u2', messageId: 'msg-2', outputTokens: 20 }) + '\n',
      { flag: 'a' }
    );
    const events = await mainEvents(sessionId, transcriptPath, 'Stop');
    const usage = events.filter((e) => e.type === 'agent.usage.request');

    expect(usage.find((e) => e.message_id === 'msg-2')).toMatchObject({ scope_kind: 'skill', scope_name: 'brainstorming' });
  });

  it.each([
    ['an inline skill', 'probe-skill'],
    ['a command', 'probe-cmd'],
  ])('scopes %s run as a slash command by Claude Code\'s attributionSkill mark', async (_kind, name) => {
    const sessionId = `session-slash-${name}`;
    const transcriptPath = writeTranscript(`transcript-slash-${name}.jsonl`, [
      userLine(commandText(name)),
      skillAwareLine({
        uuid: 'u1',
        messageId: 'msg-1',
        outputTokens: 10,
        requestedModel: 'claude-sonnet-5-5',
        attributionSkill: name,
      }),
    ]);

    const usage = (await mainEvents(sessionId, transcriptPath, 'Stop')).filter((e) => e.type === 'agent.usage.request');

    expect(usage.find((e) => e.message_id === 'msg-1')).toMatchObject({ scope_kind: 'skill', scope_name: name });
  });

  it('scopes a Skill-tool inline skill by the mark: the invoking line and a later unmarked line stay main', async () => {
    const sessionId = 'session-skill-tool-marked';
    const transcriptPath = writeTranscript('transcript-skill-tool-marked.jsonl', [
      skillAwareLine({ uuid: 'u1', messageId: 'msg-1', outputTokens: 10, skill: 'probe-skill', requestedModel: 'claude-haiku-5-5' }),
      skillAwareLine({
        uuid: 'u2',
        messageId: 'msg-2',
        outputTokens: 20,
        requestedModel: 'claude-haiku-5-5',
        attributionSkill: 'probe-skill',
      }),
      skillAwareLine({ uuid: 'u3', messageId: 'msg-3', outputTokens: 30, requestedModel: 'claude-haiku-5-5' }),
    ]);

    const usage = (await mainEvents(sessionId, transcriptPath, 'Stop')).filter((e) => e.type === 'agent.usage.request');

    expect(usage.find((e) => e.message_id === 'msg-1')).toMatchObject({ scope_kind: 'main', scope_name: '' });
    expect(usage.find((e) => e.message_id === 'msg-2')).toMatchObject({ scope_kind: 'skill', scope_name: 'probe-skill' });
    expect(usage.find((e) => e.message_id === 'msg-3')).toMatchObject({ scope_kind: 'main', scope_name: '' });
  });

  it('scopes a marked line without requestedModel (Claude Code 2.1.278-2.1.294) by its mark', async () => {
    const sessionId = 'session-mark-no-requested-model';
    const transcriptPath = writeTranscript('transcript-mark-no-requested-model.jsonl', [
      userLine(commandText('probe-skill')),
      skillAwareLine({ uuid: 'u1', messageId: 'msg-1', outputTokens: 10, attributionSkill: 'probe-skill' }),
    ]);

    const usage = (await mainEvents(sessionId, transcriptPath, 'Stop')).filter((e) => e.type === 'agent.usage.request');

    expect(usage.find((e) => e.message_id === 'msg-1')).toMatchObject({ scope_kind: 'skill', scope_name: 'probe-skill' });
  });
});

describe('openMainTranscriptPass — SessionEnd trigger', () => {
  it('returns a final-phase summary with an ended_at key present', async () => {

    const sessionId = 'session-end';
    const transcriptPath = writeTranscript('transcript-end.jsonl', [
      usageLine({ uuid: 'uuid-1', messageId: 'msg-1', outputTokens: 50 }),
    ]);

    const events = parseAll(await mainEvents(sessionId, transcriptPath, 'SessionEnd'));
    const summaryEvents = events.filter((e) => e.type === 'agent.session.summary');

    expect(summaryEvents).toHaveLength(1);
    expect(summaryEvents[0].is_final).toBe(true);
    expect(typeof summaryEvents[0].ended_at).toBe('string');
  });
});

describe('openMainTranscriptPass — missing transcript file', () => {
  it('resolves cleanly to an empty array, for a trigger that never emits a summary', async () => {
    const { loadParseState } = await import('../parse-state.js');

    const sessionId = 'session-missing-file';
    const missingPath = join(transcriptDir, 'does-not-exist.jsonl');

    await expect(mainEvents(sessionId, missingPath, 'PreCompact')).resolves.toEqual([]);

    const state = await loadParseState(sessionId);
    expect(state.mainOffset).toBe(0);
  });

  it('never throws even on Stop (which does attempt a full-file summary recompute)', async () => {

    const sessionId = 'session-missing-file-stop';
    const missingPath = join(transcriptDir, 'also-does-not-exist.jsonl');

    await expect(mainEvents(sessionId, missingPath, 'Stop')).resolves.toBeInstanceOf(Array);
  });
});

describe('openMainTranscriptPass — tool-call accumulation', () => {
  it('counts Edit/Write tool_use blocks into files_written/files_edited/files_changed on the Stop summary', async () => {

    const sessionId = 'session-tools';
    const toolLine = JSON.stringify({
      gitBranch: 'main',
      timestamp: '2026-10-01T00:00:00.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tool-1', name: 'Write', input: { file_path: '/repo/a.ts' } },
          { type: 'tool_use', id: 'tool-2', name: 'Edit', input: { file_path: '/repo/b.ts' } },
        ],
      },
    });
    const resultLine = JSON.stringify({
      gitBranch: 'main',
      timestamp: '2026-10-01T00:00:01.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tool-1', is_error: false },
          { type: 'tool_result', tool_use_id: 'tool-2', is_error: true },
        ],
      },
    });
    const transcriptPath = writeTranscript('transcript-tools.jsonl', [toolLine, resultLine]);

    const events = parseAll(await mainEvents(sessionId, transcriptPath, 'Stop'));

    const summary = events.find((e) => e.type === 'agent.session.summary');
    expect(summary).toBeDefined();
    expect(summary?.files_written).toBe(1);
    expect(summary?.files_edited).toBe(1);
    expect(summary?.files_changed).toBe(2);
    const tools = summary?.tools as Record<string, { calls: number; errors: number }>;
    expect(tools.Write).toEqual({ calls: 1, errors: 0 });
    expect(tools.Edit).toEqual({ calls: 1, errors: 1 });
    expect(summary?.tool_calls).toBe(2);
    expect(summary?.tool_errors).toBe(1);
    expect(summary?.tool_results).toBe(2);
  });

  describe('Agent calls in summary.agents (EPMCDME-15557)', () => {
    const agentCallLine = (id: string, subagentType: string): string =>
      JSON.stringify({
        gitBranch: 'main',
        timestamp: '2026-10-01T00:00:00.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id, name: 'Agent', input: { subagent_type: subagentType } }],
        },
      });
    const resultLine = (id: string, isError: boolean, content: string): string =>
      JSON.stringify({
        gitBranch: 'main',
        timestamp: '2026-10-01T00:00:01.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content }],
        },
      });
    const stopSummary = async (name: string, lines: string[]): Promise<Record<string, unknown> | undefined> => {
      const events = parseAll(await mainEvents(`session-${name}`, writeTranscript(`transcript-${name}.jsonl`, lines), 'Stop'));
      return events.find((e) => e.type === 'agent.session.summary');
    };

    it('excludes a denied Agent call from summary.agents', async () => {
      const summary = await stopSummary('agent-denied', [
        agentCallLine('tool-1', 'Explore'),
        resultLine('tool-1', true, 'QA-15557 deny'),
      ]);

      expect(summary?.agents).toEqual({});
      expect(summary?.tool_calls).toBe(1);
      expect(summary?.tool_errors).toBe(1);
    });

    it('counts only the allowed call when a denied and an allowed Agent run in one session', async () => {
      const summary = await stopSummary('agent-denied-and-allowed', [
        agentCallLine('tool-1', 'Explore'),
        resultLine('tool-1', true, 'QA-15557 deny'),
        agentCallLine('tool-2', 'Plan'),
        resultLine('tool-2', false, 'done'),
      ]);

      expect(summary?.agents).toEqual({ Plan: 1 });
    });

    it('does not count an Agent call whose result has not arrived yet', async () => {
      const summary = await stopSummary('agent-pending', [agentCallLine('tool-1', 'Explore')]);

      expect(summary?.agents).toEqual({});
    });

    it('counts the Agent call once its successful result is in the transcript', async () => {
      const summary = await stopSummary('agent-resolved', [
        agentCallLine('tool-1', 'Explore'),
        resultLine('tool-1', false, 'done'),
      ]);

      expect(summary?.agents).toEqual({ Explore: 1 });
    });
  });

  it('counts MultiEdit (file_path) and NotebookEdit (notebook_path) toward files_edited/files_changed, not files_written', async () => {

    const sessionId = 'session-tools-multiedit-notebook';
    const toolLine = JSON.stringify({
      gitBranch: 'main',
      timestamp: '2026-10-01T00:00:00.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tool-1', name: 'MultiEdit', input: { file_path: '/repo/a.ts', edits: [] } },
          { type: 'tool_use', id: 'tool-2', name: 'NotebookEdit', input: { notebook_path: '/repo/nb.ipynb' } },
        ],
      },
    });
    const transcriptPath = writeTranscript('transcript-multiedit-notebook.jsonl', [toolLine]);

    const events = await mainEvents(sessionId, transcriptPath, 'Stop');
    const summary = events.find((e) => e.type === 'agent.session.summary');

    expect(summary?.files_written).toBe(0);
    expect(summary?.files_edited).toBe(2);
    expect(summary?.files_changed).toBe(2);
    const tools = summary?.tools as Record<string, { calls: number; errors: number }>;
    expect(tools.MultiEdit).toEqual({ calls: 1, errors: 0 });
    expect(tools.NotebookEdit).toEqual({ calls: 1, errors: 0 });
  });
});

describe('openMainTranscriptPass — request identity', () => {
  const usageEventsOf = (events: ForwardedEvent[]): ForwardedEvent[] =>
    events.filter((e) => e.type === 'agent.usage.request');

  it('direct shape: merges the rows of one response into one event carrying request_id and message_id', async () => {

    const transcriptPath = writeTranscript('transcript-direct.jsonl', [
      usageLine({ uuid: 'u1', messageId: 'msg_a', requestId: 'req_a', outputTokens: 10 }),
      usageLine({ uuid: 'u2', messageId: 'msg_a', requestId: 'req_a', outputTokens: 40 }),
      usageLine({ uuid: 'u3', messageId: 'msg_b', requestId: 'req_b', outputTokens: 20 }),
    ]);

    const usage = usageEventsOf(await mainEvents('session-direct', transcriptPath, 'Stop'));

    expect(usage.map((e) => [e.request_id, e.message_id]).sort()).toEqual([
      ['req_a', 'msg_a'],
      ['req_b', 'msg_b'],
    ]);
    expect(usage.find((e) => e.request_id === 'req_a')?.output_tokens).toBe(40);
  });

  it('proxy shape: distinct message ids stay distinct events with an empty request_id', async () => {

    const transcriptPath = writeTranscript('transcript-proxy.jsonl', [
      usageLine({ uuid: 'u1', messageId: 'msg_bdrk_1', outputTokens: 10 }),
      usageLine({ uuid: 'u2', messageId: 'msg_bdrk_2', outputTokens: 20 }),
    ]);

    const usage = usageEventsOf(await mainEvents('session-proxy', transcriptPath, 'Stop'));

    expect(usage).toHaveLength(2);
    expect(usage.every((e) => e.request_id === '')).toBe(true);
    expect(usage.map((e) => e.message_id).sort()).toEqual(['msg_bdrk_1', 'msg_bdrk_2']);
  });

  it('mixed transcript: a request with requestId and one without are not merged', async () => {

    const transcriptPath = writeTranscript('transcript-mixed.jsonl', [
      usageLine({ uuid: 'u1', messageId: 'msg_a', requestId: 'req_a', outputTokens: 10 }),
      usageLine({ uuid: 'u2', messageId: 'msg_b', outputTokens: 20 }),
    ]);

    const usage = usageEventsOf(await mainEvents('session-mixed', transcriptPath, 'Stop'));

    expect(usage.map((e) => [e.request_id, e.message_id]).sort()).toEqual([
      ['', 'msg_b'],
      ['req_a', 'msg_a'],
    ]);
  });

  it('direct shape: summary api_calls counts a multi-row response once', async () => {

    const transcriptPath = writeTranscript('transcript-direct-summary.jsonl', [
      usageLine({ uuid: 'u1', messageId: 'msg_a', requestId: 'req_a', outputTokens: 10 }),
      usageLine({ uuid: 'u2', messageId: 'msg_a', requestId: 'req_a', outputTokens: 40 }),
      usageLine({ uuid: 'u3', messageId: 'msg_b', requestId: 'req_b', outputTokens: 20 }),
    ]);

    const events = await mainEvents('session-direct-summary', transcriptPath, 'Stop');
    const summary = events.find((e) => e.type === 'agent.session.summary');

    expect(summary?.api_calls).toBe(2);
    expect(summary?.models).toEqual(['claude-sonnet-4-5-20250929']);
  });

  it('direct shape: a reparse after a state reset yields the same request_id/message_id set', async () => {
    const { saveParseState, createParseState } = await import('../parse-state.js');

    const sessionId = 'session-direct-reparse';
    const transcriptPath = writeTranscript('transcript-direct-reparse.jsonl', [
      usageLine({ uuid: 'u1', messageId: 'msg_a', requestId: 'req_a', outputTokens: 10 }),
      usageLine({ uuid: 'u2', messageId: 'msg_a', requestId: 'req_a', outputTokens: 40 }),
      usageLine({ uuid: 'u3', messageId: 'msg_b', requestId: 'req_b', outputTokens: 20 }),
    ]);
    const idsOf = (events: ForwardedEvent[]): string[] =>
      usageEventsOf(events).map((e) => `${e.request_id}::${e.message_id}`).sort();

    const first = idsOf(await mainEvents(sessionId, transcriptPath, 'Stop'));
    await saveParseState(sessionId, createParseState());
    const second = idsOf(await mainEvents(sessionId, transcriptPath, 'Stop'));

    expect(first).toEqual(['req_a::msg_a', 'req_b::msg_b']);
    expect(second).toEqual(first);
  });
});

describe('openSubagentPass — request identity', () => {
  it('emits request_id and message_id on agent.usage.request events, merging rows of one response', async () => {

    const sessionId = 'session-sub-identity';
    const file = writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'u1', messageId: 'msg_a', requestId: 'req_a', outputTokens: 10 }),
      usageLine({ uuid: 'u2', messageId: 'msg_a', requestId: 'req_a', outputTokens: 40 }),
      usageLine({ uuid: 'u3', messageId: 'msg_bdrk_b', outputTokens: 20 }),
    ]);

    const events = await subagentEvents(sessionId, file);
    const usage = events.filter((e) => e.type === 'agent.usage.request');

    expect(usage.map((e) => [e.request_id, e.message_id]).sort()).toEqual([
      ['', 'msg_bdrk_b'],
      ['req_a', 'msg_a'],
    ]);
  });

  it('carries the SubagentFile.agentType through onto every agent.usage.request event, as both agent_type and scope_name (EPMCDME-15783)', async () => {

    const sessionId = 'session-sub-agent-type';
    const file = writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'u1', messageId: 'msg_a', outputTokens: 10 }),
    ]);

    const events = await subagentEvents(sessionId, { ...file, agentType: 'Explore' });
    const usage = events.filter((e) => e.type === 'agent.usage.request');

    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ agent_type: 'Explore', scope_kind: 'agent', scope_name: 'Explore' });
  });

  it('defaults agent_type and scope_name to empty when the SubagentFile has none', async () => {

    const sessionId = 'session-sub-no-agent-type';
    const file = writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'u1', messageId: 'msg_a', outputTokens: 10 }),
    ]);

    const events = await subagentEvents(sessionId, file);
    const usage = events.filter((e) => e.type === 'agent.usage.request');

    expect(usage[0]).toMatchObject({ agent_type: '', scope_kind: 'agent', scope_name: '' });
  });

  it('scopes a forked skill (SubagentFile.skillName set) as scope_kind=skill/scope_name=<skillName>, never scope_kind=agent (EPMCDME-15968)', async () => {

    const sessionId = 'session-sub-forked-skill';
    const file = writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'u1', messageId: 'msg_a', outputTokens: 10 }),
    ]);

    const events = await subagentEvents(sessionId, { ...file, agentType: 'general-purpose', skillName: 'code-review' });
    const usage = events.filter((e) => e.type === 'agent.usage.request');
    const subagentUsage = events.find((e) => e.type === 'agent.subagent.usage');

    // agent_type is kept as-is (still informative) — only scope_kind/scope_name change.
    expect(usage[0]).toMatchObject({ agent_type: 'general-purpose', scope_kind: 'skill', scope_name: 'code-review' });
    expect(subagentUsage?.usage).toEqual([
      expect.objectContaining({ scope_kind: 'skill', scope_name: 'code-review' }),
    ]);
  });

  it('falls back to agentType for scope_name when SubagentFile.skillName is an empty string, keeping scope_kind=agent consistent with scope_name (EPMCDME-15968 regression)', async () => {

    const sessionId = 'session-sub-empty-skill-name';
    const file = writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'u1', messageId: 'msg_a', outputTokens: 10 }),
    ]);

    const events = await subagentEvents(sessionId, { ...file, agentType: 'general-purpose', skillName: '' });
    const usage = events.filter((e) => e.type === 'agent.usage.request');

    expect(usage[0]).toMatchObject({ scope_kind: 'agent', scope_name: 'general-purpose' });
  });

  it('carries agentType onto agent.subagent.usage\'s usage[] rows as scope_name, matching the contract\'s (model, speed, inference_geo, service_tier, scope_kind, scope_name) grouping key (EPMCDME-15783)', async () => {

    const sessionId = 'session-sub-usage-scope-name';
    const file = writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'u1', messageId: 'msg_a', outputTokens: 10 }),
    ]);

    const events = await subagentEvents(sessionId, { ...file, agentType: 'Explore' });
    const subagentUsage = events.find((e) => e.type === 'agent.subagent.usage');

    expect(subagentUsage?.usage).toEqual([
      expect.objectContaining({ scope_kind: 'agent', scope_name: 'Explore' }),
    ]);
  });
});

describe('openSessionEndPass — subagent backstop (three subagents, one pre-advanced)', () => {
  it('skips the subagent whose own SubagentStop already covered its file, and backstops the rest', async () => {
    const sessionId = 'session-backstop';
    const mainTranscriptPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-main')]);

    const a1 = writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'uuid-a1-1', messageId: 'msg-a1-1', outputTokens: 10 }),
    ]);
    writeSubagentFixture(sessionId, 'a2', [
      usageLine({ uuid: 'uuid-a2-1', messageId: 'msg-a2-1', outputTokens: 20 }),
    ]);
    writeSubagentFixture(sessionId, 'a3', [
      usageLine({ uuid: 'uuid-a3-1', messageId: 'msg-a3-1', outputTokens: 30 }),
    ]);

    // Simulate a1's own SubagentStop having already fired and advanced its offset past its
    // content (and already forwarded its own agent.subagent.usage event once).
    await subagentEvents(sessionId, a1);

    const pass = await openSessionEndPass(sessionId, mainTranscriptPath, '/repo');
    await pass.finalize(true);

    const subagentUsageEvents = pass.events.filter((e) => e.type === 'agent.subagent.usage');
    // a1 is already covered, so it is never re-sent; a2 and a3 are backstopped. Never a
    // duplicate for a1, never a missing event for a2/a3.
    expect(subagentUsageEvents.map((e) => e.agent_id).sort()).toEqual(['a2', 'a3']);
  });
});

describe('openSubagentPass — no new bytes since last run', () => {
  it('returns zero new agent.usage.request events on a no-op reparse, but still exactly one agent.subagent.usage event summarizing unchanged cumulative usage', async () => {
    const { findSubagentFiles } = await import('../subagent-usage.js');

    const sessionId = 'session-no-new-bytes';
    const mainTranscriptPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-main')]);
    writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'uuid-a1-1', messageId: 'msg-a1-1', outputTokens: 10 }),
      usageLine({ uuid: 'uuid-a1-2', messageId: 'msg-a1-2', outputTokens: 20 }),
    ]);

    const [file] = await findSubagentFiles(mainTranscriptPath);

    const firstEvents = parseAll(await subagentEvents(sessionId, file));
    expect(firstEvents.filter((e) => e.type === 'agent.usage.request')).toHaveLength(2);
    expect(firstEvents.filter((e) => e.type === 'agent.subagent.usage')).toHaveLength(1);

    // Re-run on the same subagent file with no new content appended since the last call (its
    // offset is now at EOF).
    const secondEvents = parseAll(await subagentEvents(sessionId, file));
    const secondUsageRequests = secondEvents.filter((e) => e.type === 'agent.usage.request');
    const secondSubagentUsage = secondEvents.filter((e) => e.type === 'agent.subagent.usage');

    // No new lines means no new/touched openRequests keys at the agent.usage.request layer.
    expect(secondUsageRequests).toHaveLength(0);
    // But the agent.subagent.usage event is still returned exactly once, summarizing the same
    // cumulative (unchanged) usage — the file itself is non-empty, so this is not a phantom.
    expect(secondSubagentUsage).toHaveLength(1);
    const usage = secondSubagentUsage[0].usage as Array<Record<string, unknown>>;
    expect(usage[0].output_tokens).toBe(30);
    expect(secondSubagentUsage[0].api_calls).toBe(2);
  });
});

describe('openSubagentPass — missing subagent transcript file (phantom guard)', () => {
  it('resolves without throwing and returns no agent.subagent.usage event — a missing transcript has nothing real to summarize', async () => {

    const sessionId = 'session-subagent-missing';
    const missingSubagentFile = {
      agentId: 'ghost',
      filePath: join(transcriptDir, sessionId, 'subagents', 'agent-ghost.jsonl'),
    };

    const events = parseAll(
      await subagentEvents(sessionId, missingSubagentFile)
    );
    const usageRequestEvents = events.filter((e) => e.type === 'agent.usage.request');
    const subagentUsageEvents = events.filter((e) => e.type === 'agent.subagent.usage');

    expect(usageRequestEvents).toHaveLength(0);
    expect(subagentUsageEvents).toHaveLength(0);
  });
});

describe('openSubagentPass — empty subagent transcript file (phantom guard)', () => {
  it('returns no agent.subagent.usage event for a file with no parseable lines', async () => {

    const sessionId = 'session-subagent-empty';
    const emptyFile = writeSubagentFixture(sessionId, 'empty', []);

    const events = parseAll(await subagentEvents(sessionId, emptyFile));

    expect(events.filter((e) => e.type === 'agent.subagent.usage')).toHaveLength(0);
  });
});

describe('openSessionEndPass — backstop skip decision', () => {
  it('includes a subagent never seen before (no persisted offset)', async () => {
    const sessionId = 'session-backstop-needed-unseen';
    const mainTranscriptPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-main')]);
    writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'uuid-a1-1', messageId: 'msg-a1-1', outputTokens: 10 }),
    ]);

    const pass = await openSessionEndPass(sessionId, mainTranscriptPath, '/repo');
    await pass.finalize(true);

    expect(pass.events.filter((e) => e.type === 'agent.subagent.usage').map((e) => e.agent_id)).toEqual(['a1']);
  });

  it('excludes a subagent once a prior pass advanced its offset to the file\'s current size', async () => {
    const sessionId = 'session-backstop-already-reported';
    const mainTranscriptPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-main')]);
    const file = writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'uuid-a1-1', messageId: 'msg-a1-1', outputTokens: 10 }),
    ]);
    await subagentEvents(sessionId, file);

    const pass = await openSessionEndPass(sessionId, mainTranscriptPath, '/repo');
    await pass.finalize(true);

    expect(pass.events.filter((e) => e.type === 'agent.subagent.usage')).toHaveLength(0);
  });

  it('includes a subagent again once more content is appended after the last reported offset', async () => {
    const sessionId = 'session-backstop-grown';
    const mainTranscriptPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-main')]);
    const file = writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'uuid-a1-1', messageId: 'msg-a1-1', outputTokens: 10 }),
    ]);
    await subagentEvents(sessionId, file);

    writeFileSync(
      file.filePath,
      usageLine({ uuid: 'uuid-a1-2', messageId: 'msg-a1-2', outputTokens: 20 }) + '\n',
      { flag: 'a' }
    );

    const pass = await openSessionEndPass(sessionId, mainTranscriptPath, '/repo');
    await pass.finalize(true);

    expect(pass.events.filter((e) => e.type === 'agent.subagent.usage').map((e) => e.agent_id)).toEqual(['a1']);
  });
});

describe('commit-after-send: finalize(accepted)', () => {
  it('finalize(true) persists mainOffset and openRequests, so a second pass sees no new lines', async () => {
    const sessionId = 'session-finalize-accepted';
    const transcriptPath = writeTranscript('transcript-finalize-accepted.jsonl', [
      usageLine({ uuid: 'uuid-1', messageId: 'msg-1', outputTokens: 50 }),
    ]);

    const first = await openMainTranscriptPass(sessionId, transcriptPath, 'Stop');
    expect(first.events.filter((e) => e.type === 'agent.usage.request')).toHaveLength(1);
    await first.finalize(true);

    const second = await openMainTranscriptPass(sessionId, transcriptPath, 'Stop');
    await second.finalize(true);

    // No new lines since the committed offset, so no agent.usage.request is re-derived.
    expect(second.events.filter((e) => e.type === 'agent.usage.request')).toHaveLength(0);
  });

  it('finalize(false) leaves the offset untouched, so the next pass re-derives the same events', async () => {
    const sessionId = 'session-finalize-rejected';
    const transcriptPath = writeTranscript('transcript-finalize-rejected.jsonl', [
      usageLine({ uuid: 'uuid-1', messageId: 'msg-1', outputTokens: 50 }),
    ]);

    const first = await openMainTranscriptPass(sessionId, transcriptPath, 'Stop');
    const firstIds = first.events.filter((e) => e.type === 'agent.usage.request').map((e) => e.request_id);
    expect(firstIds).toHaveLength(1);
    await first.finalize(false); // the send failed — nothing committed

    const second = await openMainTranscriptPass(sessionId, transcriptPath, 'Stop');
    const secondIds = second.events.filter((e) => e.type === 'agent.usage.request').map((e) => e.request_id);
    await second.finalize(true);

    // The same line is read and derived again, because the offset never moved.
    expect(secondIds).toEqual(firstIds);
  });

  it('releases the lock on both finalize(true) and finalize(false), so the next pass never waits for it', async () => {
    const { acquireParseStateLock } = await import('../parse-state.js');
    const sessionId = 'session-finalize-lock';
    const transcriptPath = writeTranscript('transcript-finalize-lock.jsonl', [noUsageLine('uuid-main')]);

    const rejected = await openMainTranscriptPass(sessionId, transcriptPath, 'Stop');
    await rejected.finalize(false);
    const releaseAfterRejected = await acquireParseStateLock(sessionId); // would hang if still held
    await releaseAfterRejected();

    const accepted = await openMainTranscriptPass(sessionId, transcriptPath, 'Stop');
    await accepted.finalize(true);
    const releaseAfterAccepted = await acquireParseStateLock(sessionId);
    await releaseAfterAccepted();
  });

  it('releases the lock even when finalize throws while saving (a disk error does not leak it)', async () => {
    const parseState = await import('../parse-state.js');
    const sessionId = 'session-finalize-save-throws';
    const transcriptPath = writeTranscript('transcript-finalize-save-throws.jsonl', [noUsageLine('uuid-main')]);

    const saveSpy = vi
      .spyOn(parseState, 'saveParseState')
      .mockRejectedValueOnce(new Error('disk full'));

    const pass = await openMainTranscriptPass(sessionId, transcriptPath, 'Stop');
    await pass.finalize(true); // swallows the save error, never throws into the caller

    saveSpy.mockRestore();
    const release = await parseState.acquireParseStateLock(sessionId); // would hang if still held
    await release();
  });
});

describe('openSubagentPass — partial output_tokens (stop_reason null rows)', () => {
  it('flags requests that never received a stop_reason as partial and leaves finalized ones unflagged', async () => {
    const fixture = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'transcript-subagent-direct.jsonl'),
      'utf-8'
    ).trimEnd().split('\n');
    const sessionId = 'session-sub-partial';
    const file = writeSubagentFixture(sessionId, 'bg1', fixture);

    const events = await subagentEvents(sessionId, file);
    const usage = events.filter((e) => e.type === 'agent.usage.request');
    const byReq = Object.fromEntries(usage.map((e) => [e.request_id, e]));

    expect(byReq.req_s1).toMatchObject({ output_tokens: 3, output_tokens_partial: true });
    expect(byReq.req_s2).toMatchObject({ output_tokens: 8, output_tokens_partial: true });
    // streamed row (1) later finalized (300): max-merge keeps the final count, not partial.
    expect(byReq.req_s3).toMatchObject({ output_tokens: 300, output_tokens_partial: false });
    expect(byReq.req_s4).toMatchObject({ output_tokens: 457, output_tokens_partial: false });
    // a later row without stop_reason must not un-finalize a request that already has one.
    expect(byReq.req_s5).toMatchObject({ output_tokens: 50, output_tokens_partial: false });
    // API-error rows are retained in parse state but never emitted as usage requests.
    expect(byReq).not.toHaveProperty('req_s6');

    const summary = events.find((e) => e.type === 'agent.subagent.usage') as {
      api_calls: number;
      usage: Array<Record<string, unknown>>;
    };
    expect(summary.api_calls).toBe(5);
    expect(summary.usage[0]).toMatchObject({ output_tokens: 818, output_tokens_partial: true });
  });
});

const sessionEnvFixture = {
  provider: 'anthropic',
  api_host: 'api.anthropic.com',
  configured_model: 'claude-sonnet-5',
  effort: '',
  permission_mode: 'auto',
  output_style: '',
  plugins: {},
  mcp_servers: [] as string[],
  os: 'linux',
  arch: 'x64',
  node_version: 'v20.0.0',
  timezone: 'UTC',
  hostname_hash: 'deadbeef',
};

describe('openSessionStartPass', () => {
  it('derives no events of its own', async () => {
    const pass = await openSessionStartPass('session-start-no-events', 'sha-start', sessionEnvFixture);
    expect(pass.events).toEqual([]);
    expect(pass.gitHeadStart).toBe('sha-start');
    await pass.finalize(true);
  });

  it('finalize(true) persists git_head_start/sessionStartedAt so a later SessionEnd reads them back', async () => {
    const sessionId = 'session-start-accepted';
    const transcriptPath = writeTranscript('transcript-session-start-accepted.jsonl', [noUsageLine('uuid-main')]);

    const startPass = await openSessionStartPass(sessionId, 'sha-abc123', sessionEnvFixture);
    await startPass.finalize(true);

    const endPass = await openSessionEndPass(sessionId, transcriptPath, '/repo');
    expect(endPass.gitHeadStart).toBe('sha-abc123');
    expect(endPass.sessionStartedAt).not.toBe('');
    await endPass.finalize(true);
  });

  it('finalize(false) persists nothing, so a later SessionEnd falls back to empty start fields', async () => {
    const sessionId = 'session-start-rejected';
    const transcriptPath = writeTranscript('transcript-session-start-rejected.jsonl', [noUsageLine('uuid-main')]);

    const startPass = await openSessionStartPass(sessionId, 'sha-abc123', sessionEnvFixture);
    await startPass.finalize(false); // the send failed — nothing committed

    const endPass = await openSessionEndPass(sessionId, transcriptPath, '/repo');
    expect(endPass.gitHeadStart).toBe('');
    expect(endPass.sessionStartedAt).toBe('');
    await endPass.finalize(true);
  });

  it('a later SessionStart fire (e.g. source: compact/resume) does not overwrite the real session start', async () => {
    const sessionId = 'session-start-second-fire';
    const transcriptPath = writeTranscript('transcript-session-start-second-fire.jsonl', [noUsageLine('uuid-main')]);

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const firstPass = await openSessionStartPass(sessionId, 'sha-real-start', sessionEnvFixture);
      await firstPass.finalize(true);

      // A later SessionStart fire for the SAME session (compact/resume) resolves a different
      // HEAD and a later wall-clock time — neither should replace what was recorded first.
      vi.setSystemTime(new Date('2026-01-01T01:00:00.000Z'));
      const secondPass = await openSessionStartPass(sessionId, 'sha-after-compact', sessionEnvFixture);
      expect(secondPass.gitHeadStart).toBe('sha-real-start');
      await secondPass.finalize(true);
    } finally {
      vi.useRealTimers();
    }

    const endPass = await openSessionEndPass(sessionId, transcriptPath, '/repo');
    expect(endPass.gitHeadStart).toBe('sha-real-start');
    expect(endPass.sessionStartedAt).toBe('2026-01-01T00:00:00.000Z');
    await endPass.finalize(true);
  });

  it('also records the sessionEnvFields baseline for a later openSessionEnvCheckPass to diff against', async () => {
    const sessionId = 'session-start-env-baseline';
    const startPass = await openSessionStartPass(sessionId, 'sha-abc123', sessionEnvFixture);
    await startPass.finalize(true);

    // Nothing changed relative to the baseline just recorded -> cheap check finds no diff.
    resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
      effort: sessionEnvFixture.effort,
      permission_mode: sessionEnvFixture.permission_mode,
      os: sessionEnvFixture.os,
      arch: sessionEnvFixture.arch,
      node_version: sessionEnvFixture.node_version,
      timezone: sessionEnvFixture.timezone,
      hostname_hash: sessionEnvFixture.hostname_hash,
    });
    const check = await openSessionEnvCheckPass(sessionId, {
      effort: sessionEnvFixture.effort,
      permissionMode: sessionEnvFixture.permission_mode,
    });
    expect(check.sessionEnvFields).toBeNull();
    await check.finalize(true);
  });

  it('a later SessionStart fire merges onto the prior lastSessionEnvFields snapshot instead of overwriting it', async () => {
    const sessionId = 'session-start-env-merge';
    const firstFields = { ...sessionEnvFixture, effort: 'high', permission_mode: 'acceptEdits', configured_model: 'claude-opus-5' };
    const firstPass = await openSessionStartPass(sessionId, 'sha-1', firstFields);
    expect(firstPass.sessionEnvFields).toEqual(firstFields); // first fire: unchanged
    await firstPass.finalize(true);

    // Resume fire: fresh payload has empty effort/permission_mode/configured_model.
    const resumeFields = { ...sessionEnvFixture, effort: '', permission_mode: '', configured_model: '' };
    const secondPass = await openSessionStartPass(sessionId, 'sha-2', resumeFields);
    expect(secondPass.sessionEnvFields).toMatchObject({
      effort: 'high',
      permission_mode: 'acceptEdits',
      configured_model: 'claude-opus-5',
    });
    await secondPass.finalize(true);
  });

  it('a later SessionStart fire prefers its own non-empty permission_mode/configured_model over the prior snapshot', async () => {
    const sessionId = 'session-start-env-merge-prefers-own';
    const firstFields = { ...sessionEnvFixture, effort: 'high', permission_mode: 'acceptEdits', configured_model: 'claude-opus-5' };
    const firstPass = await openSessionStartPass(sessionId, 'sha-1', firstFields);
    await firstPass.finalize(true);

    const switchedFields = { ...sessionEnvFixture, effort: '', permission_mode: 'plan', configured_model: 'claude-sonnet-5' };
    const secondPass = await openSessionStartPass(sessionId, 'sha-2', switchedFields);
    expect(secondPass.sessionEnvFields).toMatchObject({
      effort: 'high', // still carried forward: SessionStart payload never has it
      permission_mode: 'plan', // fresh payload's own non-empty value wins
      configured_model: 'claude-sonnet-5',
    });
    await secondPass.finalize(true);
  });

  it('a Stop immediately after a compact/resume SessionStart finds no diff against the merged snapshot (no duplicate agent.session.env)', async () => {
    // End-to-end proof of ticket Expected-Result bullet 3: SessionStart's merge must leave the
    // baseline already correct, so the very next Stop's cheap check (openSessionEnvCheckPass,
    // no `full`) reports no change and therefore no second agent.session.env is ever built.
    const sessionId = 'session-start-env-merge-then-stop';
    const firstFields = { ...sessionEnvFixture, effort: 'high', permission_mode: 'acceptEdits', configured_model: 'claude-opus-5' };
    const firstPass = await openSessionStartPass(sessionId, 'sha-1', firstFields);
    await firstPass.finalize(true);

    // Compact/resume fire: fresh payload has empty effort/permission_mode/configured_model —
    // openSessionStartPass must merge these back onto `last` (same scenario as the first test above).
    const resumeFields = { ...sessionEnvFixture, effort: '', permission_mode: '', configured_model: '' };
    const secondPass = await openSessionStartPass(sessionId, 'sha-2', resumeFields);
    expect(secondPass.sessionEnvFields).toMatchObject({
      effort: 'high',
      permission_mode: 'acceptEdits',
      configured_model: 'claude-opus-5',
    });
    await secondPass.finalize(true);

    // Stop fires next, reporting the SAME real effort/permission_mode SessionStart's merge
    // already correctly captured — exactly what a genuine "nothing changed" Stop looks like.
    resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
      effort: 'high',
      permission_mode: 'acceptEdits',
      os: sessionEnvFixture.os,
      arch: sessionEnvFixture.arch,
      node_version: sessionEnvFixture.node_version,
      timezone: sessionEnvFixture.timezone,
      hostname_hash: sessionEnvFixture.hostname_hash,
    });
    const stopCheck = await openSessionEnvCheckPass(sessionId, { effort: 'high', permissionMode: 'acceptEdits' });
    expect(stopCheck.sessionEnvFields).toBeNull(); // sessionEnvFieldsEqual found no diff: no second agent.session.env
    await stopCheck.finalize(true);
  });
});

describe('openSessionEnvCheckPass', () => {
  beforeEach(() => {
    resolveSessionEnvFieldsMock.mockReset();
    resolveVolatileSessionEnvFieldsMock.mockReset();
  });

  it('returns null without recomputing anything when there is no baseline and no full input', async () => {
    const check = await openSessionEnvCheckPass('session-env-no-baseline', {
      effort: '',
      permissionMode: 'auto',
    });

    expect(check.sessionEnvFields).toBeNull();
    expect(resolveVolatileSessionEnvFieldsMock).not.toHaveBeenCalled();
    expect(resolveSessionEnvFieldsMock).not.toHaveBeenCalled();
    await check.finalize(true);
  });

  it('cheap path: merges a changed effort onto the baseline and persists only on finalize(true)', async () => {
    const sessionId = 'session-env-cheap-change';
    const startPass = await openSessionStartPass(sessionId, 'sha-1', sessionEnvFixture);
    await startPass.finalize(true);

    resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
      effort: 'high',
      permission_mode: sessionEnvFixture.permission_mode,
      os: sessionEnvFixture.os,
      arch: sessionEnvFixture.arch,
      node_version: sessionEnvFixture.node_version,
      timezone: sessionEnvFixture.timezone,
      hostname_hash: sessionEnvFixture.hostname_hash,
    });

    const check = await openSessionEnvCheckPass(sessionId, { effort: 'high', permissionMode: sessionEnvFixture.permission_mode });
    expect(check.sessionEnvFields).toMatchObject({ effort: 'high', configured_model: sessionEnvFixture.configured_model });
    await check.finalize(true);

    // A later check against the SAME now-persisted value finds no further diff.
    const second = await openSessionEnvCheckPass(sessionId, { effort: 'high', permissionMode: sessionEnvFixture.permission_mode });
    expect(second.sessionEnvFields).toBeNull();
    await second.finalize(true);
  });

  it('cheap path: finalize(false) leaves the baseline untouched, so the next check still sees the old diff', async () => {
    const sessionId = 'session-env-cheap-rejected';
    const startPass = await openSessionStartPass(sessionId, 'sha-1', sessionEnvFixture);
    await startPass.finalize(true);

    resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
      effort: 'high',
      permission_mode: sessionEnvFixture.permission_mode,
      os: sessionEnvFixture.os,
      arch: sessionEnvFixture.arch,
      node_version: sessionEnvFixture.node_version,
      timezone: sessionEnvFixture.timezone,
      hostname_hash: sessionEnvFixture.hostname_hash,
    });

    const first = await openSessionEnvCheckPass(sessionId, { effort: 'high', permissionMode: sessionEnvFixture.permission_mode });
    expect(first.sessionEnvFields).not.toBeNull();
    await first.finalize(false); // send failed — nothing committed

    const second = await openSessionEnvCheckPass(sessionId, { effort: 'high', permissionMode: sessionEnvFixture.permission_mode });
    expect(second.sessionEnvFields).not.toBeNull(); // still a diff against the un-updated baseline
    await second.finalize(true);
  });

  it('cheap path: an empty effort/permissionMode input (PreCompact/SessionEnd payload shape) keeps the baseline, not blanks it', async () => {
    const sessionId = 'session-env-cheap-empty-payload';
    const startPass = await openSessionStartPass(sessionId, 'sha-1', sessionEnvFixture);
    await startPass.finalize(true);

    // Mirrors resolveVolatileSessionEnvFields's real pass-through behavior for a payload
    // that carries neither field (PreCompact/SessionEnd never populate them).
    resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
      effort: '',
      permission_mode: '',
      os: sessionEnvFixture.os,
      arch: sessionEnvFixture.arch,
      node_version: sessionEnvFixture.node_version,
      timezone: sessionEnvFixture.timezone,
      hostname_hash: sessionEnvFixture.hostname_hash,
    });

    const check = await openSessionEnvCheckPass(sessionId, { effort: '', permissionMode: '' });

    expect(check.sessionEnvFields).toBeNull();
    await check.finalize(true);
  });

  it('cheap path: an empty effort/permissionMode input still lets a genuinely changed volatile field through', async () => {
    const sessionId = 'session-env-cheap-empty-payload-other-change';
    const startPass = await openSessionStartPass(sessionId, 'sha-1', sessionEnvFixture);
    await startPass.finalize(true);

    resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
      effort: '',
      permission_mode: '',
      os: sessionEnvFixture.os,
      arch: sessionEnvFixture.arch,
      node_version: sessionEnvFixture.node_version,
      timezone: 'Antarctica/Troll', // genuinely changed, unrelated to effort/permission_mode
      hostname_hash: sessionEnvFixture.hostname_hash,
    });

    const check = await openSessionEnvCheckPass(sessionId, { effort: '', permissionMode: '' });

    expect(check.sessionEnvFields).toMatchObject({
      effort: sessionEnvFixture.effort,
      permission_mode: sessionEnvFixture.permission_mode,
      timezone: 'Antarctica/Troll',
    });
    await check.finalize(true);
  });

  it('full path: builds a fresh baseline even with no prior snapshot, and always emits it', async () => {
    resolveSessionEnvFieldsMock.mockResolvedValue({ ...sessionEnvFixture, configured_model: 'claude-opus-5' });

    const check = await openSessionEnvCheckPass('session-env-full-no-baseline', {
      effort: '',
      permissionMode: 'auto',
      full: { cwd: '/repo', configuredModel: 'claude-opus-5' },
    });

    expect(check.sessionEnvFields).toMatchObject({ configured_model: 'claude-opus-5' });
    expect(resolveSessionEnvFieldsMock).toHaveBeenCalledWith('/repo', 'claude-opus-5', 'auto');
    await check.finalize(true);
  });

  it('builds a full env baseline on the first lifecycle check when SessionStart was missed', async () => {
    const sessionId = 'session-env-late-baseline';
    resolveSessionEnvFieldsMock.mockResolvedValue({
      ...sessionEnvFixture,
      configured_model: '',
      permission_mode: 'acceptEdits',
    });

    const first = await openSessionEnvCheckPass(sessionId, {
      effort: '',
      permissionMode: 'acceptEdits',
      cwd: '/repo',
    });

    expect(first.sessionEnvFields).toMatchObject({
      provider: 'anthropic',
      permission_mode: 'acceptEdits',
      configured_model: '',
    });
    expect(resolveSessionEnvFieldsMock).toHaveBeenCalledWith('/repo', '', 'acceptEdits');
    await first.finalize(true);

    resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
      effort: '',
      permission_mode: 'acceptEdits',
      os: sessionEnvFixture.os,
      arch: sessionEnvFixture.arch,
      node_version: sessionEnvFixture.node_version,
      timezone: sessionEnvFixture.timezone,
      hostname_hash: sessionEnvFixture.hostname_hash,
    });
    const next = await openSessionEnvCheckPass(sessionId, {
      effort: '',
      permissionMode: 'acceptEdits',
      cwd: '/repo',
    });

    expect(next.sessionEnvFields).toBeNull();
    await next.finalize(true);
  });

  it('full path: falls back to the last snapshot\'s configured_model when the trigger supplies none (ConfigChange)', async () => {
    const sessionId = 'session-env-full-fallback-model';
    const startPass = await openSessionStartPass(sessionId, 'sha-1', sessionEnvFixture);
    await startPass.finalize(true);

    resolveSessionEnvFieldsMock.mockResolvedValue({ ...sessionEnvFixture, output_style: 'concise' });

    const check = await openSessionEnvCheckPass(sessionId, {
      effort: '',
      permissionMode: sessionEnvFixture.permission_mode,
      full: { cwd: '/repo' }, // no configuredModel - ConfigChange doesn't carry one
    });

    expect(resolveSessionEnvFieldsMock).toHaveBeenCalledWith('/repo', sessionEnvFixture.configured_model, sessionEnvFixture.permission_mode);
    expect(check.sessionEnvFields).toMatchObject({ output_style: 'concise' });
    await check.finalize(true);
  });

  it('full path: an empty effort/permissionMode input (PostModelSwitch/ConfigChange payload shape) keeps the baseline, not blanks it', async () => {
    const sessionId = 'session-env-full-empty-payload';
    const startPass = await openSessionStartPass(sessionId, 'sha-1', sessionEnvFixture);
    await startPass.finalize(true);

    // ConfigChange/PostModelSwitch can fire with no effort/permission_mode in the hook payload;
    // the full recompute itself still surfaces some other genuinely changed field (output_style).
    resolveSessionEnvFieldsMock.mockResolvedValue({
      ...sessionEnvFixture,
      effort: '',
      permission_mode: '',
      output_style: 'concise',
    });

    const check = await openSessionEnvCheckPass(sessionId, {
      effort: '',
      permissionMode: '',
      full: { cwd: '/repo', configuredModel: sessionEnvFixture.configured_model },
    });

    expect(check.sessionEnvFields).toMatchObject({
      effort: sessionEnvFixture.effort,
      permission_mode: sessionEnvFixture.permission_mode,
      output_style: 'concise',
    });
    await check.finalize(true);
  });

  it('PostModelSwitch clears the previous effort when the new model has no effort level', async () => {
    const sessionId = 'session-env-model-switch-clears-effort';
    const startPass = await openSessionStartPass(sessionId, 'sha-1', {
      ...sessionEnvFixture,
      effort: 'high',
    });
    await startPass.finalize(true);

    resolveSessionEnvFieldsMock.mockResolvedValue({
      ...sessionEnvFixture,
      configured_model: 'claude-sonnet-5',
    });

    const check = await openSessionEnvCheckPass(sessionId, {
      effort: '',
      permissionMode: sessionEnvFixture.permission_mode,
      full: {
        cwd: '/repo',
        configuredModel: 'claude-sonnet-5',
        replaceEffort: true,
      },
    });

    expect(check.sessionEnvFields).toMatchObject({
      configured_model: 'claude-sonnet-5',
      effort: '',
    });
    await check.finalize(true);
  });

  it('full path: returns null when the full recompute matches the existing baseline exactly', async () => {
    const sessionId = 'session-env-full-unchanged';
    const startPass = await openSessionStartPass(sessionId, 'sha-1', sessionEnvFixture);
    await startPass.finalize(true);

    resolveSessionEnvFieldsMock.mockResolvedValue({ ...sessionEnvFixture, effort: '', permission_mode: sessionEnvFixture.permission_mode });

    const check = await openSessionEnvCheckPass(sessionId, {
      effort: '',
      permissionMode: sessionEnvFixture.permission_mode,
      full: { cwd: '/repo', configuredModel: sessionEnvFixture.configured_model },
    });

    expect(check.sessionEnvFields).toBeNull();
    await check.finalize(true);
  });
});

/**
 * Regression coverage: these hooks used to run their own pass and a separate
 * `openSessionEnvCheckPass` concurrently, both acquiring the same per-session lock from the same
 * process — the second acquisition always stalled for the full `PID_LOCK_WAIT_BUDGET_MS`. The fix
 * folds the env-check into the sibling pass's own already-held lock via `envCheck`.
 */
describe('envCheck fold-in — single lock acquisition (regression for the Stop/env-check deadlock)', () => {
  beforeEach(() => {
    resolveSessionEnvFieldsMock.mockReset();
    resolveVolatileSessionEnvFieldsMock.mockReset();
  });

  it('openMainTranscriptPass appends a changed agent.session.env record derived from envCheck, resolving almost instantly (no second lock wait)', async () => {
    const sessionId = 'session-envcheck-stop-changed';
    const transcriptPath = writeTranscript('transcript-envcheck-stop-changed.jsonl', [noUsageLine('uuid-main')]);

    const startPass = await openSessionStartPass(sessionId, 'sha-1', sessionEnvFixture);
    await startPass.finalize(true);

    resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
      effort: 'high',
      permission_mode: sessionEnvFixture.permission_mode,
      os: sessionEnvFixture.os,
      arch: sessionEnvFixture.arch,
      node_version: sessionEnvFixture.node_version,
      timezone: sessionEnvFixture.timezone,
      hostname_hash: sessionEnvFixture.hostname_hash,
    });

    const started = Date.now();
    const pass = await openMainTranscriptPass(sessionId, transcriptPath, 'Stop', {
      effort: 'high',
      permissionMode: sessionEnvFixture.permission_mode,
    });
    const elapsedMs = Date.now() - started;

    // The old double-lock-acquisition bug stalled for the full 10s PID_LOCK_WAIT_BUDGET_MS on every
    // Stop; a single acquisition resolves immediately regardless of machine speed.
    expect(elapsedMs).toBeLessThan(2_000);

    const envEvent = pass.events.find((e) => e.type === 'agent.session.env');
    expect(envEvent).toMatchObject({ session_id: sessionId, effort: 'high' });

    await pass.finalize(true);

    const { acquireParseStateLock } = await import('../parse-state.js');
    const release = await acquireParseStateLock(sessionId); // would hang if the pass's lock leaked
    await release();
  });

  it('openMainTranscriptPass omits the agent.session.env record when envCheck finds nothing changed', async () => {
    const sessionId = 'session-envcheck-stop-unchanged';
    const transcriptPath = writeTranscript('transcript-envcheck-stop-unchanged.jsonl', [noUsageLine('uuid-main')]);

    const startPass = await openSessionStartPass(sessionId, 'sha-1', sessionEnvFixture);
    await startPass.finalize(true);

    resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
      effort: sessionEnvFixture.effort,
      permission_mode: sessionEnvFixture.permission_mode,
      os: sessionEnvFixture.os,
      arch: sessionEnvFixture.arch,
      node_version: sessionEnvFixture.node_version,
      timezone: sessionEnvFixture.timezone,
      hostname_hash: sessionEnvFixture.hostname_hash,
    });

    const pass = await openMainTranscriptPass(sessionId, transcriptPath, 'Stop', {
      effort: sessionEnvFixture.effort,
      permissionMode: sessionEnvFixture.permission_mode,
    });

    expect(pass.events.some((e) => e.type === 'agent.session.env')).toBe(false);
    await pass.finalize(true);
  });

  it('a hook fire with no envCheck argument (PostCompact-style callers) behaves exactly as before — no agent.session.env ever appended', async () => {
    const sessionId = 'session-envcheck-omitted';
    const transcriptPath = writeTranscript('transcript-envcheck-omitted.jsonl', [noUsageLine('uuid-main')]);

    const startPass = await openSessionStartPass(sessionId, 'sha-1', sessionEnvFixture);
    await startPass.finalize(true);

    const pass = await openMainTranscriptPass(sessionId, transcriptPath, 'Stop');

    expect(pass.events.some((e) => e.type === 'agent.session.env')).toBe(false);
    expect(resolveVolatileSessionEnvFieldsMock).not.toHaveBeenCalled();
    await pass.finalize(true);
  });

  it('openSubagentPass folds envCheck into its own already-held lock and appends the changed record', async () => {
    const sessionId = 'session-envcheck-subagent';
    const file = writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'u1', messageId: 'msg_a', outputTokens: 10 }),
    ]);

    const startPass = await openSessionStartPass(sessionId, 'sha-1', sessionEnvFixture);
    await startPass.finalize(true);

    resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
      effort: 'high',
      permission_mode: sessionEnvFixture.permission_mode,
      os: sessionEnvFixture.os,
      arch: sessionEnvFixture.arch,
      node_version: sessionEnvFixture.node_version,
      timezone: sessionEnvFixture.timezone,
      hostname_hash: sessionEnvFixture.hostname_hash,
    });

    const started = Date.now();
    const pass = await openSubagentPass(sessionId, file, {
      effort: 'high',
      permissionMode: sessionEnvFixture.permission_mode,
    });
    const elapsedMs = Date.now() - started;

    expect(elapsedMs).toBeLessThan(2_000);
    expect(pass.events.find((e) => e.type === 'agent.session.env')).toMatchObject({ effort: 'high' });
    await pass.finalize(true);
  });

  it('openSessionEndPass folds envCheck into its own already-held lock and appends the changed record', async () => {
    const sessionId = 'session-envcheck-sessionend';
    const transcriptPath = writeTranscript('transcript-envcheck-sessionend.jsonl', [noUsageLine('uuid-main')]);

    const startPass = await openSessionStartPass(sessionId, 'sha-1', sessionEnvFixture);
    await startPass.finalize(true);

    resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
      effort: 'high',
      permission_mode: sessionEnvFixture.permission_mode,
      os: sessionEnvFixture.os,
      arch: sessionEnvFixture.arch,
      node_version: sessionEnvFixture.node_version,
      timezone: sessionEnvFixture.timezone,
      hostname_hash: sessionEnvFixture.hostname_hash,
    });

    const started = Date.now();
    const pass = await openSessionEndPass(sessionId, transcriptPath, '/repo', {
      effort: 'high',
      permissionMode: sessionEnvFixture.permission_mode,
    });
    const elapsedMs = Date.now() - started;

    expect(elapsedMs).toBeLessThan(2_000);
    expect(pass.events.find((e) => e.type === 'agent.session.env')).toMatchObject({ effort: 'high' });
    await pass.finalize(true);
  });

  it('openSessionEndPass with an empty-payload envCheck (SessionEnd never carries effort/permission_mode) appends no agent.session.env record', async () => {
    const sessionId = 'session-envcheck-sessionend-empty-payload';
    const transcriptPath = writeTranscript('transcript-envcheck-sessionend-empty-payload.jsonl', [noUsageLine('uuid-main')]);

    const startPass = await openSessionStartPass(sessionId, 'sha-1', sessionEnvFixture);
    await startPass.finalize(true);

    resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
      effort: '',
      permission_mode: '',
      os: sessionEnvFixture.os,
      arch: sessionEnvFixture.arch,
      node_version: sessionEnvFixture.node_version,
      timezone: sessionEnvFixture.timezone,
      hostname_hash: sessionEnvFixture.hostname_hash,
    });

    const pass = await openSessionEndPass(sessionId, transcriptPath, '/repo', {
      effort: '',
      permissionMode: '',
    });

    expect(pass.events.find((e) => e.type === 'agent.session.env')).toBeUndefined();
    await pass.finalize(true);
  });

  it('openSubagentPass with an empty-payload envCheck (SubagentStop may carry neither field) appends no agent.session.env record', async () => {
    const sessionId = 'session-envcheck-subagent-empty-payload';
    const file = writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'u1', messageId: 'msg_a', outputTokens: 10 }),
    ]);

    const startPass = await openSessionStartPass(sessionId, 'sha-1', sessionEnvFixture);
    await startPass.finalize(true);

    resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
      effort: '',
      permission_mode: '',
      os: sessionEnvFixture.os,
      arch: sessionEnvFixture.arch,
      node_version: sessionEnvFixture.node_version,
      timezone: sessionEnvFixture.timezone,
      hostname_hash: sessionEnvFixture.hostname_hash,
    });

    const pass = await openSubagentPass(sessionId, file, {
      effort: '',
      permissionMode: '',
    });

    expect(pass.events.find((e) => e.type === 'agent.session.env')).toBeUndefined();
    await pass.finalize(true);
  });

  it('finalize(false) leaves lastSessionEnvFields untouched, so the next check still sees the old diff (commit-after-send holds for the folded-in check too)', async () => {
    const sessionId = 'session-envcheck-rejected';
    const transcriptPath = writeTranscript('transcript-envcheck-rejected.jsonl', [noUsageLine('uuid-main')]);

    const startPass = await openSessionStartPass(sessionId, 'sha-1', sessionEnvFixture);
    await startPass.finalize(true);

    resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
      effort: 'high',
      permission_mode: sessionEnvFixture.permission_mode,
      os: sessionEnvFixture.os,
      arch: sessionEnvFixture.arch,
      node_version: sessionEnvFixture.node_version,
      timezone: sessionEnvFixture.timezone,
      hostname_hash: sessionEnvFixture.hostname_hash,
    });

    const first = await openMainTranscriptPass(sessionId, transcriptPath, 'Stop', {
      effort: 'high',
      permissionMode: sessionEnvFixture.permission_mode,
    });
    expect(first.events.some((e) => e.type === 'agent.session.env')).toBe(true);
    await first.finalize(false); // the send failed — nothing committed

    const second = await openMainTranscriptPass(sessionId, transcriptPath, 'Stop', {
      effort: 'high',
      permissionMode: sessionEnvFixture.permission_mode,
    });
    expect(second.events.some((e) => e.type === 'agent.session.env')).toBe(true); // still a diff
    await second.finalize(true);
  });

  it('ignores subagent models in the configured_model fallback until the main transcript provides a model', async () => {
    const sessionId = 'session-envcheck-model-fallback';
    const transcriptPath = writeTranscript('transcript-envcheck-model-fallback.jsonl', [
      usageLine({ uuid: 'u1', messageId: 'msg_a', outputTokens: 10, model: 'claude-opus-5' }),
    ]);
    const subagentFile = writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'u2', messageId: 'msg_b', outputTokens: 5, model: 'claude-haiku-4-5-20251001' }),
    ]);

    const startPass = await openSessionStartPass(sessionId, 'sha-1', { ...sessionEnvFixture, configured_model: '' });
    await startPass.finalize(true);

    resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
      effort: sessionEnvFixture.effort,
      permission_mode: sessionEnvFixture.permission_mode,
      os: sessionEnvFixture.os,
      arch: sessionEnvFixture.arch,
      node_version: sessionEnvFixture.node_version,
      timezone: sessionEnvFixture.timezone,
      hostname_hash: sessionEnvFixture.hostname_hash,
    });

    const subagentPass = await openSubagentPass(sessionId, { ...subagentFile, agentType: 'Explore' }, {
      effort: sessionEnvFixture.effort,
      permissionMode: sessionEnvFixture.permission_mode,
    });
    expect(subagentPass.events.find((e) => e.type === 'agent.session.env')).toBeUndefined();
    await subagentPass.finalize(true);

    const pass = await openMainTranscriptPass(sessionId, transcriptPath, 'Stop', {
      effort: sessionEnvFixture.effort,
      permissionMode: sessionEnvFixture.permission_mode,
    });

    expect(pass.events.find((e) => e.type === 'agent.session.env')).toMatchObject({ configured_model: 'claude-opus-5' });
    await pass.finalize(true);

    // Persisted, so a later check against the same baseline finds no further diff.
    const next = await openMainTranscriptPass(sessionId, transcriptPath, 'Stop', {
      effort: sessionEnvFixture.effort,
      permissionMode: sessionEnvFixture.permission_mode,
    });
    expect(next.events.some((e) => e.type === 'agent.session.env')).toBe(false);
    await next.finalize(true);
  });

  it('never falls back to the <synthetic> API-error placeholder model for configured_model', async () => {
    const sessionId = 'session-envcheck-model-fallback-synthetic';
    const transcriptPath = writeTranscript('transcript-envcheck-model-fallback-synthetic.jsonl', [
      usageLine({ uuid: 'u1', messageId: 'msg_a', outputTokens: 0, model: '<synthetic>', isApiErrorMessage: true }),
    ]);

    const startPass = await openSessionStartPass(sessionId, 'sha-1', { ...sessionEnvFixture, configured_model: '' });
    await startPass.finalize(true);

    resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
      effort: 'high', // force a genuine change so an env event is actually emitted to inspect
      permission_mode: sessionEnvFixture.permission_mode,
      os: sessionEnvFixture.os,
      arch: sessionEnvFixture.arch,
      node_version: sessionEnvFixture.node_version,
      timezone: sessionEnvFixture.timezone,
      hostname_hash: sessionEnvFixture.hostname_hash,
    });

    const pass = await openMainTranscriptPass(sessionId, transcriptPath, 'Stop', {
      effort: 'high',
      permissionMode: sessionEnvFixture.permission_mode,
    });

    expect(pass.events.find((e) => e.type === 'agent.session.env')).toMatchObject({ configured_model: '' });
    await pass.finalize(true);
  });

  it.each([
    ['older', '2026-10-01T00:00:00.000Z'],
    ['newer', '2026-10-01T00:00:02.000Z'],
  ])('takes the main line\'s model over a %s fork\'s', async (order, forkTimestamp) => {
    const sessionId = `session-fallback-fork-${order}`;
    const transcriptPath = writeTranscript('transcript-fallback-fork.jsonl', [
      usageLine({
        uuid: 'u1',
        messageId: 'msg_main',
        outputTokens: 10,
        model: 'claude-opus-5-5',
        requestedModel: 'claude-opus-5-5',
        timestamp: '2026-10-01T00:00:01.000Z',
      }),
    ]);
    const fork = writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'f1', messageId: 'msg_fork', outputTokens: 5, model: 'claude-haiku-5-5', timestamp: forkTimestamp }),
    ]);
    await startSessionWithoutModel(sessionId);
    const forkPass = await openSubagentPass(sessionId, { ...fork, agentType: 'general-purpose', skillName: 'probe-skill' });
    await forkPass.finalize(true);

    expect(await configuredModelAfterStop(sessionId, transcriptPath)).toBe('claude-opus-5-5');
  });

  it.each(['probe-skill', 'probe-cmd'])('ignores a newer %s line on its own model', async (mark) => {
    const sessionId = `session-fallback-marked-${mark}`;
    const transcriptPath = writeTranscript(`transcript-fallback-marked-${mark}.jsonl`, [
      usageLine({
        uuid: 'u1',
        messageId: 'msg_main',
        outputTokens: 10,
        model: 'claude-haiku-4-5-20251001',
        requestedModel: 'claude-haiku-5-5',
        timestamp: '2026-10-01T00:00:01.000Z',
      }),
      usageLine({
        uuid: 'u2',
        messageId: 'msg_skill',
        outputTokens: 10,
        model: 'claude-sonnet-4-5-20250929',
        requestedModel: 'claude-sonnet-5-5',
        attributionSkill: mark,
        timestamp: '2026-10-01T00:00:02.000Z',
      }),
    ]);
    await startSessionWithoutModel(sessionId);

    expect(await configuredModelAfterStop(sessionId, transcriptPath)).toBe('claude-haiku-5-5');
  });

  it('keeps configured_model empty while every request so far is skill-marked', async () => {
    const sessionId = 'session-fallback-only-marked';
    const transcriptPath = writeTranscript('transcript-fallback-only-marked.jsonl', [
      usageLine({
        uuid: 'u1',
        messageId: 'msg_skill',
        outputTokens: 10,
        model: 'claude-sonnet-4-5-20250929',
        requestedModel: 'claude-sonnet-5-5',
        attributionSkill: 'probe-skill',
      }),
    ]);
    await startSessionWithoutModel(sessionId);

    expect(await configuredModelAfterStop(sessionId, transcriptPath)).toBe('');
  });

  it('keeps configured_model empty on a resumed session whose only requests so far are a fork\'s', async () => {
    const sessionId = 'session-fallback-only-fork';
    const fork = writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 'f1', messageId: 'msg_fork', outputTokens: 5, model: 'claude-sonnet-5-5' }),
    ]);
    await startSessionWithoutModel(sessionId);

    const forkPass = await openSubagentPass(
      sessionId,
      { ...fork, agentType: 'general-purpose', skillName: 'probe-skill' },
      forcedEnvCheck
    );
    await forkPass.finalize(true);

    expect(forkPass.events.find((e) => e.type === 'agent.session.env')).toMatchObject({ configured_model: '' });
  });

  it.each([
    ['claude-opus-5-5[1m]', 'claude-opus-5-5', 'claude-opus-5-5[1m]'],
    ['claude-haiku-4-5-20251001', 'anthropic.claude-haiku-4-5-20251001-v1:0', 'claude-haiku-4-5-20251001'],
    [undefined, 'claude-opus-5', 'claude-opus-5'],
  ])('takes requestedModel %s over model %s', async (requestedModel, model, expected) => {
    const sessionId = `session-fallback-form-${model.replace(/:/g, '-')}`;
    const transcriptPath = writeTranscript('transcript-fallback-form.jsonl', [
      usageLine({ uuid: 'u1', messageId: 'msg_main', outputTokens: 10, model, requestedModel }),
    ]);
    await startSessionWithoutModel(sessionId);

    expect(await configuredModelAfterStop(sessionId, transcriptPath)).toBe(expected);
  });

  it('reads a stored request without requestedModel as empty and falls back to its model', async () => {
    const sessionId = 'session-fallback-stored-record';
    const transcriptPath = writeTranscript('transcript-fallback-stored-record.jsonl', [
      usageLine({ uuid: 'u1', messageId: 'msg_main', outputTokens: 10, model: 'claude-opus-5' }),
    ]);
    await startSessionWithoutModel(sessionId);
    await mainEvents(sessionId, transcriptPath, 'Stop');
    const statePath = join(codemieHome, 'analytics', 'state', `${sessionId}.json`);
    const state = JSON.parse(readFileSync(statePath, 'utf-8')) as {
      openRequests: Record<string, Record<string, unknown>>;
    };
    for (const req of Object.values(state.openRequests)) {
      delete req.requestedModel;
      delete req.attributionSkill;
    }
    writeFileSync(statePath, JSON.stringify(state), 'utf-8');

    expect(await configuredModelAfterStop(sessionId, transcriptPath)).toBe('claude-opus-5');
  });

  it('counts an old-format line the Skill tool scoped as skill', async () => {
    const sessionId = 'session-fallback-old-skill';
    const transcriptPath = writeTranscript('transcript-fallback-old-skill.jsonl', [
      skillToolUseLine('u1'),
      usageLine({ uuid: 'u2', messageId: 'msg_skill', outputTokens: 10, model: 'claude-sonnet-4-5-20250929' }),
    ]);
    await startSessionWithoutModel(sessionId);

    expect(await configuredModelAfterStop(sessionId, transcriptPath)).toBe('claude-sonnet-4-5-20250929');
  });

  it('takes a newer old-format skill-scoped line over an older plain main line', async () => {
    const sessionId = 'session-fallback-old-skill-newest';
    const transcriptPath = writeTranscript('transcript-fallback-old-skill-newest.jsonl', [
      usageLine({
        uuid: 'u1',
        messageId: 'msg_main',
        outputTokens: 10,
        model: 'claude-haiku-4-5-20251001',
        timestamp: '2026-10-01T00:00:01.000Z',
      }),
      skillToolUseLine('u2'),
      usageLine({
        uuid: 'u3',
        messageId: 'msg_skill',
        outputTokens: 10,
        model: 'claude-sonnet-4-5-20250929',
        timestamp: '2026-10-01T00:00:02.000Z',
      }),
    ]);
    await startSessionWithoutModel(sessionId);

    expect(await configuredModelAfterStop(sessionId, transcriptPath)).toBe('claude-sonnet-4-5-20250929');
  });

  it('takes the main line\'s model over a newer old-format fork\'s', async () => {
    const sessionId = 'session-fallback-old-fork';
    const transcriptPath = writeTranscript('transcript-fallback-old-fork.jsonl', [
      usageLine({
        uuid: 'u1',
        messageId: 'msg_main',
        outputTokens: 10,
        model: 'claude-opus-5',
        timestamp: '2026-10-01T00:00:01.000Z',
      }),
    ]);
    const fork = writeSubagentFixture(sessionId, 'a1', [
      usageLine({
        uuid: 'f1',
        messageId: 'msg_fork',
        outputTokens: 5,
        model: 'claude-haiku-4-5-20251001',
        timestamp: '2026-10-01T00:00:02.000Z',
      }),
    ]);
    await startSessionWithoutModel(sessionId);
    const forkPass = await openSubagentPass(sessionId, { ...fork, agentType: 'general-purpose', skillName: 'probe-skill' });
    await forkPass.finalize(true);

    expect(await configuredModelAfterStop(sessionId, transcriptPath)).toBe('claude-opus-5');
  });

  it('counts a stored skill-scoped request without attributionSkill and requestedModel', async () => {
    const sessionId = 'session-fallback-stored-skill';
    const transcriptPath = writeTranscript('transcript-fallback-stored-skill.jsonl', [
      skillToolUseLine('u1'),
      usageLine({ uuid: 'u2', messageId: 'msg_skill', outputTokens: 10, model: 'claude-sonnet-4-5-20250929' }),
    ]);
    await startSessionWithoutModel(sessionId);
    await mainEvents(sessionId, transcriptPath, 'Stop');
    const statePath = join(codemieHome, 'analytics', 'state', `${sessionId}.json`);
    const state = JSON.parse(readFileSync(statePath, 'utf-8')) as {
      openRequests: Record<string, Record<string, unknown>>;
    };
    for (const req of Object.values(state.openRequests)) {
      expect(req.scopeKind).toBe('skill');
      delete req.requestedModel;
      delete req.attributionSkill;
    }
    writeFileSync(statePath, JSON.stringify(state), 'utf-8');

    expect(await configuredModelAfterStop(sessionId, transcriptPath)).toBe('claude-sonnet-4-5-20250929');
  });
});

/** An assistant line that only invokes the `Skill` tool, with no usage of its own. */
function skillToolUseLine(uuid: string): string {
  return JSON.stringify({
    type: 'assistant',
    gitBranch: 'main',
    cwd: '/repo',
    timestamp: '2026-10-01T00:00:00.000Z',
    uuid,
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: `tool-${uuid}`, name: 'Skill', input: { skill: 'probe-skill' } }],
    },
  });
}

/** Env-check input whose `effort` differs from the SessionStart baseline, so a snapshot is emitted. */
const forcedEnvCheck = { effort: 'high', permissionMode: sessionEnvFixture.permission_mode };

/** A SessionStart that carries no model, the way a session resumed without the plugin starts. */
async function startSessionWithoutModel(sessionId: string): Promise<void> {
  const startPass = await openSessionStartPass(sessionId, 'sha-1', { ...sessionEnvFixture, configured_model: '' });
  await startPass.finalize(true);
  resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
    effort: 'high',
    permission_mode: sessionEnvFixture.permission_mode,
    os: sessionEnvFixture.os,
    arch: sessionEnvFixture.arch,
    node_version: sessionEnvFixture.node_version,
    timezone: sessionEnvFixture.timezone,
    hostname_hash: sessionEnvFixture.hostname_hash,
  });
}

/** `configured_model` of the `agent.session.env` a `Stop` pass emits with {@link forcedEnvCheck}. */
async function configuredModelAfterStop(sessionId: string, transcriptPath: string): Promise<unknown> {
  const pass = await openMainTranscriptPass(sessionId, transcriptPath, 'Stop', forcedEnvCheck);
  await pass.finalize(true);
  return pass.events.find((e) => e.type === 'agent.session.env')?.configured_model;
}

describe('api-request-blob lines', () => {
  const blob = (role: string, content: unknown): string =>
    JSON.stringify({ type: 'api-request-blob', sessionId: 'blob-session', hash: 'h', message: { role, content } });
  const typed = (type: 'user' | 'assistant', uuid: string, content: unknown): string =>
    JSON.stringify({
      type,
      uuid,
      gitBranch: 'feature',
      cwd: '/repo',
      timestamp: '2026-10-01T00:00:00.000Z',
      message: { role: type, content },
    });
  const asAssistant = (line: string): string => JSON.stringify({ type: 'assistant', ...JSON.parse(line) });
  const boundary = JSON.stringify({
    type: 'system',
    subtype: 'compact_boundary',
    timestamp: '2026-10-01T00:10:00.000Z',
    compactMetadata: { trigger: 'manual', preTokens: 1000, postTokens: 300, durationMs: 1000 },
  });

  const skillUse = { type: 'tool_use', id: 'toolu_skill', name: 'Skill', input: { skill: 'probe-skill' } };
  const skillResult = { type: 'tool_result', tool_use_id: 'toolu_skill', content: 'Launching skill: probe-skill' };
  const u1 = typed('user', 'u1', commandText('probe-skill'));
  const a1 = typed('assistant', 'a1', [{ type: 'text', text: 'ok' }]);
  const u2 = typed('user', 'u2', commandText('probe-cmd'));
  const a2 = typed('assistant', 'a2', [skillUse]);
  const u3 = typed('user', 'u3', [skillResult]);
  const head = [
    u1,
    blob('user', commandText('probe-skill')),
    a1,
    u2,
    blob('user', commandText('probe-cmd')),
    a2,
    blob('assistant', [skillUse]),
    u3,
    blob('user', [skillResult]),
  ];

  const summaryOf = (events: ForwardedEvent[]): ForwardedEvent => {
    const summary = events.find((e) => e.type === 'agent.session.summary');
    if (!summary) throw new Error('missing agent.session.summary');
    return summary;
  };

  it('counts each slash command, Skill call and tool result once on the Stop summary', async () => {
    const transcriptPath = writeTranscript('transcript-blob-main.jsonl', head);

    const summary = summaryOf(await mainEvents('session-blob-main', transcriptPath, 'Stop'));

    expect(summary.commands).toEqual(['probe-skill', 'probe-cmd']);
    expect(summary.skills).toEqual({ 'probe-skill': 1 });
    expect(summary.tool_calls).toBe(1);
    expect(summary.tool_results).toBe(1);
  });

  it('keeps the first copy of head lines re-written with the same uuid after a compaction', async () => {
    const transcriptPath = writeTranscript('transcript-blob-rewrite.jsonl', [...head, boundary, u1, a1, a2, u3]);

    const summary = summaryOf(await mainEvents('session-blob-rewrite', transcriptPath, 'Stop'));

    expect(summary.commands).toEqual(['probe-skill', 'probe-cmd']);
    expect(summary.primary_command).toBe('probe-skill');
    expect(summary.skills).toEqual({ 'probe-skill': 1 });
    expect(summary.tool_calls).toBe(1);
    expect(summary.tool_results).toBe(1);
  });

  it('skips re-written head lines arriving in a later incremental pass', async () => {
    const sessionId = 'session-blob-incremental';
    const first = userLine('first prompt', { uuid: 'p1' });
    const invoke = asAssistant(skillAwareLine({ uuid: 'r1', messageId: 'msg-1', outputTokens: 10, skill: 'probe-skill' }));
    const transcriptPath = writeTranscript('transcript-blob-incremental.jsonl', [
      first,
      invoke,
      asAssistant(skillAwareLine({ uuid: 'r2', messageId: 'msg-2', outputTokens: 20 })),
    ]);
    await mainEvents(sessionId, transcriptPath, 'Stop');

    appendFileSync(
      transcriptPath,
      [
        boundary,
        userLine('second prompt', { uuid: 'p2' }),
        first,
        invoke,
        asAssistant(skillAwareLine({ uuid: 'r3', messageId: 'msg-3', outputTokens: 30 })),
      ].map((l) => l + '\n').join(''),
      'utf-8'
    );
    const events = await mainEvents(sessionId, transcriptPath, 'Stop');

    expect(summaryOf(events).branch_counts).toEqual({ feature: 2 });
    const usage = events.filter((e) => e.type === 'agent.usage.request');
    expect(usage.map((e) => e.message_id)).toEqual(['msg-3']);
    expect(usage[0]).toMatchObject({ scope_kind: 'main', scope_name: '' });
  });

  it('leaves the summary unchanged on a second Stop pass with no new bytes', async () => {
    const sessionId = 'session-blob-noop';
    const transcriptPath = writeTranscript('transcript-blob-noop.jsonl', [...head, boundary, u1]);
    const first = summaryOf(await mainEvents(sessionId, transcriptPath, 'Stop'));

    const second = summaryOf(await mainEvents(sessionId, transcriptPath, 'Stop'));

    expect(first.commands).toEqual(['probe-skill', 'probe-cmd']);
    expect(first.branch_counts).toEqual({ feature: 3 });
    for (const field of ['commands', 'skills', 'tool_calls', 'tool_results', 'branch_counts']) {
      expect(second[field]).toEqual(first[field]);
    }
  });

  describe('a parse state saved before seenMessageUuids existed', () => {
    const headUser = userLine('first prompt', { uuid: 'u1' });
    const headSkill = asAssistant(
      skillAwareLine({ uuid: 'a1', messageId: 'msg-1', outputTokens: 10, skill: 'probe-skill' })
    );
    const tail = [
      boundary,
      headUser,
      headSkill,
      userLine('second prompt', { uuid: 'u2' }),
      asAssistant(skillAwareLine({ uuid: 'a2', messageId: 'msg-2', outputTokens: 20 })),
    ];

    it('seeds the seen uuids from the bytes before mainOffset', async () => {
      const { loadParseState, saveParseState } = await import('../parse-state.js');
      const sessionId = 'session-blob-legacy-state';
      const transcriptPath = writeTranscript('transcript-blob-legacy-state.jsonl', [headUser, headSkill]);
      await mainEvents(sessionId, transcriptPath, 'Stop');
      const { seenMessageUuids: _dropped, ...legacy } = await loadParseState(sessionId);
      expect(legacy.branchCounts).toEqual({ feature: 1 });
      await saveParseState(sessionId, legacy);
      appendFileSync(transcriptPath, tail.map((l) => l + '\n').join(''), 'utf-8');

      const events = await mainEvents(sessionId, transcriptPath, 'Stop');

      expect(summaryOf(events).branch_counts).toEqual({ feature: 2 });
      const usage = events.filter((e) => e.type === 'agent.usage.request');
      expect(usage.map((e) => e.message_id)).toEqual(['msg-2']);
      expect(usage[0]).toMatchObject({ scope_kind: 'main', scope_name: '' });
    });

    it('does not let a copied Skill call scope the next request as skill', async () => {
      const { loadParseState, saveParseState } = await import('../parse-state.js');
      const sessionId = 'session-blob-legacy-skill';
      const transcriptPath = writeTranscript('transcript-blob-legacy-skill.jsonl', [
        headUser,
        headSkill,
        userLine('third prompt', { uuid: 'u3' }),
        asAssistant(skillAwareLine({ uuid: 'a3', messageId: 'msg-3', outputTokens: 30 })),
      ]);
      await mainEvents(sessionId, transcriptPath, 'Stop');
      const { seenMessageUuids: _dropped, ...legacy } = await loadParseState(sessionId);
      expect(legacy.activeSkill).toBe('');
      await saveParseState(sessionId, legacy);
      const answer = asAssistant(skillAwareLine({ uuid: 'a4', messageId: 'msg-4', outputTokens: 40 }));
      appendFileSync(
        transcriptPath,
        [boundary, headUser, headSkill, answer].map((l) => l + '\n').join(''),
        'utf-8'
      );

      const events = await mainEvents(sessionId, transcriptPath, 'Stop');

      const usage = events.filter((e) => e.type === 'agent.usage.request');
      expect(usage.map((e) => e.message_id)).toEqual(['msg-4']);
      expect(usage[0]).toMatchObject({ scope_kind: 'main', scope_name: '' });
    });

    it('seeds nothing when the transcript is now shorter than mainOffset', async () => {
      const { loadParseState, saveParseState } = await import('../parse-state.js');
      const sessionId = 'session-blob-legacy-shrunk';
      const transcriptPath = writeTranscript('transcript-blob-legacy-shrunk.jsonl', [headUser, headSkill, ...tail]);
      await mainEvents(sessionId, transcriptPath, 'Stop');
      const { seenMessageUuids: _dropped, ...legacy } = await loadParseState(sessionId);
      expect(legacy.branchCounts).toEqual({ feature: 2 });
      await saveParseState(sessionId, legacy);
      writeTranscript('transcript-blob-legacy-shrunk.jsonl', [
        userLine('new prompt', { uuid: 'u-new' }),
        asAssistant(skillAwareLine({ uuid: 'a-new', messageId: 'msg-new', outputTokens: 5 })),
      ]);

      const events = await mainEvents(sessionId, transcriptPath, 'Stop');

      expect(summaryOf(events).branch_counts).toEqual({ feature: 3 });
      const usage = events.filter((e) => e.type === 'agent.usage.request');
      expect(usage.map((e) => e.message_id)).toEqual(['msg-new']);
    });

    it('seeds again on the pass after one that could not read the transcript', async () => {
      const { loadParseState, saveParseState } = await import('../parse-state.js');
      const sessionId = 'session-blob-legacy-missing';
      const transcriptPath = writeTranscript('transcript-blob-legacy-missing.jsonl', [headUser, headSkill]);
      await mainEvents(sessionId, transcriptPath, 'Stop');
      const { seenMessageUuids: _dropped, ...legacy } = await loadParseState(sessionId);
      expect(legacy.branchCounts).toEqual({ feature: 1 });
      await saveParseState(sessionId, legacy);
      rmSync(transcriptPath);

      await mainEvents(sessionId, transcriptPath, 'Stop');

      expect((await loadParseState(sessionId)).seenMessageUuids).toBeUndefined();
      writeTranscript('transcript-blob-legacy-missing.jsonl', [headUser, headSkill, ...tail]);

      const events = await mainEvents(sessionId, transcriptPath, 'Stop');

      expect(summaryOf(events).branch_counts).toEqual({ feature: 2 });
      const usage = events.filter((e) => e.type === 'agent.usage.request');
      expect(usage.map((e) => e.message_id)).toEqual(['msg-2']);
    });

    it('starts from an empty set at mainOffset 0', async () => {
      const { saveParseState, createParseState } = await import('../parse-state.js');
      const sessionId = 'session-blob-legacy-zero';
      await saveParseState(sessionId, createParseState());
      const transcriptPath = writeTranscript('transcript-blob-legacy-zero.jsonl', [headUser, headSkill, ...tail]);

      const events = await mainEvents(sessionId, transcriptPath, 'Stop');

      expect(summaryOf(events).branch_counts).toEqual({ feature: 2 });
      const usage = events.filter((e) => e.type === 'agent.usage.request');
      expect(usage.map((e) => e.message_id)).toEqual(['msg-1', 'msg-2']);
      expect(usage[1]).toMatchObject({ scope_kind: 'main', scope_name: '' });
    });
  });

  it('treats a stored non-array seen-uuid value as empty', async () => {
    const { saveParseState, createParseState } = await import('../parse-state.js');
    const sessionId = 'session-blob-bad-state';
    await saveParseState(sessionId, { ...createParseState(), seenMessageUuids: 42 as unknown as string[] });
    const line = userLine('prompt', { uuid: 'p1' });
    const transcriptPath = writeTranscript('transcript-blob-bad-state.jsonl', [line, line]);

    const summary = summaryOf(await mainEvents(sessionId, transcriptPath, 'Stop'));

    expect(summary.branch_counts).toEqual({ feature: 1 });
  });

  const readUse = { type: 'tool_use', id: 'toolu_read', name: 'Read', input: { file_path: '/repo/a.ts' } };
  const readResult = { type: 'tool_result', tool_use_id: 'toolu_read', content: 'file' };

  const subagentUsageOf = (events: ForwardedEvent[]): ForwardedEvent[] =>
    events.filter((e) => e.type === 'agent.subagent.usage');

  it('counts a subagent tool call once when a blob copies its tool_use', async () => {
    const sessionId = 'session-blob-fork';
    const file = writeSubagentFixture(sessionId, 'fork1', [
      typed('assistant', 's1', [readUse]),
      blob('assistant', [readUse]),
      typed('user', 's2', [readResult]),
      blob('user', [readResult]),
    ]);

    const [usage] = subagentUsageOf(await subagentEvents(sessionId, file));

    expect(usage).toMatchObject({ tool_calls: 1, tool_results: 1 });
  });

  it('treats a subagent file holding only blob lines as empty', async () => {
    const sessionId = 'session-blob-only';
    const file = writeSubagentFixture(sessionId, 'blobs', [blob('assistant', [readUse]), blob('user', [readResult])]);

    expect(subagentUsageOf(await subagentEvents(sessionId, file))).toHaveLength(0);
  });

  it('counts a re-written subagent assistant line once', async () => {
    const sessionId = 'session-blob-sub-rewrite';
    const toolLine = typed('assistant', 's1', [readUse]);
    const file = writeSubagentFixture(sessionId, 'rewrite', [toolLine, typed('user', 's2', [readResult]), toolLine]);

    const [usage] = subagentUsageOf(await subagentEvents(sessionId, file));

    expect(usage).toMatchObject({ tool_calls: 1 });
  });

  it('derives the same agent.usage.request records when blob lines are interleaved', async () => {
    const fixture = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'transcript-subagent-direct.jsonl'),
      'utf-8'
    ).trimEnd().split('\n');
    const sessionId = 'session-blob-partial';
    const file = writeSubagentFixture(
      sessionId,
      'bg-blob',
      fixture.flatMap((line) => [line, blob('assistant', [{ type: 'text', text: 'copy' }])])
    );

    const events = await subagentEvents(sessionId, file);
    const usage = events.filter((e) => e.type === 'agent.usage.request');
    const byReq = Object.fromEntries(usage.map((e) => [e.request_id, e]));

    expect(usage).toHaveLength(5);
    expect(byReq.req_s1).toMatchObject({ output_tokens: 3, output_tokens_partial: true });
    expect(byReq.req_s2).toMatchObject({ output_tokens: 8, output_tokens_partial: true });
    expect(byReq.req_s3).toMatchObject({ output_tokens: 300, output_tokens_partial: false });
    expect(byReq.req_s4).toMatchObject({ output_tokens: 457, output_tokens_partial: false });
    expect(byReq.req_s5).toMatchObject({ output_tokens: 50, output_tokens_partial: false });
    expect(byReq).not.toHaveProperty('req_s6');
  });
});

describe('subagent that may be a skill fork is deferred until provable (EPMCDME-16352)', () => {
  const skillCall = JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-skill', name: 'Skill', input: { skill: 'forkme' } }] },
  });
  const skillResult = JSON.stringify({
    type: 'user',
    toolUseResult: { agentId: 'fork1', status: 'forked' },
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-skill', content: 'done' }] },
  });
  const forkUsage = (): string[] => [usageLine({ uuid: 'uuid-f1', messageId: 'msg-f1', outputTokens: 10 })];
  const scopes = (events: Record<string, unknown>[]): string[] =>
    events.filter((e) => e.type === 'agent.usage.request').map((e) => `${e.scope_kind}:${e.scope_name}`);
  const lines = (...l: string[]): string => l.map((x) => `${x}\n`).join('');

  it('sends nothing for the fork until the Skill result names it, then only skill-scoped events, once', async () => {
    const sessionId = 'session-late-skill';
    const mainPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-m'), skillCall]);
    const fork = writeSubagentFixture(sessionId, 'fork1', forkUsage());

    // SubagentStop while the Skill call has no result: undecidable, so deferred - no event at all.
    const stop = await subagentEvents(sessionId, { ...fork, agentType: 'general-purpose', pending: true });
    expect(stop).toEqual([]);
    // A Stop with the evidence still missing keeps it deferred.
    expect(scopes(await mainEvents(sessionId, mainPath, 'Stop'))).toEqual([]);

    writeFileSync(mainPath, lines(noUsageLine('uuid-m'), skillCall, skillResult));
    const first = await mainEvents(sessionId, mainPath, 'Stop');
    expect(scopes(first)).toEqual(['skill:forkme']);
    expect(first.find((e) => e.type === 'agent.usage.request')).toMatchObject({ agent_id: 'fork1' });
    expect(first.find((e) => e.type === 'agent.subagent.usage')).toMatchObject({
      agent_id: 'fork1',
      description: '/forkme',
      usage: [expect.objectContaining({ scope_kind: 'skill', scope_name: 'forkme' })],
    });

    // Replay: nothing deferred any more.
    expect(scopes(await mainEvents(sessionId, mainPath, 'Stop'))).toEqual([]);
  });

  it('desktop ordering: a slash fork stopped before its /name line reaches the main transcript is sent once, skill-scoped, after the flush', async () => {
    const sessionId = 'session-desktop-slash';
    const queued = JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: '/forkme' });
    const slash = JSON.stringify({ type: 'user', promptId: 'p1', message: { role: 'user', content: '/forkme' } });
    const forkFirst = JSON.stringify({ type: 'user', promptId: 'p1', isMeta: true, isSidechain: true, message: { role: 'user', content: 'Base directory for this skill: x' } });
    const mainPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-m'), queued]);
    const fork = writeSubagentFixture(sessionId, 'fork1', [forkFirst, ...forkUsage()]);

    expect(await subagentEvents(sessionId, { ...fork, agentType: 'general-purpose', pending: true })).toEqual([]);
    expect(scopes(await mainEvents(sessionId, mainPath, 'Stop'))).toEqual([]); // the immediate Stop: still not flushed

    writeFileSync(mainPath, lines(noUsageLine('uuid-m'), queued, slash));
    const later = await mainEvents(sessionId, mainPath, 'Stop');
    expect(scopes(later)).toEqual(['skill:forkme']);
    expect(later.find((e) => e.type === 'agent.usage.request')).toMatchObject({ agent_id: 'fork1' });
    expect(scopes(await mainEvents(sessionId, mainPath, 'Stop'))).toEqual([]); // replay: nothing again
  });

  it('recovers a deferred subagent from the path its SubagentStop reported (outside the standard directory), at Stop and at SessionEnd', async () => {
    const sessionId = 'session-nonstandard-path';
    const mainPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-m'), skillCall]);
    const elsewhere = join(dirname(mainPath), 'elsewhere');
    mkdirSync(elsewhere, { recursive: true });
    const filePath = join(elsewhere, 'agent-fork1.jsonl');
    writeFileSync(filePath, lines(...forkUsage()));
    const stopped = { agentId: 'fork1', filePath, agentType: 'general-purpose', pending: true };

    expect(await subagentEvents(sessionId, stopped)).toEqual([]);
    expect(scopes(await mainEvents(sessionId, mainPath, 'Stop'))).toEqual([]);
    writeFileSync(mainPath, lines(noUsageLine('uuid-m'), skillCall, skillResult));
    const settled = await mainEvents(sessionId, mainPath, 'Stop');
    expect(scopes(settled)).toEqual(['skill:forkme']);
    expect(settled.find((e) => e.type === 'agent.usage.request')).toMatchObject({ agent_id: 'fork1' });
    expect(scopes(await mainEvents(sessionId, mainPath, 'Stop'))).toEqual([]);

    // Never proven: the SessionEnd backstop still finds the same path and ends it as an agent, once.
    const other = 'session-nonstandard-final';
    const main2 = writeTranscript(`${other}.jsonl`, [noUsageLine('uuid-m'), skillCall]);
    await subagentEvents(other, { ...stopped, agentId: 'ag9' });
    const end = await openSessionEndPass(other, main2, '/repo');
    await end.finalize(true);
    expect(scopes(end.events)).toEqual(['agent:general-purpose']);
    expect(end.events.find((e) => e.type === 'agent.usage.request')).toMatchObject({ agent_id: 'ag9' });
    expect(scopes((await openSessionEndPass(other, main2, '/repo')).events)).toEqual([]);
  });

  describe('resolved subagent whose file has no content yet, outside discovery (CR-005 sibling)', () => {
    const elsewhere = (name: string): string => {
      const d = join(transcriptDir, 'elsewhere');
      mkdirSync(d, { recursive: true });
      return join(d, name);
    };
    const totalOut = (events: Record<string, unknown>[]): number =>
      events
        .filter((e) => e.type === 'agent.usage.request')
        .reduce((n, e) => n + (e.output_tokens as number), 0);
    const usageTotals = (events: Record<string, unknown>[]): unknown =>
      (events.find((e) => e.type === 'agent.subagent.usage')?.usage as { scope_kind: string; scope_name: string; output_tokens: number }[])?.map(
        (u) => `${u.scope_kind}:${u.scope_name}:${u.output_tokens}`
      );

    it.each([
      ['missing', undefined],
      ['empty', ''],
      ['partial line', '{"type":"user"'],
    ])('keeps the skill candidate while the file is %s, sends skill-scoped usage when it arrives (Stop, then clean SessionEnd sends nothing more)', async (_n, initial) => {
      const sessionId = `session-late-file-${_n.replace(' ', '-')}`;
      const mainPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-m'), skillCall, skillResult]);
      const filePath = elsewhere(`agent-${sessionId}.jsonl`);
      if (initial !== undefined) writeFileSync(filePath, initial);
      const stopped = { agentId: 'fork1', filePath, agentType: 'general-purpose', skillName: 'forkme' };

      expect(await subagentEvents(sessionId, stopped)).toEqual([]);
      expect(scopes(await mainEvents(sessionId, mainPath, 'Stop'))).toEqual([]); // still no content: stays

      writeFileSync(filePath, lines(...forkUsage()));
      const later = await mainEvents(sessionId, mainPath, 'Stop');
      expect(scopes(later)).toEqual(['skill:forkme']);
      expect(totalOut(later)).toBe(10);
      expect(usageTotals(later)).toEqual(['skill:forkme:10']);

      const end = await openSessionEndPass(sessionId, mainPath, '/repo');
      await end.finalize(true);
      expect(scopes(end.events)).toEqual([]);
    });

    it('a clean SessionEnd right after the file arrives (no Stop between) still sends it skill-scoped', async () => {
      const sessionId = 'session-late-file-end';
      const mainPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-m'), skillCall, skillResult]);
      const filePath = elsewhere('agent-late-end.jsonl');
      await subagentEvents(sessionId, { agentId: 'fork1', filePath, agentType: 'general-purpose', skillName: 'forkme' });
      writeFileSync(filePath, lines(...forkUsage()));
      const end = await openSessionEndPass(sessionId, mainPath, '/repo');
      await end.finalize(true);
      expect(scopes(end.events)).toEqual(['skill:forkme']);
      expect(totalOut(end.events)).toBe(10);
      expect(scopes((await openSessionEndPass(sessionId, mainPath, '/repo')).events)).toEqual([]);
    });

    it('a resolved ordinary agent outside discovery is retained the same way, with its agent scope', async () => {
      const sessionId = 'session-late-file-agent';
      const mainPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-m')]);
      const filePath = elsewhere('agent-late-ag.jsonl');
      await subagentEvents(sessionId, { agentId: 'ag1', filePath, agentType: 'general-purpose' });
      writeFileSync(filePath, lines(...forkUsage()));
      const later = await mainEvents(sessionId, mainPath, 'Stop');
      expect(scopes(later)).toEqual(['agent:general-purpose']);
      expect(totalOut(later)).toBe(10);
    });

    // A prefix that parses (a user line, a request cut before its newline, one request of several) is
    // not proof that the file is complete: the path must stay registered until SessionEnd.
    const requests = (events: Record<string, unknown>[]): string[] =>
      events
        .filter((e) => e.type === 'agent.usage.request')
        .map((e) => `${e.scope_kind}:${e.scope_name}:${e.output_tokens}`);
    const u1 = (): string => usageLine({ uuid: 'uuid-f1', messageId: 'msg-f1', outputTokens: 10 });
    const u2 = (): string => usageLine({ uuid: 'uuid-f2', messageId: 'msg-f2', outputTokens: 7 });

    describe.each([
      ['a complete user line only', () => `${noUsageLine('uuid-u0')}\n`, () => `${u1()}\n`, [], ['skill:forkme:10'], 10],
      ['one usage object without its trailing newline', () => u1(), () => '\n', [], ['skill:forkme:10'], 10],
      ['one consumed request, another arrives later', () => `${u1()}\n`, () => `${u2()}\n`, ['skill:forkme:10'], ['skill:forkme:7'], 17],
    ] as const)('prefix: %s', (_name, initial, rest, atStop, afterRest, total) => {
      const arrange = async (id: string) => {
        const sessionId = `session-prefix-${id}`;
        const mainPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-m'), skillCall, skillResult]);
        const filePath = elsewhere(`agent-${sessionId}.jsonl`);
        writeFileSync(filePath, initial());
        const stopped = await subagentEvents(sessionId, { agentId: 'fork1', filePath, agentType: 'general-purpose', skillName: 'forkme' });
        expect(requests(stopped)).toEqual(atStop); // proven usage is not withheld
        appendFileSync(filePath, rest());
        return { sessionId, mainPath };
      };
      const cumulative = (events: Record<string, unknown>[]): number =>
        (events.find((e) => e.type === 'agent.subagent.usage')?.usage as { output_tokens: number }[]).reduce((n, u) => n + u.output_tokens, 0);

      it('a later Stop sends only what is new, once; a clean SessionEnd then sends nothing', async () => {
        const { sessionId, mainPath } = await arrange(`stop-${_name.length}`);
        const later = await mainEvents(sessionId, mainPath, 'Stop');
        expect(requests(later)).toEqual(afterRest);
        expect(cumulative(later)).toBe(total);
        expect(requests(await mainEvents(sessionId, mainPath, 'Stop'))).toEqual([]);
        const end = await openSessionEndPass(sessionId, mainPath, '/repo');
        await end.finalize(true);
        expect(requests(end.events)).toEqual([]);
      });

      it('a clean SessionEnd with no Stop in between still sends it', async () => {
        const { sessionId, mainPath } = await arrange(`end-${_name.length}`);
        const end = await openSessionEndPass(sessionId, mainPath, '/repo');
        await end.finalize(true);
        expect(requests(end.events)).toEqual(afterRest);
        expect(cumulative(end.events)).toBe(total);
      });

      it('a failed send keeps the candidate: the retry sends the same requests once', async () => {
        const { sessionId, mainPath } = await arrange(`retry-${_name.length}`);
        const failed = await openMainTranscriptPass(sessionId, mainPath, 'Stop');
        expect(requests(failed.events)).toEqual(afterRest);
        await failed.finalize(false);
        const retry = await openMainTranscriptPass(sessionId, mainPath, 'Stop');
        expect(requests(retry.events)).toEqual(afterRest);
        await retry.finalize(true);
        expect(requests(await mainEvents(sessionId, mainPath, 'Stop'))).toEqual([]);
      });
    });

    it('a failed send of the settling pass keeps the candidate: the retry sends it once', async () => {
      const sessionId = 'session-late-file-retry';
      const mainPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-m'), skillCall, skillResult]);
      const filePath = elsewhere('agent-late-retry.jsonl');
      await subagentEvents(sessionId, { agentId: 'fork1', filePath, agentType: 'general-purpose', skillName: 'forkme' });
      writeFileSync(filePath, lines(...forkUsage()));
      const failed = await openMainTranscriptPass(sessionId, mainPath, 'Stop');
      expect(scopes(failed.events)).toEqual(['skill:forkme']);
      await failed.finalize(false);
      const retry = await openMainTranscriptPass(sessionId, mainPath, 'Stop');
      expect(scopes(retry.events)).toEqual(['skill:forkme']);
      await retry.finalize(true);
      expect(scopes(await mainEvents(sessionId, mainPath, 'Stop'))).toEqual([]);
    });
  });

  it('registers every resolved subagent as settled; late bytes of an ordinary standard-directory agent are delivered at the next Stop, once, before SessionEnd', async () => {
    const { loadParseState } = await import('../parse-state.js');
    const sessionId = 'session-registry-scope';
    const mainPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-m'), skillCall, skillResult]);
    const plainUser = JSON.stringify({ type: 'user', uuid: 'u-plain', promptId: 'p9', message: { role: 'user', content: 'go' } });
    const plain = writeSubagentFixture(sessionId, 'plain', [plainUser], { agentType: 'general-purpose' });
    const fork = writeSubagentFixture(sessionId, 'fork1', forkUsage(), { agentType: 'general-purpose' });
    const outside = join(transcriptDir, 'elsewhere');
    mkdirSync(outside, { recursive: true });
    const outsidePath = join(outside, 'agent-out1.jsonl');
    writeFileSync(outsidePath, lines(noUsageLine('uuid-o')));

    const resolved = { agentType: 'general-purpose' };
    await openSubagentPass(sessionId, { ...plain, ...resolved }).then((p) => p.finalize(true));
    await openSubagentPass(sessionId, { ...fork, ...resolved, skillName: 'forkme' }).then((p) => p.finalize(true));
    await openSubagentPass(sessionId, { agentId: 'out1', filePath: outsidePath, ...resolved }).then((p) => p.finalize(true));
    const registry = (await loadParseState(sessionId)).deferredSubagentFiles ?? {};
    expect(Object.keys(registry).sort()).toEqual(['fork1', 'out1', 'plain']);
    expect(registry.plain).toMatchObject({ settled: true, promptId: 'p9' });
    expect(registry.fork1.skillName).toBe('forkme'); // positive evidence kept

    appendFileSync(plain.filePath, lines(usageLine({ uuid: 'uuid-plain', messageId: 'msg-plain', outputTokens: 4 })));
    const stop = await openMainTranscriptPass(sessionId, mainPath, 'Stop');
    expect(scopes(stop.events)).toEqual(['agent:general-purpose']);
    expect(stop.events.find((e) => e.type === 'agent.usage.request')).toMatchObject({ agent_id: 'plain', output_tokens: 4 });
    await stop.finalize(true);
    // Delivered once: neither the next Stop nor SessionEnd resends it.
    expect(scopes(await mainEvents(sessionId, mainPath, 'Stop'))).toEqual([]);
    const end = await openSessionEndPass(sessionId, mainPath, '/repo');
    await end.finalize(true);
    expect(scopes(end.events)).toEqual([]);
  });

  it.each(['StopFailure', 'PreCompact'] as const)(
    '%s also delivers late bytes of a settled ordinary agent; a rejected send is retried, then not repeated',
    async (trigger) => {
      const sessionId = `session-settled-${trigger}`;
      const mainPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-m')]);
      const plainUser = JSON.stringify({ type: 'user', uuid: 'u-p', promptId: 'p1', message: { role: 'user', content: 'go' } });
      const plain = writeSubagentFixture(sessionId, 'plain', [plainUser], { agentType: 'general-purpose', toolUseId: 'tu-none' });
      await subagentEvents(sessionId, { ...plain, agentType: 'general-purpose' });
      appendFileSync(plain.filePath, lines(usageLine({ uuid: 'uuid-pl', messageId: 'msg-pl', outputTokens: 6 })));
      const failed = await openMainTranscriptPass(sessionId, mainPath, trigger);
      expect(scopes(failed.events)).toEqual(['agent:general-purpose']);
      await failed.finalize(false);
      const retry = await openMainTranscriptPass(sessionId, mainPath, trigger);
      expect(scopes(retry.events)).toEqual(['agent:general-purpose']);
      await retry.finalize(true);
      expect(scopes(await mainEvents(sessionId, mainPath, trigger))).toEqual([]);
    }
  );

  it('state saved before the settled flag (legacy entry) is still resolved, then settled', async () => {
    const { loadParseState } = await import('../parse-state.js');
    const sessionId = 'session-legacy-registry';
    const mainPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-m'), skillCall, skillResult]);
    const fork = writeSubagentFixture(sessionId, 'fork1', forkUsage(), { agentType: 'general-purpose' });
    await subagentEvents(sessionId, { ...fork, agentType: 'general-purpose', pending: true }); // legacy shape: no settled
    const stop = await openMainTranscriptPass(sessionId, mainPath, 'Stop');
    expect(scopes(stop.events)).toEqual(['skill:forkme']);
    await stop.finalize(true);
    expect((await loadParseState(sessionId)).deferredSubagentFiles?.fork1).toMatchObject({ settled: true, skillName: 'forkme' });
  });

  it('an old unanswered Skill call keeps a promptless, metadata-less child pending (no turn can be trusted); an error result closes it', async () => {
    const sessionId = 'session-orphan-skill';
    const orphan = JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-orphan', name: 'Skill', input: { skill: 'old' } }] },
    });
    const closed = JSON.stringify({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-orphan', is_error: true, content: 'denied' }] },
    });
    const mainPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-m'), orphan]);
    const promptless = JSON.stringify({ type: 'user', uuid: 'u-p', message: { role: 'user', content: 'go' } });
    const child = writeSubagentFixture(sessionId, 'child', [promptless, ...forkUsage()], { agentType: 'general-purpose' });
    // Its turn is unknown, so the unanswered call may be its starter: nothing is sent, and no
    // age/count shortcut guesses otherwise.
    await subagentEvents(sessionId, { ...child, agentType: 'general-purpose', pending: true });
    expect(scopes(await mainEvents(sessionId, mainPath, 'Stop'))).toEqual([]);
    expect(scopes(await mainEvents(sessionId, mainPath, 'Stop'))).toEqual([]);
    // An explicit error result closes the call: no launch happened, the child is an ordinary agent.
    writeFileSync(mainPath, lines(noUsageLine('uuid-m'), orphan, closed));
    expect(scopes(await mainEvents(sessionId, mainPath, 'Stop'))).toEqual(['agent:general-purpose']);
  });

  it('a later resolved SubagentStop clears the deferral: failed send retries once, nothing re-derived at the next Stop', async () => {
    const sessionId = 'session-resolved-stop';
    const mainPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-m'), skillCall]);
    const fork = writeSubagentFixture(sessionId, 'fork1', forkUsage());
    const base = { ...fork, agentType: 'general-purpose' };
    await subagentEvents(sessionId, { ...base, pending: true });
    writeFileSync(mainPath, lines(noUsageLine('uuid-m'), skillCall, skillResult));

    const failed = await openSubagentPass(sessionId, { ...base, skillName: 'forkme' });
    expect(scopes(failed.events)).toEqual(['skill:forkme']);
    await failed.finalize(false); // send failed: the deferral must survive for the retry
    const retry = await openSubagentPass(sessionId, { ...base, skillName: 'forkme' });
    expect(scopes(retry.events)).toEqual(['skill:forkme']);
    await retry.finalize(true);

    const next = await mainEvents(sessionId, mainPath, 'Stop');
    expect(next.filter((e) => e.agent_id === 'fork1')).toEqual([]);
    expect(next.some((e) => e.type === 'agent.subagent.usage')).toBe(false);

    // Content appended later is still picked up exactly once.
    appendFileSync(fork.filePath, lines(usageLine({ uuid: 'uuid-f2', messageId: 'msg-f2', outputTokens: 7 })));
    const again = await subagentEvents(sessionId, { ...base, skillName: 'forkme' });
    expect(again.filter((e) => e.type === 'agent.usage.request')).toHaveLength(1);
  });

  it.each(['StopFailure', 'PreCompact'] as const)(
    '%s sends a deferred subagent whose evidence has arrived and keeps an unresolved one deferred',
    async (trigger) => {
      const sessionId = `session-${trigger}`;
      const mainPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-m'), skillCall]);
      const fork = writeSubagentFixture(sessionId, 'fork1', forkUsage());
      await subagentEvents(sessionId, { ...fork, agentType: 'general-purpose', pending: true });
      expect(scopes(await mainEvents(sessionId, mainPath, trigger))).toEqual([]);
      writeFileSync(mainPath, lines(noUsageLine('uuid-m'), skillCall, skillResult));
      expect(scopes(await mainEvents(sessionId, mainPath, trigger))).toEqual(['skill:forkme']);
      expect(scopes(await mainEvents(sessionId, mainPath, 'Stop'))).toEqual([]);
    }
  );

  it('ends an unproven deferred subagent as an agent at SessionEnd, once', async () => {
    const sessionId = 'session-agent-final';
    const mainPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-m'), skillCall]);
    const agent = writeSubagentFixture(sessionId, 'ag1', forkUsage(), { agentType: 'general-purpose' });
    await subagentEvents(sessionId, { ...agent, agentType: 'general-purpose', pending: true });
    const pass = await openSessionEndPass(sessionId, mainPath, '/repo');
    await pass.finalize(true);
    expect(scopes(pass.events)).toEqual(['agent:general-purpose']);
    expect(scopes((await openSessionEndPass(sessionId, mainPath, '/repo')).events)).toEqual([]);
  });
});

describe('session summary commands for a forked slash command (EPMCDME-16391)', () => {
  it('lists /forkme (plain line + fork of the same prompt) with /inlineme (wrapper), in order', async () => {
    const sessionId = 'session-fork-command';
    const plain = JSON.stringify({ type: 'user', uuid: 'u-fork', promptId: 'p1', message: { role: 'user', content: '/forkme' } });
    const wrapper = JSON.stringify({
      type: 'user',
      uuid: 'u-inline',
      promptId: 'p2',
      message: { role: 'user', content: '<command-message>inlineme</command-message>\n<command-name>/inlineme</command-name>' },
    });
    const mainPath = writeTranscript(`${sessionId}.jsonl`, [plain, wrapper]);
    // The fork's transcript carries the spawning prompt's id.
    writeSubagentFixture(
      sessionId,
      'fork1',
      [JSON.stringify({ type: 'user', uuid: 'u-f', promptId: 'p1', agentId: 'fork1', message: { role: 'user', content: 'go' } })],
      { agentType: 'general-purpose' }
    );

    const events = await mainEvents(sessionId, mainPath, 'Stop');
    expect(events.find((e) => e.type === 'agent.session.summary')).toMatchObject({
      commands: ['forkme', 'inlineme'],
      primary_command: 'forkme',
    });
  });

  describe('forks recovered from hook-reported paths outside discovery', () => {
    const slash = (promptId: string, name: string): string =>
      JSON.stringify({ type: 'user', uuid: `u-${promptId}`, promptId, message: { role: 'user', content: `/${name}` } });
    const queued = JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: '/forkme' });
    const mainUsage = (): string => usageLine({ uuid: 'uuid-main', messageId: 'msg-main', outputTokens: 3 });
    const forkFile = (id: string, promptId: string, tokens: number): string => {
      const dir = join(transcriptDir, 'elsewhere');
      mkdirSync(dir, { recursive: true });
      const filePath = join(dir, `agent-${id}.jsonl`);
      const first = JSON.stringify({ type: 'user', uuid: `u-f-${id}`, promptId, agentId: id, message: { role: 'user', content: 'go' } });
      writeFileSync(filePath, `${first}\n${usageLine({ uuid: `uuid-${id}`, messageId: `msg-${id}`, outputTokens: tokens })}\n`);
      return filePath;
    };
    const summary = (events: Record<string, unknown>[]): Record<string, unknown> =>
      events.find((e) => e.type === 'agent.session.summary') as Record<string, unknown>;
    const perAgent = (events: Record<string, unknown>[]): string[] =>
      events
        .filter((e) => e.type === 'agent.usage.request' && e.agent_id)
        .map((e) => `${e.agent_id}=${e.scope_kind}:${e.scope_name}:${e.output_tokens}`)
        .sort();
    const base = { agentType: 'general-purpose' };

    it('pending -> resolved -> Stop: the summary and the usage resolve the same fork, once, among siblings', async () => {
      const sessionId = 'session-summary-outside';
      const mainPath = writeTranscript(`${sessionId}.jsonl`, [mainUsage(), queued]);
      const f1 = forkFile('forkA', 'p1', 10);
      const f2 = forkFile('forkB', 'p2', 20);
      const ordinary = writeSubagentFixture(
        sessionId,
        'plain',
        [
          JSON.stringify({ type: 'user', uuid: 'u-plain', promptId: 'p9', agentId: 'plain', message: { role: 'user', content: 'go' } }),
          usageLine({ uuid: 'uuid-plain', messageId: 'msg-plain', outputTokens: 5 }),
        ],
        base
      );
      // Unresolved: neither prompt reached the main transcript yet.
      expect(await subagentEvents(sessionId, { agentId: 'forkA', filePath: f1, ...base, pending: true })).toEqual([]);
      expect(await subagentEvents(sessionId, { agentId: 'forkB', filePath: f2, ...base, pending: true })).toEqual([]);
      const open = await mainEvents(sessionId, mainPath, 'Stop');
      expect(summary(open).commands).toEqual([]); // absent until the evidence exists
      expect(perAgent(open)).toEqual([]);

      // The prompts flush (/forkme, an inline-free /other) and the ordinary agent's Agent call result.
      const agentCall = JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-plain', name: 'Agent', input: {} }] },
      });
      const agentResult = JSON.stringify({
        type: 'user',
        toolUseResult: { agentId: 'plain' },
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-plain', content: 'ok' }] },
      });
      writeFileSync(mainPath, [mainUsage(), queued, slash('p1', 'forkme'), slash('p2', 'other'), agentCall, agentResult].map((l) => `${l}\n`).join(''));
      const settled = await mainEvents(sessionId, mainPath, 'Stop');
      expect(summary(settled)).toMatchObject({ commands: ['forkme', 'other'], api_calls: 1 });
      expect(perAgent(settled)).toEqual(['forkA=skill:forkme:10', 'forkB=skill:other:20']);

      // Replay: commands still once each, no usage resent, main api_calls unchanged.
      const replay = await mainEvents(sessionId, mainPath, 'Stop');
      expect(summary(replay)).toMatchObject({ commands: ['forkme', 'other'], api_calls: 1 });
      expect(perAgent(replay)).toEqual([]);

      // The ordinary sibling (standard directory) still ends as an agent at SessionEnd, once.
      const end = await openSessionEndPass(sessionId, mainPath, '/repo');
      await end.finalize(true);
      expect(perAgent(end.events)).toEqual(['plain=agent:general-purpose:5']);
      expect(summary(end.events)).toMatchObject({ commands: ['forkme', 'other'], api_calls: 1 });
      expect(ordinary.agentId).toBe('plain');
    });

    it('direct SessionEnd with the fork still pending: summary and usage resolve together at the end, replay is empty', async () => {
      const sessionId = 'session-summary-outside-end';
      const mainPath = writeTranscript(`${sessionId}.jsonl`, [mainUsage(), slash('p1', 'forkme')]);
      const f1 = forkFile('forkA', 'p1', 10);
      await subagentEvents(sessionId, { agentId: 'forkA', filePath: f1, ...base, pending: true });
      const end = await openSessionEndPass(sessionId, mainPath, '/repo');
      await end.finalize(true);
      expect(summary(end.events)).toMatchObject({ commands: ['forkme'], api_calls: 1 });
      expect(perAgent(end.events)).toEqual(['forkA=skill:forkme:10']);
      const again = await openSessionEndPass(sessionId, mainPath, '/repo');
      expect(summary(again.events)).toMatchObject({ commands: ['forkme'], api_calls: 1 });
      expect(perAgent(again.events)).toEqual([]);
    });

    it('a denied send changes nothing: the retry carries the same commands and usage', async () => {
      const sessionId = 'session-summary-outside-retry';
      const mainPath = writeTranscript(`${sessionId}.jsonl`, [mainUsage(), queued]);
      const f1 = forkFile('forkA', 'p1', 10);
      await subagentEvents(sessionId, { agentId: 'forkA', filePath: f1, ...base, pending: true });
      writeFileSync(mainPath, [mainUsage(), queued, slash('p1', 'forkme')].map((l) => `${l}\n`).join(''));
      const denied = await openMainTranscriptPass(sessionId, mainPath, 'Stop');
      await denied.finalize(false);
      const retry = await openMainTranscriptPass(sessionId, mainPath, 'Stop');
      await retry.finalize(true);
      expect(summary(retry.events)).toMatchObject({ commands: ['forkme'], api_calls: 1 });
      expect(perAgent(retry.events)).toEqual(perAgent(denied.events));
      expect(perAgent(retry.events)).toEqual(['forkA=skill:forkme:10']);
    });
  });
});

describe('settled scope vs late correlation metadata (EPMCDME-16391 cache invariant)', () => {
  const lines = (...l: string[]): string => l.map((x) => `${x}\n`).join('');
  const slash = (name: string, promptId: string, uuid: string): string =>
    JSON.stringify({ type: 'user', uuid, promptId, message: { role: 'user', content: `/${name}` } });
  const promptLine = (promptId: string): string =>
    JSON.stringify({ type: 'user', uuid: `u-${promptId}`, promptId, message: { role: 'user', content: 'go' } });
  const other = (n: number): string => JSON.stringify({ type: 'queue-operation', operation: 'enqueue', n });
  const usage = (id: string, tokens: number): string => usageLine({ uuid: `uuid-${id}`, messageId: `msg-${id}`, outputTokens: tokens });
  const scopedTokens = (events: Record<string, unknown>[]): string[] =>
    events.filter((e) => e.type === 'agent.usage.request').map((e) => `${e.agent_id}=${e.scope_kind}:${e.scope_name}:${e.output_tokens}`);
  const commandsOf = (events: Record<string, unknown>[]): unknown =>
    events.find((e) => e.type === 'agent.session.summary')?.commands;
  const outside = (name: string): string => {
    const dir = join(transcriptDir, 'elsewhere');
    mkdirSync(dir, { recursive: true });
    return join(dir, name);
  };
  const skillUse = (id: string, skill: string): string =>
    JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Skill', input: { skill } }] },
    });
  const agentUse = (id: string): string =>
    JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: {} }] },
    });
  const resultFor = (id: string, agentId: string): string =>
    JSON.stringify({
      type: 'user',
      toolUseResult: { agentId },
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] },
    });

  // what the file has when the fork is first registered
  const heads: Record<string, string> = {
    missing: '',
    'partial line, no newline': '{"type":"user","promptId":"p',
    'one complete line without a prompt': lines(other(1)),
  };

  describe.each(['Stop', 'SessionEnd'] as const)('late prompt recovered at %s', (when) => {
    it.each(Object.keys(heads))('%s: scope stays, /forkme reaches the summary once, a denied send retries identically', async (kind) => {
      const sessionId = `session-late-prompt-${when}-${kind.length}`;
      const mainPath = writeTranscript(`${sessionId}.jsonl`, [slash('forkme', 'p1', 'u-main')]);
      const filePath = outside('agent-fork.jsonl');
      if (kind !== 'missing') writeFileSync(filePath, heads[kind]);
      // Marker evidence: the scope is known when the fork stops, before its prompt is in the file.
      await subagentEvents(sessionId, { agentId: 'fork', filePath, agentType: 'general-purpose', skillName: 'forkme' });

      writeFileSync(filePath, lines(promptLine('p1'), usage('f1', 7)));
      const pass = async (): ReturnType<typeof openMainTranscriptPass> =>
        when === 'SessionEnd' ? openSessionEndPass(sessionId, mainPath, '/repo') : openMainTranscriptPass(sessionId, mainPath, 'Stop');
      const denied = await pass();
      expect(scopedTokens(denied.events)).toEqual(['fork=skill:forkme:7']);
      expect(commandsOf(denied.events)).toEqual(['forkme']);
      await denied.finalize(false);
      const retry = await pass();
      expect(scopedTokens(retry.events)).toEqual(['fork=skill:forkme:7']);
      expect(commandsOf(retry.events)).toEqual(['forkme']);
      await retry.finalize(true);
      // Nothing is sent twice and the command neither disappears nor repeats (a fresh pass = a restart).
      const next = await pass();
      expect(scopedTokens(next.events)).toEqual([]);
      expect(commandsOf(next.events)).toEqual(['forkme']);
    });
  });

  it('exact Skill-result evidence and a plain-slash fork in one session: commands once, per-agent scope and tokens', async () => {
    const sessionId = 'session-late-prompt-two';
    const mainPath = writeTranscript(`${sessionId}.jsonl`, [
      slash('viaSlash', 'p2', 'u-m2'),
      skillUse('tu-s', 'viaTool'),
      resultFor('tu-s', 'forkA'),
    ]);
    const fileA = outside('agent-forkA.jsonl');
    const fileB = outside('agent-forkB.jsonl');
    await subagentEvents(sessionId, { agentId: 'forkA', filePath: fileA, agentType: 'general-purpose', skillName: 'viaTool' });
    // forkB has no marker and no exact id: it is the slash candidate only once its prompt shows.
    await subagentEvents(sessionId, { agentId: 'forkB', filePath: fileB, agentType: 'general-purpose', pending: true });
    writeFileSync(fileA, lines(promptLine('p9'), usage('a1', 3)));
    writeFileSync(fileB, lines(promptLine('p2'), usage('b1', 5)));
    const first = await openMainTranscriptPass(sessionId, mainPath, 'Stop');
    await first.finalize(true);
    expect(scopedTokens(first.events).sort()).toEqual(['forkA=skill:viaTool:3', 'forkB=skill:viaSlash:5']);
    expect(commandsOf(first.events)).toEqual(['viaSlash']);
    const again = await openMainTranscriptPass(sessionId, mainPath, 'Stop');
    expect(scopedTokens(again.events)).toEqual([]);
    expect(commandsOf(again.events)).toEqual(['viaSlash']);
  });

  it('a complete head without a prompt stays promptless: scope is kept and no command is invented', async () => {
    const sessionId = 'session-promptless-head';
    const mainPath = writeTranscript(`${sessionId}.jsonl`, [slash('forkme', 'p1', 'u-main')]);
    const filePath = outside('agent-fork.jsonl');
    writeFileSync(filePath, lines(other(1), other(2), other(3), other(4), other(5)));
    await subagentEvents(sessionId, { agentId: 'fork', filePath, agentType: 'general-purpose', skillName: 'forkme' });
    appendFileSync(filePath, lines(promptLine('p1'), usage('f1', 7))); // after the searched head
    const pass = await openMainTranscriptPass(sessionId, mainPath, 'Stop');
    expect(scopedTokens(pass.events)).toEqual(['fork=skill:forkme:7']);
    expect(commandsOf(pass.events)).toEqual([]);
  });

  it('a repeated SubagentStop whose evidence is temporarily missing keeps the registered skill scope and promptId', async () => {
    const { loadParseState } = await import('../parse-state.js');
    const { resolveSubagentSkill } = await import('../subagent-usage.js');
    const sessionId = 'session-repeat-stop';
    const mainPath = writeTranscript(`${sessionId}.jsonl`, [slash('x', 'p0', 'u0'), skillUse('tu-s', 'forkme'), resultFor('tu-s', 'fork')]);
    const fork = writeSubagentFixture(sessionId, 'fork', [promptLine('p1'), usage('f1', 4)], { agentType: 'general-purpose' });
    // As the plugin does: resolve first, then hand the result to the pass.
    const stop = async (): Promise<Record<string, unknown>[]> => {
      const candidate = { ...fork, agentType: 'general-purpose' };
      const resolved = await resolveSubagentSkill(mainPath, 'fork', candidate);
      return subagentEvents(sessionId, { ...candidate, skillName: resolved.skillName || undefined, pending: resolved.pending || undefined });
    };
    expect(scopedTokens(await stop())).toEqual(['fork=skill:forkme:4']);

    // The main transcript lost the evidence (compaction / not yet flushed): the same stop now resolves pending.
    writeFileSync(mainPath, lines(noUsageLine('uuid-m')));
    expect((await resolveSubagentSkill(mainPath, 'fork', { ...fork, agentType: 'general-purpose' })).pending).toBe(true);
    appendFileSync(fork.filePath, lines(usage('f2', 6)));
    expect(scopedTokens(await stop())).toEqual(['fork=skill:forkme:6']);
    const entry = (await loadParseState(sessionId)).deferredSubagentFiles?.fork;
    expect(entry).toMatchObject({ settled: true, skillName: 'forkme', promptId: 'p1' });
  });

  it('at SessionEnd an unproven subagent is sent as an agent but not settled: a resumed session resolves it again', async () => {
    const { loadParseState } = await import('../parse-state.js');
    const sessionId = 'session-unproven-final';
    const mainPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-m')]);
    const child = writeSubagentFixture(sessionId, 'child', [promptLine('p1'), usage('c1', 2)], {
      agentType: 'general-purpose',
      toolUseId: 'tu-never-seen',
    });
    await subagentEvents(sessionId, { ...child, agentType: 'general-purpose', toolUseId: 'tu-never-seen', pending: true });
    const end = await openSessionEndPass(sessionId, mainPath, '/repo');
    await end.finalize(true);
    expect(scopedTokens(end.events)).toEqual(['child=agent:general-purpose:2']);
    expect((await loadParseState(sessionId)).deferredSubagentFiles?.child?.settled).toBeUndefined();
  });

  it('a settled parent subagent still supplies the nested call that identifies an unresolved child', async () => {
    const sessionId = 'session-nested-settled-parent';
    const mainPath = writeTranscript(`${sessionId}.jsonl`, [noUsageLine('uuid-m'), agentUse('tu-parent'), resultFor('tu-parent', 'parent')]);
    const parent = writeSubagentFixture(sessionId, 'parent', [promptLine('p1'), usage('p1', 1)], {
      agentType: 'general-purpose',
      toolUseId: 'tu-parent',
    });
    const kid = writeSubagentFixture(sessionId, 'kid', [promptLine('p2'), usage('k1', 9)], { agentType: 'general-purpose' });
    await subagentEvents(sessionId, { ...parent, agentType: 'general-purpose', toolUseId: 'tu-parent' });
    await subagentEvents(sessionId, { ...kid, agentType: 'general-purpose', pending: true });
    // The parent's own file gains the nested Skill call and its result only now.
    appendFileSync(parent.filePath, lines(skillUse('tu-inner', 'inner'), resultFor('tu-inner', 'kid')));
    const stop = await openMainTranscriptPass(sessionId, mainPath, 'Stop');
    await stop.finalize(true);
    expect(scopedTokens(stop.events).filter((x) => x.startsWith('kid='))).toEqual(['kid=skill:inner:9']);
  });
});

describe('continued session (EPMCDME-16992)', () => {
  /** A `type`d line, so the uuid-based exclusion applies to it as it does to real transcripts. */
  function typedAssistant(uuid: string, messageId: string, sessionId: string, timestamp: string): string {
    return JSON.stringify({
      ...JSON.parse(usageLine({ uuid, messageId, requestId: `req-${messageId}`, outputTokens: 10, timestamp })),
      type: 'assistant',
      sessionId,
    });
  }
  function typedUser(uuid: string, sessionId: string, timestamp: string): string {
    return JSON.stringify({
      type: 'user',
      uuid,
      sessionId,
      timestamp,
      gitBranch: 'main',
      cwd: '/repo',
      message: { role: 'user', content: 'hi' },
    });
  }
  const continuedIn = (parent: string, child: string): string =>
    JSON.stringify({ type: 'continued-in', timestamp: '2026-11-01T19:43:28.390Z', sessionId: parent, continuedInSessionId: child });

  const parentLines = (): string[] => [
    typedUser('p-u1', 'P', '2026-11-01T17:44:35.647Z'),
    typedAssistant('p-a1', 'msg-p1', 'P', '2026-11-01T17:45:33.000Z'),
    typedAssistant('p-a2', 'msg-p2', 'P', '2026-11-01T17:46:33.000Z'),
  ];
  const copiedLines = (): string[] => [
    typedUser('p-u1', 'C', '2026-11-01T17:44:35.647Z'),
    typedAssistant('p-a1', 'msg-p1', 'C', '2026-11-01T17:45:33.000Z'),
    typedAssistant('p-a2', 'msg-p2', 'C', '2026-11-01T17:46:33.000Z'),
  ];

  it('reports only the continued session\'s own requests and turns', async () => {
    writeTranscript('P.jsonl', [...parentLines(), continuedIn('P', 'C')]);
    const path = writeTranscript('C.jsonl', [
      ...copiedLines(),
      typedUser('c-u1', 'C', '2026-11-01T19:50:00.000Z'),
      typedAssistant('c-a1', 'msg-c1', 'C', '2026-11-01T19:50:10.000Z'),
    ]);

    const pass = await openSessionEndPass('C', path, '/repo');
    await pass.finalize(true);

    const usage = pass.events.filter((e) => e.type === 'agent.usage.request');
    expect(usage).toHaveLength(1);
    const summary = pass.events.find((e) => e.type === 'agent.session.summary');
    expect(summary?.turns).toBe(1);
    expect(summary?.started_at).toBe('2026-11-01T19:50:00.000Z');
  });

  it('emits no usage and no summary when the session has no own lines', async () => {
    writeTranscript('P.jsonl', [...parentLines(), continuedIn('P', 'C')]);
    const path = writeTranscript('C.jsonl', copiedLines());

    const pass = await openSessionEndPass('C', path, '/repo');
    await pass.finalize(true);

    expect(pass.events.filter((e) => e.type === 'agent.usage.request')).toHaveLength(0);
    expect(pass.events.find((e) => e.type === 'agent.session.summary')).toBeUndefined();
  });

  it('honours a parent whose continued-in record lands after the first pass', async () => {
    const path = writeTranscript('C.jsonl', copiedLines());
    const first = await openMainTranscriptPass('C', path, 'Stop');
    await first.finalize(true);
    // The parent's record was not on disk yet: the copies are reported by this first pass.
    expect(first.events.filter((e) => e.type === 'agent.usage.request')).toHaveLength(2);

    writeTranscript('P.jsonl', [...parentLines(), continuedIn('P', 'C')]);
    appendFileSync(
      path,
      [typedUser('c-u1', 'C', '2026-11-01T19:50:00.000Z'), typedAssistant('c-a1', 'msg-c1', 'C', '2026-11-01T19:50:10.000Z')].join('\n') + '\n'
    );
    const second = await openMainTranscriptPass('C', path, 'Stop');
    await second.finalize(true);

    const usage = second.events.filter((e) => e.type === 'agent.usage.request');
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ message_id: 'msg-c1' });
    const summary = second.events.find((e) => e.type === 'agent.session.summary');
    expect(summary?.turns).toBe(1);
  });

  /** A line Claude Code writes without a `uuid` but with a `timestamp`; a continuation copies those too. */
  const queued = (timestamp: string): string =>
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', sessionId: 'C', timestamp, content: 'queued' });

  it('starts the summary at the first own line, not at a copied line that has no uuid', async () => {
    writeTranscript('P.jsonl', [...parentLines(), continuedIn('P', 'C')]);
    const path = writeTranscript('C.jsonl', [
      queued('2026-11-01T17:44:00.000Z'),
      ...copiedLines(),
      queued('2026-11-01T17:47:00.000Z'),
      typedUser('c-u1', 'C', '2026-11-01T19:50:00.000Z'),
      typedAssistant('c-a1', 'msg-c1', 'C', '2026-11-01T19:50:10.000Z'),
    ]);

    const pass = await openSessionEndPass('C', path, '/repo');
    await pass.finalize(true);

    const summary = pass.events.find((e) => e.type === 'agent.session.summary');
    expect(summary).toMatchObject({
      started_at: '2026-11-01T19:50:00.000Z',
      ended_at: '2026-11-01T19:50:10.000Z',
      duration_ms: 10000,
    });
  });

  it('sends no summary for a continuation whose copies are followed only by uuid-less lines', async () => {
    writeTranscript('P.jsonl', [...parentLines(), continuedIn('P', 'C')]);
    const path = writeTranscript('C.jsonl', [queued('2026-11-01T17:44:00.000Z'), ...copiedLines(), queued('2026-11-10T16:23:52.000Z')]);

    const pass = await openSessionEndPass('C', path, '/repo');
    await pass.finalize(true);

    expect(pass.events.find((e) => e.type === 'agent.session.summary')).toBeUndefined();
    expect(pass.events.filter((e) => e.type === 'agent.usage.request')).toHaveLength(0);
  });

  it('reports nothing for a continuation whose own lines are a synthetic placeholder and local /exit commands', async () => {
    writeTranscript('P.jsonl', [...parentLines(), continuedIn('P', 'C')]);
    const synthetic = JSON.stringify({
      ...JSON.parse(typedAssistant('c-s1', 'msg-s1', 'C', '2026-11-10T16:23:52.000Z')),
      message: {
        role: 'assistant',
        model: '<synthetic>',
        content: [{ type: 'text', text: 'No response requested.' }],
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
    const command = (uuid: string, content: string, timestamp: string): string =>
      JSON.stringify({ type: 'user', uuid, sessionId: 'C', timestamp, message: { role: 'user', content } });
    const path = writeTranscript('C.jsonl', [
      ...copiedLines(),
      synthetic,
      command('c-x1', '<command-name>/exit</command-name>\n<command-message>exit</command-message>', '2026-11-10T16:23:53.000Z'),
      command('c-x2', '<local-command-stdout>Goodbye!</local-command-stdout>', '2026-11-10T16:23:53.100Z'),
    ]);

    const stop = await openMainTranscriptPass('C', path, 'Stop');
    await stop.finalize(true);
    const end = await openSessionEndPass('C', path, '/repo');
    await end.finalize(true);

    for (const pass of [stop, end]) {
      expect(pass.events.filter((e) => e.type === 'agent.usage.request')).toHaveLength(0);
      expect(pass.events.find((e) => e.type === 'agent.session.summary')).toBeUndefined();
    }
  });

  it('still sends the summary of a continuation whose parent is found by a later pass than the one that read its work', async () => {
    const path = writeTranscript('C.jsonl', [
      ...copiedLines(),
      typedUser('c-u1', 'C', '2026-11-10T16:21:00.000Z'),
      typedAssistant('c-a1', 'msg-c1', 'C', '2026-11-10T16:21:05.000Z'),
    ]);
    const first = await openMainTranscriptPass('C', path, 'Stop'); // no parent on disk yet: the work is read here
    await first.finalize(true);
    expect(first.events.some((e) => e.type === 'agent.usage.request' && e.message_id === 'msg-c1')).toBe(true);

    writeTranscript('P.jsonl', [...parentLines(), continuedIn('P', 'C')]);
    const second = await openMainTranscriptPass('C', path, 'Stop'); // finds the parent, reads nothing new
    await second.finalize(true);
    const end = await openSessionEndPass('C', path, '/repo');
    await end.finalize(true);

    const summary = [...second.events, ...end.events].find((e) => e.type === 'agent.session.summary');
    expect(summary).toMatchObject({ started_at: '2026-11-10T16:21:00.000Z' });
    expect([...second.events, ...end.events].filter((e) => e.type === 'agent.usage.request')).toHaveLength(0);
  });

  it('does not report a subagent transcript copied from the parent, only the continuation own', async () => {
    writeTranscript('P.jsonl', [...parentLines(), continuedIn('P', 'C')]);
    const copied = [usageLine({ uuid: 'sa-1', messageId: 'msg-sa1', outputTokens: 40 })];
    writeSubagentFixture('P', 'copied', copied);
    const path = writeTranscript('C.jsonl', [
      ...copiedLines(),
      typedUser('c-u1', 'C', '2026-11-10T16:21:00.000Z'),
      typedAssistant('c-a1', 'msg-c1', 'C', '2026-11-10T16:21:05.000Z'),
    ]);
    writeSubagentFixture('C', 'copied', copied);
    writeSubagentFixture('C', 'own', [usageLine({ uuid: 'sb-1', messageId: 'msg-sb1', outputTokens: 50 })]);

    const main = await openMainTranscriptPass('C', path, 'Stop');
    await main.finalize(true);
    const end = await openSessionEndPass('C', path, '/repo');
    await end.finalize(true);

    const subagents = [...main.events, ...end.events].filter((e) => e.type === 'agent.subagent.usage');
    expect(subagents.map((e) => e.agent_id)).toEqual(['own']);
    const requests = [...main.events, ...end.events].filter((e) => e.type === 'agent.usage.request').map((e) => e.message_id);
    expect(requests).not.toContain('msg-sa1');
    expect(requests).toContain('msg-sb1');
  });

  describe('parent lookup is skipped only where it is costly and nothing can have been copied', () => {
    const START = '2026-11-10T16:20:00.000Z';
    /** More siblings than the lookup scans: the lookup stays incomplete, which is the costly case. */
    const crowdTheFolder = (): void => {
      for (let i = 0; i < 201; i += 1) writeTranscript(`filler-${i}.jsonl`, []);
    };

    it('skips the sibling scan for a session whose lines are all newer than its own start (crowded folder)', async () => {
      const { saveParseState, createParseState, loadParseState } = await import('../parse-state.js');
      crowdTheFolder();
      writeTranscript('P.jsonl', [...parentLines(), continuedIn('P', 'C')]);
      const path = writeTranscript('C.jsonl', [
        typedUser('c-u1', 'C', '2026-11-10T16:21:00.000Z'),
        typedAssistant('c-a1', 'msg-c1', 'C', '2026-11-10T16:21:05.000Z'),
      ]);
      await saveParseState('C', { ...createParseState(), sessionStartedAt: START });

      const pass = await openMainTranscriptPass('C', path, 'Stop');
      await pass.finalize(true);

      const state = await loadParseState('C');
      expect(state.inheritedResolved).toBe(true);
      expect(state.inheritedUuids ?? []).toEqual([]);
      expect(pass.events.filter((e) => e.type === 'agent.usage.request')).toHaveLength(1);
    });

    it('still looks for the parent in an ordinary folder, even when no line is older than the session (X8)', async () => {
      const { saveParseState, createParseState, loadParseState } = await import('../parse-state.js');
      // A parent younger than a minute: its copies are stamped less than 60 s before the continuation's start.
      writeTranscript('P.jsonl', [...parentLines(), continuedIn('P', 'C')]);
      const path = writeTranscript('C.jsonl', [
        typedUser('p-u1', 'C', '2026-11-10T16:20:20.000Z'),
        typedAssistant('p-a1', 'msg-p1', 'C', '2026-11-10T16:20:30.000Z'),
        typedAssistant('p-a2', 'msg-p2', 'C', '2026-11-10T16:20:40.000Z'),
        typedUser('c-u1', 'C', '2026-11-10T16:21:00.000Z'),
        typedAssistant('c-a1', 'msg-c1', 'C', '2026-11-10T16:21:05.000Z'),
      ]);
      await saveParseState('C', { ...createParseState(), sessionStartedAt: '2026-11-10T16:21:00.000Z' });

      const pass = await openMainTranscriptPass('C', path, 'Stop');
      await pass.finalize(true);

      expect((await loadParseState('C')).inheritedUuids).toEqual(expect.arrayContaining(['p-u1', 'p-a1', 'p-a2']));
      expect(pass.events.filter((e) => e.type === 'agent.usage.request')).toHaveLength(1);
    });

    it('still looks for the parent when a line is older than the session (crowded folder)', async () => {
      const { saveParseState, createParseState, loadParseState } = await import('../parse-state.js');
      crowdTheFolder();
      writeTranscript('P.jsonl', [...parentLines(), continuedIn('P', 'C')]);
      const path = writeTranscript('C.jsonl', [
        ...copiedLines(),
        typedUser('c-u1', 'C', '2026-11-10T16:21:00.000Z'),
        typedAssistant('c-a1', 'msg-c1', 'C', '2026-11-10T16:21:05.000Z'),
      ]);
      await saveParseState('C', { ...createParseState(), sessionStartedAt: START });

      const pass = await openMainTranscriptPass('C', path, 'Stop');
      await pass.finalize(true);

      expect((await loadParseState('C')).inheritedUuids).toEqual(expect.arrayContaining(['p-u1', 'p-a1', 'p-a2']));
      expect(pass.events.filter((e) => e.type === 'agent.usage.request')).toHaveLength(1);
    });

    it('looks for the parent when the session has no saved start (crowded folder)', async () => {
      const { loadParseState } = await import('../parse-state.js');
      crowdTheFolder();
      writeTranscript('P.jsonl', [...parentLines(), continuedIn('P', 'C')]);
      const path = writeTranscript('C.jsonl', [
        typedUser('c-u1', 'C', '2026-11-10T16:21:00.000Z'),
        typedAssistant('c-a1', 'msg-c1', 'C', '2026-11-10T16:21:05.000Z'),
      ]);

      const pass = await openMainTranscriptPass('C', path, 'Stop');
      await pass.finalize(true);

      expect((await loadParseState('C')).inheritedUuids).toEqual(expect.arrayContaining(['p-u1', 'p-a1', 'p-a2']));
    });
  });

  it('stops repeating a parent lookup that cannot complete (an entry that cannot be read) after three passes', async () => {
    const { loadParseState } = await import('../parse-state.js');
    mkdirSync(join(transcriptDir, 'odd.jsonl')); // a directory named like a transcript: never readable as one
    const path = writeTranscript('C.jsonl', [typedUser('c-u1', 'C', '2026-11-10T16:21:00.000Z')]);

    const resolvedAfter: (boolean | undefined)[] = [];
    for (let i = 0; i < 4; i += 1) {
      const pass = await openMainTranscriptPass('C', path, 'Stop');
      await pass.finalize(true);
      resolvedAfter.push((await loadParseState('C')).inheritedResolved);
    }

    expect(resolvedAfter.map((v) => v === true)).toEqual([false, false, true, true]);
  });

  it('Preview case of EPMCDME-16992: a continuation opened and closed without a prompt reports nothing and starts nowhere', async () => {
    // Copies with uuid-less queue lines before and after them, then what opening and /exit leave behind.
    writeTranscript('P.jsonl', [...parentLines(), continuedIn('P', 'C')]);
    const synthetic = JSON.stringify({
      ...JSON.parse(typedAssistant('c-s1', 'msg-s1', 'C', '2026-11-10T16:23:52.000Z')),
      message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }], usage: { input_tokens: 0, output_tokens: 0 } },
    });
    const command = (uuid: string, content: string, timestamp: string): string =>
      JSON.stringify({ type: 'user', uuid, sessionId: 'C', timestamp, message: { role: 'user', content } });
    const lines = [
      queued('2026-11-01T17:44:00.000Z'),
      ...copiedLines(),
      queued('2026-11-10T16:23:50.000Z'),
      synthetic,
      command('c-x1', '\n<command-name>/exit</command-name>', '2026-11-10T16:23:53.000Z'),
      command('c-x2', '<local-command-stdout>Goodbye!</local-command-stdout>', '2026-11-10T16:23:53.100Z'),
    ];
    const path = writeTranscript('C.jsonl', lines);

    const stop = await openMainTranscriptPass('C', path, 'Stop');
    await stop.finalize(true);
    const end = await openSessionEndPass('C', path, '/repo');
    await end.finalize(true);
    for (const pass of [stop, end]) {
      expect(pass.events.filter((e) => e.type === 'agent.usage.request')).toHaveLength(0);
      expect(pass.events.find((e) => e.type === 'agent.session.summary')).toBeUndefined();
    }

    // Once there is real work, the start is the continuation's own first line (the placeholder Claude Code
    // wrote at the open, 16:23:52 as in QA's report), never a copied line or a queue line from before it.
    const later = writeTranscript('C.jsonl', [
      ...lines,
      typedUser('c-u1', 'C', '2026-11-10T16:30:00.000Z'),
      typedAssistant('c-a1', 'msg-c1', 'C', '2026-11-10T16:30:05.000Z'),
    ]);
    const final = await openSessionEndPass('C', later, '/repo');
    await final.finalize(true);
    expect(final.events.find((e) => e.type === 'agent.session.summary')?.started_at).toBe('2026-11-10T16:23:52.000Z');
  });

  it('reports a synthetic answer of a continuation that has already done work of its own', async () => {
    writeTranscript('P.jsonl', [...parentLines(), continuedIn('P', 'C')]);
    const path = writeTranscript('C.jsonl', [
      ...copiedLines(),
      typedUser('c-u1', 'C', '2026-11-10T16:23:52.000Z'),
      typedAssistant('c-a1', 'msg-c1', 'C', '2026-11-10T16:23:57.000Z'),
    ]);
    const first = await openMainTranscriptPass('C', path, 'Stop');
    await first.finalize(true);
    expect(first.events.filter((e) => e.type === 'agent.usage.request')).toHaveLength(1);

    appendFileSync(
      path,
      JSON.stringify({
        ...JSON.parse(typedAssistant('c-s2', 'msg-s2', 'C', '2026-11-10T16:30:00.000Z')),
        message: { role: 'assistant', model: '<synthetic>', content: [], usage: { input_tokens: 0, output_tokens: 0 } },
      }) + '\n'
    );
    const second = await openMainTranscriptPass('C', path, 'Stop');
    await second.finalize(true);

    expect(second.events.filter((e) => e.type === 'agent.usage.request')).toHaveLength(1);
  });

  it('sends no summary for a continuation whose only own line is a synthetic answer', async () => {
    writeTranscript('P.jsonl', [...parentLines(), continuedIn('P', 'C')]);
    const synthetic = JSON.stringify({
      ...JSON.parse(typedAssistant('c-s1', 'msg-s1', 'C', '2026-11-10T16:23:52.000Z')),
      message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] },
    });
    const path = writeTranscript('C.jsonl', [...copiedLines(), synthetic]);

    const pass = await openSessionEndPass('C', path, '/repo');
    await pass.finalize(true);

    expect(pass.events.find((e) => e.type === 'agent.session.summary')).toBeUndefined();
  });

  it('does not take a local command with leading whitespace for work of its own', async () => {
    writeTranscript('P.jsonl', [...parentLines(), continuedIn('P', 'C')]);
    const command = JSON.stringify({
      type: 'user',
      uuid: 'c-x1',
      sessionId: 'C',
      timestamp: '2026-11-10T16:23:53.000Z',
      message: { role: 'user', content: '\n  <command-name>/exit</command-name>' },
    });
    const path = writeTranscript('C.jsonl', [...copiedLines(), command]);

    const pass = await openSessionEndPass('C', path, '/repo');
    await pass.finalize(true);

    expect(pass.events.find((e) => e.type === 'agent.session.summary')).toBeUndefined();
  });

  it('does not report the parent\'s copied compactions as its own', async () => {
    const boundary = (uuid: string, timestamp: string): string =>
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        uuid,
        timestamp,
        compactMetadata: { trigger: 'auto', preTokens: 1000, postTokens: 300, durationMs: 60_000 },
      });
    writeTranscript('P.jsonl', [...parentLines(), boundary('p-b1', '2026-11-01T17:50:00.000Z'), continuedIn('P', 'C')]);
    const path = writeTranscript('C.jsonl', [
      ...copiedLines(),
      boundary('p-b1', '2026-11-01T17:50:00.000Z'),
      typedUser('c-u1', 'C', '2026-11-10T16:23:52.000Z'),
      boundary('c-b1', '2026-11-10T16:30:00.000Z'),
    ]);

    const pass = await openPostCompactPass('C', path, 2_000);
    await pass.finalize(true);

    const done = pass.events.filter((e) => e.type === 'agent.session.compact.done');
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ timestamp: '2026-11-10T16:30:00.000Z' });
  });

  it('counts every line when the parent transcript is absent', async () => {
    const path = writeTranscript('C.jsonl', copiedLines());

    const pass = await openSessionEndPass('C', path, '/repo');
    await pass.finalize(true);

    expect(pass.events.filter((e) => e.type === 'agent.usage.request')).toHaveLength(2);
    expect(pass.events.find((e) => e.type === 'agent.session.summary')?.turns).toBe(1);
  });
});

describe('reopened session without activity (EPMCDME-16993)', () => {
  const user = (uuid: string, timestamp: string): string =>
    JSON.stringify({ type: 'user', uuid, timestamp, gitBranch: 'main', cwd: '/repo', message: { role: 'user', content: 'hi' } });
  const assistant = (uuid: string, messageId: string, timestamp: string): string =>
    JSON.stringify({
      ...JSON.parse(usageLine({ uuid, messageId, requestId: `req-${messageId}`, outputTokens: 10, timestamp })),
      type: 'assistant',
    });

  async function startSession(sessionId: string, source?: string): Promise<{ reopened?: boolean }> {
    const pass = await openSessionStartPass(sessionId, 'sha-start', sessionEnvFixture, source);
    await pass.finalize(true);
    return pass;
  }

  it('flags a resume of an already started session and keeps its original start', async () => {
    const sessionId = 'session-reopen-flag';
    await startSession(sessionId, 'startup');
    const first = JSON.parse(readFileSync(join(codemieHome, 'analytics', 'state', `${sessionId}.json`), 'utf-8'));

    const reopen = await startSession(sessionId, 'resume');
    const second = JSON.parse(readFileSync(join(codemieHome, 'analytics', 'state', `${sessionId}.json`), 'utf-8'));

    expect(reopen.reopened).toBe(true);
    expect(second.sessionStartedAt).toBe(first.sessionStartedAt);
  });

  it('reports a reopened session as idle until a prompt marks it active, and never a fresh or running one', async () => {
    const sessionId = 'session-reopen-idle-flag';
    expect(await isSessionReopenedIdle(sessionId)).toBe(false); // no saved state
    await startSession(sessionId, 'startup');
    expect(await isSessionReopenedIdle(sessionId)).toBe(false); // started, not reopened

    await startSession(sessionId, 'resume');
    expect(await isSessionReopenedIdle(sessionId)).toBe(true);

    await markReopenedActive(sessionId);
    expect(await isSessionReopenedIdle(sessionId)).toBe(false);
    const state = JSON.parse(readFileSync(join(codemieHome, 'analytics', 'state', `${sessionId}.json`), 'utf-8'));
    expect(state).toMatchObject({ reopened: true, reopenActive: true });
  });

  it('leaves the state of a session that was never reopened untouched when a prompt marks activity', async () => {
    const sessionId = 'session-prompt-not-reopened';
    await startSession(sessionId, 'startup');
    const statePath = join(codemieHome, 'analytics', 'state', `${sessionId}.json`);
    const before = readFileSync(statePath, 'utf-8');

    await markReopenedActive(sessionId);
    await markReopenedActive('session-without-state');

    expect(readFileSync(statePath, 'utf-8')).toBe(before);
  });

  it('does not flag a first start, even with source resume', async () => {
    const pass = await startSession('session-reopen-first', 'resume');

    expect(pass.reopened).toBeFalsy();
  });

  it('suppresses Stop and SessionEnd until the reopened session has own activity', async () => {
    const sessionId = 'session-reopen-suppress';
    const path = writeTranscript(`${sessionId}.jsonl`, [
      user('u1', '2026-11-01T10:00:00.000Z'),
      assistant('a1', 'msg-1', '2026-11-01T10:00:05.000Z'),
    ]);
    await startSession(sessionId, 'startup');
    await mainEvents(sessionId, path, 'Stop');

    await startSession(sessionId, 'resume');
    const idle = await openMainTranscriptPass(sessionId, path, 'Stop');
    await idle.finalize(true);
    const idleEnd = await openSessionEndPass(sessionId, path, '/repo');
    await idleEnd.finalize(true);

    expect(idle.suppressLifecycle).toBe(true);
    expect(idle.events).toEqual([]);
    expect(idleEnd.suppressLifecycle).toBe(true);
    expect(idleEnd.events).toEqual([]);

    appendFileSync(path, [user('u2', '2026-11-07T10:00:00.000Z'), assistant('a2', 'msg-2', '2026-11-07T10:00:05.000Z')].join('\n') + '\n');
    const active = await openMainTranscriptPass(sessionId, path, 'Stop');
    await active.finalize(true);

    expect(active.suppressLifecycle).toBe(false);
    expect(active.events.filter((e) => e.type === 'agent.usage.request')).toHaveLength(1);
    expect(active.events.some((e) => e.type === 'agent.session.summary')).toBe(true);

    const end = await openSessionEndPass(sessionId, path, '/repo');
    await end.finalize(true);
    expect(end.suppressLifecycle).toBe(false);
  });

  it('keeps a reopened idle session silent when the lock wait times out, and still forwards the hook of one that is not idle', async () => {
    const idleId = 'session-reopen-lock-timeout';
    const path = writeTranscript(`${idleId}.jsonl`, [
      user('u1', '2026-11-01T10:00:00.000Z'),
      assistant('a1', 'msg-1', '2026-11-01T10:00:05.000Z'),
    ]);
    await startSession(idleId, 'startup');
    await mainEvents(idleId, path, 'Stop');
    await startSession(idleId, 'resume');

    lockWait.timeOut = true;
    try {
      const idle = await openMainTranscriptPass(idleId, path, 'Stop');
      const idleEnd = await openSessionEndPass(idleId, path, '/repo');
      expect(idle.suppressLifecycle).toBe(true);
      expect(idle.events).toEqual([]);
      expect(idleEnd.suppressLifecycle).toBe(true);

      const ordinary = await openMainTranscriptPass('session-ordinary-lock-timeout', path, 'Stop');
      expect(ordinary.suppressLifecycle).toBeFalsy();
    } finally {
      lockWait.timeOut = false;
    }
  });

  it('keeps forwarding Stop for a new session that has no lines yet', async () => {
    const sessionId = 'session-reopen-fresh';
    const path = writeTranscript(`${sessionId}.jsonl`, []);
    await startSession(sessionId, 'startup');

    const pass = await openMainTranscriptPass(sessionId, path, 'Stop');
    await pass.finalize(true);

    expect(pass.suppressLifecycle).toBeFalsy();
  });

  it('re-arms suppression on a second resume', async () => {
    const sessionId = 'session-reopen-rearm';
    const path = writeTranscript(`${sessionId}.jsonl`, [user('u1', '2026-11-01T10:00:00.000Z')]);
    await startSession(sessionId, 'startup');
    await startSession(sessionId, 'resume');
    appendFileSync(path, assistant('a1', 'msg-1', '2026-11-02T10:00:05.000Z') + '\n');
    await mainEvents(sessionId, path, 'Stop');

    await startSession(sessionId, 'resume');
    const idle = await openMainTranscriptPass(sessionId, path, 'Stop');
    await idle.finalize(true);

    expect(idle.suppressLifecycle).toBe(true);
  });
  it('keeps a reopened session silent when the reopen only appends non-message records', async () => {
    const sessionId = 'session-reopen-records-only';
    const path = writeTranscript(`${sessionId}.jsonl`, [
      user('u1', '2026-11-01T10:00:00.000Z'),
      assistant('a1', 'msg-1', '2026-11-01T10:00:05.000Z'),
    ]);
    await startSession(sessionId, 'startup');
    await mainEvents(sessionId, path, 'Stop');
    await startSession(sessionId, 'resume');

    appendFileSync(
      path,
      [
        JSON.stringify({ type: 'attachment', uuid: 'att-1', timestamp: '2026-11-07T18:17:46.000Z', attachment: { type: 'hook_success', hookEvent: 'SessionStart' } }),
        JSON.stringify({ type: 'permission-mode', permissionMode: 'auto', sessionId }),
        JSON.stringify({ type: 'last-prompt', leafUuid: 'a1', sessionId }),
      ].join('\n') + '\n'
    );
    const idle = await openMainTranscriptPass(sessionId, path, 'Stop');
    await idle.finalize(true);

    expect(idle.suppressLifecycle).toBe(true);
    expect(idle.events).toEqual([]);
  });

  it('reports an env change made at resume once the reopened session is active', async () => {
    const sessionId = 'session-reopen-env';
    const path = writeTranscript(`${sessionId}.jsonl`, [
      user('u1', '2026-11-01T10:00:00.000Z'),
      assistant('a1', 'msg-1', '2026-11-01T10:00:05.000Z'),
    ]);
    await startSession(sessionId, 'startup');
    await mainEvents(sessionId, path, 'Stop');

    const resume = await openSessionStartPass(sessionId, 'sha-start', { ...sessionEnvFixture, permission_mode: 'plan' }, 'resume');
    await resume.finalize(true);
    appendFileSync(path, [user('u2', '2026-11-07T10:00:00.000Z'), assistant('a2', 'msg-2', '2026-11-07T10:00:05.000Z')].join('\n') + '\n');
    const active = await openMainTranscriptPass(sessionId, path, 'Stop', {
      effort: sessionEnvFixture.effort,
      permissionMode: 'plan',
    });
    await active.finalize(true);

    const env = active.events.filter((e) => e.type === 'agent.session.env');
    expect(env).toHaveLength(1);
    expect(env[0]).toMatchObject({ permission_mode: 'plan' });
  });

  it('keeps the env change for the first active Stop when an idle reopened Stop runs first', async () => {
    const sessionId = 'session-reopen-idle-stop-env';
    const path = writeTranscript(`${sessionId}.jsonl`, [
      user('u1', '2026-11-01T10:00:00.000Z'),
      assistant('a1', 'msg-1', '2026-11-01T10:00:05.000Z'),
    ]);
    await startSession(sessionId, 'startup');
    await mainEvents(sessionId, path, 'Stop');

    const resume = await openSessionStartPass(sessionId, 'sha-start', { ...sessionEnvFixture, permission_mode: 'plan' }, 'resume');
    await resume.finalize(true);
    const envCheck = { effort: sessionEnvFixture.effort, permissionMode: 'plan' };

    const idle = await openMainTranscriptPass(sessionId, path, 'Stop', envCheck);
    await idle.finalize(true);
    expect(idle.suppressLifecycle).toBe(true);
    expect(idle.events).toEqual([]);

    appendFileSync(path, [user('u2', '2026-11-07T10:00:00.000Z'), assistant('a2', 'msg-2', '2026-11-07T10:00:05.000Z')].join('\n') + '\n');
    const active = await openMainTranscriptPass(sessionId, path, 'Stop', envCheck);
    await active.finalize(true);

    expect(active.suppressLifecycle).toBe(false);
    expect(active.events.filter((e) => e.type === 'agent.session.env')).toHaveLength(1);
  });

  it('keeps subagent usage for the first active pass when an idle reopen ends first', async () => {
    const sessionId = 'session-reopen-subagent';
    const path = writeTranscript(`${sessionId}.jsonl`, [
      user('u1', '2026-11-01T10:00:00.000Z'),
      assistant('a1', 'msg-1', '2026-11-01T10:00:05.000Z'),
    ]);
    writeSubagentFixture(sessionId, 'a1', [usageLine({ uuid: 'uuid-sa-1', messageId: 'msg-sa-1', outputTokens: 777 })]);
    await startSession(sessionId, 'startup');
    await mainEvents(sessionId, path, 'Stop');

    await startSession(sessionId, 'resume');
    const idleEnd = await openSessionEndPass(sessionId, path, '/repo');
    await idleEnd.finalize(true);
    expect(idleEnd.events).toEqual([]);

    await startSession(sessionId, 'resume');
    appendFileSync(path, [user('u2', '2026-11-07T10:00:00.000Z'), assistant('a2', 'msg-2', '2026-11-07T10:00:05.000Z')].join('\n') + '\n');
    const end = await openSessionEndPass(sessionId, path, '/repo');
    await end.finalize(true);

    expect(end.events.filter((e) => e.type === 'agent.subagent.usage').map((e) => e.agent_id)).toEqual(['a1']);
  });

  it('keeps a reopened session silent when the reopen appends a synthetic answer without usage or ids', async () => {
    const sessionId = 'session-reopen-synthetic-idless';
    const path = writeTranscript(`${sessionId}.jsonl`, [
      user('u1', '2026-11-01T10:00:00.000Z'),
      assistant('a1', 'msg-1', '2026-11-01T10:00:05.000Z'),
    ]);
    await startSession(sessionId, 'startup');
    await mainEvents(sessionId, path, 'Stop');
    await startSession(sessionId, 'resume');

    appendFileSync(
      path,
      JSON.stringify({
        type: 'assistant',
        uuid: 'syn-1',
        timestamp: '2026-11-07T18:17:46.000Z',
        message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] },
      }) + '\n'
    );
    const idle = await openMainTranscriptPass(sessionId, path, 'Stop');
    await idle.finalize(true);

    expect(idle.suppressLifecycle).toBe(true);
    expect(idle.events).toEqual([]);
  });

  it('keeps a compaction made while reopened and idle for the first PostCompact after activity', async () => {
    const sessionId = 'session-reopen-postcompact';
    const path = writeTranscript(`${sessionId}.jsonl`, [
      user('u1', '2026-11-01T10:00:00.000Z'),
      assistant('a1', 'msg-1', '2026-11-01T10:00:05.000Z'),
    ]);
    await startSession(sessionId, 'startup');
    await mainEvents(sessionId, path, 'Stop');
    await startSession(sessionId, 'resume');

    appendFileSync(
      path,
      JSON.stringify({
        type: 'system',
        subtype: 'compact_boundary',
        timestamp: '2026-11-07T10:00:00.000Z',
        compactMetadata: { trigger: 'manual', preTokens: 1000, postTokens: 300, durationMs: 5_000 },
      }) + '\n'
    );
    const idle = await openPostCompactPass(sessionId, path, 100);
    await idle.finalize(true);
    expect(idle.events).toEqual([]);

    appendFileSync(path, [user('u2', '2026-11-07T10:05:00.000Z'), assistant('a2', 'msg-2', '2026-11-07T10:05:05.000Z')].join('\n') + '\n');
    const active = await openPostCompactPass(sessionId, path, 100);
    await active.finalize(true);

    expect(active.events.filter((e) => e.type === 'agent.session.compact.done')).toHaveLength(1);
  });

  it('keeps an env change seen while reopened and idle for the first env check after activity', async () => {
    const sessionId = 'session-reopen-envcheck';
    const path = writeTranscript(`${sessionId}.jsonl`, [
      user('u1', '2026-11-01T10:00:00.000Z'),
      assistant('a1', 'msg-1', '2026-11-01T10:00:05.000Z'),
    ]);
    await startSession(sessionId, 'startup');
    await mainEvents(sessionId, path, 'Stop');
    await startSession(sessionId, 'resume');

    resolveVolatileSessionEnvFieldsMock.mockResolvedValue({
      effort: 'high',
      permission_mode: sessionEnvFixture.permission_mode,
      os: sessionEnvFixture.os,
      arch: sessionEnvFixture.arch,
      node_version: sessionEnvFixture.node_version,
      timezone: sessionEnvFixture.timezone,
      hostname_hash: sessionEnvFixture.hostname_hash,
    });
    const input = { effort: 'high', permissionMode: sessionEnvFixture.permission_mode };

    const idle = await openSessionEnvCheckPass(sessionId, input);
    await idle.finalize(true);
    expect(idle.sessionEnvFields).toBeNull();

    appendFileSync(path, [user('u2', '2026-11-07T10:00:00.000Z'), assistant('a2', 'msg-2', '2026-11-07T10:00:05.000Z')].join('\n') + '\n');
    const active = await openMainTranscriptPass(sessionId, path, 'Stop');
    await active.finalize(true);

    const check = await openSessionEnvCheckPass(sessionId, input);
    await check.finalize(true);
    expect(check.sessionEnvFields).toMatchObject({ effort: 'high' });
  });

  it('survives a corrupt inheritedUuids value in the saved state', async () => {
    const sessionId = 'session-corrupt-inherited';
    const path = writeTranscript(`${sessionId}.jsonl`, [user('u1', '2026-11-01T10:00:00.000Z'), assistant('a1', 'msg-1', '2026-11-01T10:00:05.000Z')]);
    const stateDir = join(codemieHome, 'analytics', 'state');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, `${sessionId}.json`), JSON.stringify({ inheritedUuids: 'oops', inheritedResolved: true }));

    const events = await mainEvents(sessionId, path, 'Stop');

    expect(events.filter((e) => e.type === 'agent.usage.request')).toHaveLength(1);
  });
});

describe('price_meta on usage requests and session summaries', () => {
  const SONNET = 'claude-sonnet-4-5-20250929';
  const HAIKU = 'claude-haiku-4-5-20251001';

  const usageOf = (events: Record<string, unknown>[]): Record<string, unknown>[] =>
    events.filter((e) => e.type === 'agent.usage.request');
  const metaModels = (event: Record<string, unknown> | undefined): string[] =>
    Object.keys((event?.price_meta as { models?: Record<string, unknown> } | undefined)?.models ?? {});

  it('puts a meta on exactly one usage request of the first pass, covering every priceable model of the pass', async () => {
    const sessionId = 'session-price-meta-first';
    const transcriptPath = writeTranscript('transcript-price-meta-first.jsonl', [
      usageLine({ uuid: 'u1', messageId: 'msg-1', outputTokens: 10, model: SONNET }),
      usageLine({ uuid: 'u2', messageId: 'msg-2', outputTokens: 10, model: HAIKU }),
      usageLine({ uuid: 'u3', messageId: 'msg-3', outputTokens: 10, model: 'totally-unknown-model' }),
    ]);

    const usage = usageOf(await mainEvents(sessionId, transcriptPath, 'PreCompact'));
    const withMeta = usage.filter((e) => 'price_meta' in e);

    expect(usage).toHaveLength(3);
    expect(withMeta).toHaveLength(1);
    expect(withMeta[0].price_meta).toMatchObject({ version: 1, source: 'litellm' });
    expect(metaModels(withMeta[0])).toEqual([HAIKU, SONNET]);
    expect(withMeta[0]).not.toHaveProperty('price_meta.models.totally-unknown-model');
  });

  it('sends no meta on a later pass that brings no new model, and never price_meta: null', async () => {
    const sessionId = 'session-price-meta-second';
    const transcriptPath = writeTranscript('transcript-price-meta-second.jsonl', [
      usageLine({ uuid: 'u1', messageId: 'msg-1', outputTokens: 10, model: SONNET }),
    ]);
    await mainEvents(sessionId, transcriptPath, 'PreCompact');

    appendFileSync(transcriptPath, usageLine({ uuid: 'u2', messageId: 'msg-2', outputTokens: 10, model: SONNET }) + '\n');
    const usage = usageOf(await mainEvents(sessionId, transcriptPath, 'PreCompact'));

    expect(usage).toHaveLength(1);
    expect(usage[0]).not.toHaveProperty('price_meta');
  });

  it('lists old and new models when a later pass introduces a model', async () => {
    const sessionId = 'session-price-meta-new-model';
    const transcriptPath = writeTranscript('transcript-price-meta-new-model.jsonl', [
      usageLine({ uuid: 'u1', messageId: 'msg-1', outputTokens: 10, model: SONNET }),
    ]);
    await mainEvents(sessionId, transcriptPath, 'PreCompact');

    appendFileSync(transcriptPath, usageLine({ uuid: 'u2', messageId: 'msg-2', outputTokens: 10, model: HAIKU }) + '\n');
    const usage = usageOf(await mainEvents(sessionId, transcriptPath, 'PreCompact'));

    expect(usage).toHaveLength(1);
    expect(metaModels(usage[0])).toEqual([HAIKU, SONNET]);
  });

  it('covers models first seen in a subagent pass, on the subagent pass itself', async () => {
    const sessionId = 'session-price-meta-subagent';
    const transcriptPath = writeTranscript('transcript-price-meta-subagent.jsonl', [
      usageLine({ uuid: 'u1', messageId: 'msg-1', outputTokens: 10, model: SONNET }),
    ]);
    await mainEvents(sessionId, transcriptPath, 'PreCompact');

    const file = writeSubagentFixture(sessionId, 'a1', [
      usageLine({ uuid: 's1', messageId: 'msg-s1', outputTokens: 10, model: HAIKU }),
    ]);
    const usage = usageOf(await subagentEvents(sessionId, file));

    expect(usage).toHaveLength(1);
    expect(metaModels(usage[0])).toEqual([HAIKU, SONNET]);
  });

  it.each(['Stop', 'SessionEnd'] as const)('puts a meta for every model of the session on each %s summary', async (trigger) => {
    const sessionId = `session-price-meta-summary-${trigger}`;
    const transcriptPath = writeTranscript(`transcript-price-meta-summary-${trigger}.jsonl`, [
      usageLine({ uuid: 'u1', messageId: 'msg-1', outputTokens: 10, model: SONNET }),
      usageLine({ uuid: 'u2', messageId: 'msg-2', outputTokens: 0, model: '<synthetic>', isApiErrorMessage: true }),
    ]);
    const first = (await mainEvents(sessionId, transcriptPath, 'Stop')).find((e) => e.type === 'agent.session.summary');
    expect(metaModels(first)).toEqual([SONNET]);

    appendFileSync(transcriptPath, usageLine({ uuid: 'u3', messageId: 'msg-3', outputTokens: 10, model: HAIKU }) + '\n');
    const second = (await mainEvents(sessionId, transcriptPath, trigger)).find((e) => e.type === 'agent.session.summary');
    expect(second?.price_meta).toMatchObject({ version: 1, source: 'litellm' });
    expect(metaModels(second)).toEqual([HAIKU, SONNET]);

    // A pass with nothing new still carries the full meta on its summary.
    const third = (await mainEvents(sessionId, transcriptPath, trigger)).find((e) => e.type === 'agent.session.summary');
    expect(metaModels(third)).toEqual([HAIKU, SONNET]);
  });

  it('still sends usage rows and the summary, without price_meta, when the price file cannot be used', async () => {
    const sessionId = 'session-price-meta-fault';
    const transcriptPath = writeTranscript('transcript-price-meta-fault.jsonl', [
      usageLine({ uuid: 'u1', messageId: 'msg-1', outputTokens: 10, model: SONNET }),
    ]);
    priceMetaFault.throw = true;
    try {
      const events = await mainEvents(sessionId, transcriptPath, 'Stop');
      const summary = events.find((e) => e.type === 'agent.session.summary');

      expect(usageOf(events)).toHaveLength(1);
      expect(usageOf(events)[0]).not.toHaveProperty('price_meta');
      expect(summary).toBeDefined();
      expect(summary).not.toHaveProperty('price_meta');
    } finally {
      priceMetaFault.throw = false;
    }
  });

  it('covers a model first used by a SessionEnd backstop subagent on the final summary', async () => {
    const sessionId = 'session-price-meta-backstop';
    const transcriptPath = writeTranscript(`${sessionId}.jsonl`, [
      usageLine({ uuid: 'u1', messageId: 'msg-1', outputTokens: 10, model: SONNET }),
    ]);
    writeSubagentFixture(sessionId, 'late', [
      usageLine({ uuid: 's1', messageId: 'msg-s1', outputTokens: 10, model: HAIKU }),
    ]);

    const pass = await openSessionEndPass(sessionId, transcriptPath, '/repo');
    await pass.finalize(true);

    expect(metaModels(pass.events.find((e) => e.type === 'agent.session.summary'))).toEqual([HAIKU, SONNET]);
  });

  it('leaves price_meta off a summary when no model of the session is priceable', async () => {
    const sessionId = 'session-price-meta-summary-none';
    const transcriptPath = writeTranscript('transcript-price-meta-summary-none.jsonl', [
      usageLine({ uuid: 'u1', messageId: 'msg-1', outputTokens: 10, model: 'totally-unknown-model' }),
    ]);
    const events = await mainEvents(sessionId, transcriptPath, 'Stop');

    expect(events.find((e) => e.type === 'agent.session.summary')).not.toHaveProperty('price_meta');
    expect(usageOf(events)[0]).not.toHaveProperty('price_meta');
  });
});

describe('names with a space in a reduced session (EPMCDME-19112)', () => {
  const call = (id: string, name: string, input: object): string =>
    JSON.stringify({ type: 'assistant', uuid: `u-${id}`, timestamp: '2026-12-01T10:00:00.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
  const result = (id: string, isError: boolean): string =>
    JSON.stringify({ type: 'user', uuid: `r-${id}`, timestamp: '2026-12-01T10:00:01.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: 'x' }] } });
  const LINES = [
    call('s1', 'Skill', { skill: 'review the SECRET contract' }), result('s1', true),
    call('s2', 'Skill', { skill: 'my skill' }), result('s2', false),
    call('s3', 'Skill', { skill: 'unanswered SECRET text' }),
    call('a1', 'Agent', { subagent_type: 'my reviewer' }), result('a1', false),
    call('a2', 'Agent', { subagent_type: 'SECRET agent text' }), result('a2', true),
  ];
  const write = (name: string): string => {
    const path = join(transcriptDir, name);
    writeFileSync(path, LINES.join('\n') + '\n');
    return path;
  };
  const reduce = (event: Record<string, unknown>): Record<string, unknown> =>
    reduceHookEvent({ ...event }, claudeConfirmedNames(event['type'], event));

  it('keeps names whose call succeeded and replaces the others in the session summary', async () => {
    const events = await mainEvents('names-main', write('names-main.jsonl'), 'Stop');
    const summary = events.find((e) => e['type'] === 'agent.session.summary') as Record<string, unknown>;
    const envelope = { sessionId: 'names-main', project: 'p', repository: 'r', cliVersion: '0', entrypoint: 'e', clientVersion: '1' };

    for (const reduced of [reduce(summary), stampCoworkEvent(summary, envelope, '', { reduced: true })]) {
      expect(reduced['skills']).toEqual({ 'my skill': 1, 'REDACTED:SKILLS': 2 });
      expect(reduced['agents']).toEqual({ 'my reviewer': 1 });
      expect(JSON.stringify(reduced)).not.toContain('SECRET');
    }
  });

  it('does the same for the skills of a subagent and keeps its own type', async () => {
    const events = await subagentEvents('names-sub', { agentId: 'sub-1', filePath: write('agent-sub-1.jsonl'), agentType: 'my reviewer' });
    const usage = events.find((e) => e['type'] === 'agent.subagent.usage') as Record<string, unknown>;
    expect(reduce(usage)).toMatchObject({ agent_type: 'my reviewer', skills: { 'my skill': 1, 'REDACTED:SKILLS': 2 } });
  });

  describe('scope_name of a usage request', () => {
    const usageLine = (id: string, extra: object = {}): string =>
      JSON.stringify({
        type: 'assistant', uuid: `m-${id}`, timestamp: '2026-12-01T10:00:02.000Z', ...extra,
        message: { id, role: 'assistant', model: 'claude-sonnet-5-5', content: [], usage: { input_tokens: 1, output_tokens: 1 } },
      });
    const scopes = async (session: string, path: string): Promise<Record<string, unknown>> =>
      Object.fromEntries(
        (await mainEvents(session, path, 'Stop'))
          .filter((e) => e['type'] === 'agent.usage.request')
          .map((e) => [e['message_id'], reduce(e)['scope_name']])
      );
    const save = (name: string, lines: string[], flag = 'w'): string => {
      const path = join(transcriptDir, name);
      writeFileSync(path, lines.join('\n') + '\n', { flag });
      return path;
    };

    it('replaces the name of a failed or unanswered call and keeps a real one', async () => {
      const path = save('scope-main.jsonl', [
        call('s1', 'Skill', { skill: 'review the SECRET contract' }), result('s1', true), usageLine('failed'),
        call('s2', 'Skill', { skill: 'my skill' }), result('s2', false), usageLine('real'),
        call('s3', 'Skill', { skill: 'unanswered SECRET text' }), usageLine('unanswered'),
        usageLine('attributed', { attributionSkill: 'marked skill' }),
      ]);
      expect(await scopes('scope-main', path)).toEqual({
        failed: 'REDACTED:SCOPE-NAME', real: 'my skill', unanswered: 'REDACTED:SCOPE-NAME', attributed: 'marked skill',
      });
    });

    it('matches a result to a call read by an earlier hook', async () => {
      const path = save('scope-split.jsonl', [call('s1', 'Skill', { skill: 'my skill' })]);
      await scopes('scope-split', path);
      save('scope-split.jsonl', [result('s1', false), usageLine('later')], 'a');
      expect(await scopes('scope-split', path)).toEqual({ later: 'my skill' });
    });

    it('keeps the type of the subagent that ran', async () => {
      const filePath = save('agent-scope-1.jsonl', [usageLine('sub')]);
      const events = await subagentEvents('scope-sub', { agentId: 'scope-1', filePath, agentType: 'my reviewer' });
      const usage = events.find((e) => e['type'] === 'agent.usage.request') as Record<string, unknown>;
      expect(reduce(usage)['scope_name']).toBe('my reviewer');
      const totals = reduce(events.find((e) => e['type'] === 'agent.subagent.usage') as Record<string, unknown>);
      expect(totals['usage']).toEqual([expect.objectContaining({ scope_kind: 'agent', scope_name: 'my reviewer' })]);
    });
  });

  it('never puts the proof on the event itself', async () => {
    const events = await mainEvents('names-wire', write('names-wire.jsonl'), 'Stop');
    const summary = events.find((e) => e['type'] === 'agent.session.summary') as Record<string, unknown>;
    expect(Reflect.ownKeys(summary).filter((key) => /confirm/i.test(String(key)))).toEqual([]);
    expect(reduceHookEvent({ ...summary })['skills']).toEqual({ 'REDACTED:SKILLS': 3 });
  });
});
