/**
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({ root: '' }));

vi.mock('../spool-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../spool-paths.js')>();
  const { join: pathJoin } = await import('node:path');
  return {
    ...actual,
    streamFile: (sessionId: string, stream: string): string => pathJoin(state.root, `${sessionId}.${stream}.ndjson`),
  };
});

const line = (agentName: string): string => JSON.stringify({ agentName, hookEvent: '{}' }) + '\n';
let n = 0;
async function check(content?: string): Promise<boolean> {
  const { sessionOtelExpected } = await import('../session-otel-expected.js');
  const id = `s${n++}`;
  if (content !== undefined) await writeFile(join(state.root, `${id}.hooks.ndjson`), content);
  return sessionOtelExpected(id);
}

describe('sessionOtelExpected', () => {
  beforeEach(async () => {
    state.root = await mkdtemp(join(tmpdir(), 'otlp-expected-'));
  });
  afterEach(async () => {
    await rm(state.root, { recursive: true, force: true });
  });

  it('is true for a claude-code-otlp line', async () => {
    expect(await check(line('claude-code-otlp'))).toBe(true);
  });
  it('is false when only copilot-cli-otlp lines exist', async () => {
    expect(await check(line('copilot-cli-otlp') + line('copilot-cli-otlp'))).toBe(false);
  });
  it('is true for a mix', async () => {
    expect(await check(line('copilot-cli-otlp') + line('claude-code-otlp'))).toBe(true);
  });
  it('is true for a bare line with no agentName', async () => {
    expect(await check('{"type":"x"}\n')).toBe(true);
  });
  it('is true for an agent line after a long non-matching prefix', async () => {
    expect(await check(line('copilot-cli-otlp').repeat(5000) + line('claude-code-otlp'))).toBe(true);
  });
  it('is false for a missing file and an empty file', async () => {
    expect(await check()).toBe(false);
    expect(await check('\n\n')).toBe(false);
  });
});
