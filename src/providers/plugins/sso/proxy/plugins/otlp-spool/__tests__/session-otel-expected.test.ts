/**
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  it('is false for a claude-code-otlp line marked otel:false, true when an unmarked one follows', async () => {
    const marked = JSON.stringify({ agentName: 'claude-code-otlp', otel: false, hookEvent: '{}' }) + '\n';
    expect(await check(marked + marked)).toBe(false);
    expect(await check(marked + line('claude-code-otlp'))).toBe(true);
  });
  it('re-reads a cached not-expected result when the file grows, and keeps the wait on a read error', async () => {
    const { sessionOtelExpected } = await import('../session-otel-expected.js');
    const id = `s${n++}`;
    const file = join(state.root, `${id}.hooks.ndjson`);
    await writeFile(file, line('copilot-cli-otlp'));
    expect(await sessionOtelExpected(id)).toBe(false);
    expect(await sessionOtelExpected(id)).toBe(false);
    await writeFile(file, line('copilot-cli-otlp') + line('claude-code-otlp'));
    expect(await sessionOtelExpected(id)).toBe(true);

    const dirId = `s${n++}`;
    await mkdir(join(state.root, `${dirId}.hooks.ndjson`)); // readFile fails with EISDIR, not ENOENT
    expect(await sessionOtelExpected(dirId)).toBe(true);
  });
  it('ignores an unterminated last line, which neither decides nor sticks', async () => {
    const { sessionOtelExpected } = await import('../session-otel-expected.js');
    const id = `s${n++}`;
    const file = join(state.root, `${id}.hooks.ndjson`);
    // Another process is mid-append: the half line would not parse and, read as a line, would expect OTEL for good.
    // Appends only, as in the spool: a rewrite of the same size within one mtime tick would hit the negative cache.
    const whole = line('copilot-cli-otlp');
    await writeFile(file, whole + whole.slice(0, 20));
    expect(await sessionOtelExpected(id)).toBe(false);
    await appendFile(file, whole.slice(20));
    expect(await sessionOtelExpected(id)).toBe(false);
    await appendFile(file, line('claude-code-otlp'));
    expect(await sessionOtelExpected(id)).toBe(true);
  });
  it('keeps the wait, uncached, while the file holds nothing but an unfinished line', async () => {
    const { sessionOtelExpected } = await import('../session-otel-expected.js');
    const id = `s${n++}`;
    const file = join(state.root, `${id}.hooks.ndjson`);
    await writeFile(file, '{"agentName":"copilot-cli-otlp"');
    expect(await sessionOtelExpected(id)).toBe(true);
    await writeFile(file, line('copilot-cli-otlp'));
    expect(await sessionOtelExpected(id)).toBe(false);
  });
  it('still keeps the wait for a complete line that does not parse', async () => {
    expect(await check('not json\n')).toBe(true);
  });
  it('is false for a missing file and an empty file', async () => {
    expect(await check()).toBe(false);
    expect(await check('\n\n')).toBe(false);
  });
});
