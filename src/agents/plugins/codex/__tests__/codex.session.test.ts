/**
 * Codex rollout parsing: the session model is the last `turn_context` model a record names.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexSessionAdapter } from '../codex.session.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codex-session-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function parsedModel(turnModels: unknown[]): Promise<unknown> {
  const file = join(dir, 'rollout-2026-12-17T10-00-00-0b1e0000-0000-4000-8000-000000000001.jsonl');
  const lines = [
    { timestamp: '2026-12-17T10:00:00Z', type: 'session_meta', payload: { id: '0b1e0000-0000-4000-8000-000000000001', timestamp: '2026-12-17T10:00:00Z', cwd: '/repo', model_provider: 'openai' } },
    ...turnModels.map((model) => ({ timestamp: '2026-12-17T10:00:01Z', type: 'turn_context', payload: { cwd: '/repo', model } })),
  ];
  writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const adapter = new CodexSessionAdapter({ name: 'codex', dataPaths: { home: '.codex', sessionsDir: 'sessions' } } as never);
  return (await adapter.parseSessionFile(file, 'codemie-session')).metadata?.model;
}

describe('CodexSessionAdapter.parseSessionFile model', () => {
  it('skips a non-string last turn_context model and keeps the earlier one', async () => {
    expect(await parsedModel(['gpt-5.5', 42])).toBe('gpt-5.5');
  });

  it('takes the last turn_context model, trimmed', async () => {
    expect(await parsedModel(['gpt-5.5', ' gpt-6-sol '])).toBe('gpt-6-sol');
  });

  it('falls back to the provider without a turn_context model', async () => {
    expect(await parsedModel([])).toBe('openai');
  });
});
