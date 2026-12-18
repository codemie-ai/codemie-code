/**
 * Orca plugin decision matrix over an injected runner.
 * @group unit
 */
import { describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, symlink } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { assess, decide, parseInstalled, type InstalledPlugin } from '../decision.js';
import type { OrcaRunner } from '../runner.js';

async function withDirs<T>(fn: (bundled: string, other: string, root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'orca-decide-'));
  try {
    const bundled = join(root, 'bundled');
    const other = join(root, 'other');
    await mkdir(bundled);
    await mkdir(other);
    return await fn(bundled, other, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const listJson = (reference: string, contentHash: string) =>
  JSON.stringify({
    ok: true,
    result: { plugins: [{ pluginKey: 'local.codemie-budget', source: { kind: 'local-path', reference, contentHash } }] },
  });
const inspectJson = (hash?: string) => JSON.stringify({ ok: true, result: { contentHash: hash } });

function runnerOf(list: string | Error | { code: number }, inspect: string | Error | { code: number }): OrcaRunner {
  return async (args) => {
    const out = args[1] === 'list' ? list : inspect;
    if (out instanceof Error) throw out;
    if (typeof out === 'string') return { code: 0, stdout: out, stderr: '' };
    return { code: out.code, stdout: '', stderr: 'boom' };
  };
}

describe('decide', () => {
  it('not installed -> install', async () => {
    await withDirs(async (bundled) => {
      expect(await decide(null, 'h1', bundled)).toEqual({ action: 'install' });
    });
  });

  it('same hash, bundled source -> up-to-date', async () => {
    await withDirs(async (bundled) => {
      const installed: InstalledPlugin = { reference: bundled, contentHash: 'h1' };
      expect(await decide(installed, 'h1', bundled)).toEqual({ action: 'up-to-date' });
    });
  });

  it('bundled source compares real paths (symlink to the bundled dir)', async () => {
    await withDirs(async (bundled, _other, root) => {
      const link = join(root, 'link');
      await symlink(bundled, link);
      expect(await decide({ reference: link, contentHash: 'h1' }, 'h1', bundled)).toEqual({ action: 'up-to-date' });
    });
  });

  it('different hash, bundled source -> update', async () => {
    await withDirs(async (bundled) => {
      expect(await decide({ reference: bundled, contentHash: 'h0' }, 'h1', bundled)).toEqual({ action: 'update' });
    });
  });

  it('missing inspect hash counts as different', async () => {
    await withDirs(async (bundled) => {
      expect(await decide({ reference: bundled, contentHash: 'h0' }, undefined, bundled)).toEqual({ action: 'update' });
    });
  });

  it('different source path -> take-over, even with the same hash', async () => {
    await withDirs(async (bundled, other) => {
      expect(await decide({ reference: other, contentHash: 'h1' }, 'h1', bundled)).toEqual({
        action: 'take-over',
        reference: other,
      });
    });
  });

  it('dangling source (path gone) -> take-over, never update', async () => {
    await withDirs(async (bundled, _other, root) => {
      const gone = join(root, 'gone');
      expect(await decide({ reference: gone, contentHash: 'h0' }, 'h1', bundled)).toEqual({
        action: 'take-over',
        reference: gone,
      });
    });
  });

  it('missing reference -> take-over', async () => {
    await withDirs(async (bundled) => {
      expect((await decide({ contentHash: 'h1' }, 'h1', bundled)).action).toBe('take-over');
    });
  });
});

describe('parseInstalled', () => {
  it('accepts a bare array, {plugins} and {result:{plugins}}', () => {
    const entry = { pluginKey: 'local.codemie-budget', source: { reference: '/x', contentHash: 'h' } };
    const expected = { reference: '/x', contentHash: 'h' };
    expect(parseInstalled([entry])).toEqual(expected);
    expect(parseInstalled({ plugins: [entry] })).toEqual(expected);
    expect(parseInstalled({ result: { plugins: [entry] } })).toEqual(expected);
    expect(parseInstalled({ result: [{ id: 'local.codemie-budget' }] })).toEqual({});
  });

  it('returns null when absent or malformed', () => {
    expect(parseInstalled({ result: { plugins: [{ pluginKey: 'other' }] } })).toBeNull();
    expect(parseInstalled('nope')).toBeNull();
    expect(parseInstalled(null)).toBeNull();
  });
});

describe('assess', () => {
  it('Orca missing (no runner)', async () => {
    expect(await assess(null, '/x')).toEqual({ status: 'orca-missing' });
  });

  it('command failing: non-zero exit', async () => {
    const result = await assess(runnerOf({ code: 1 }, inspectJson('h')), '/x');
    expect(result).toMatchObject({ status: 'failing' });
  });

  it('command failing: runner rejects (timeout)', async () => {
    const result = await assess(runnerOf(new Error('timed out'), inspectJson('h')), '/x');
    expect(result).toMatchObject({ status: 'failing', detail: expect.stringContaining('timed out') });
  });

  it('command failing: unparsable list output', async () => {
    const result = await assess(runnerOf('not json', inspectJson('h')), '/x');
    expect(result).toMatchObject({ status: 'failing' });
  });

  it('inspect failing', async () => {
    const result = await assess(runnerOf(listJson('/x', 'h'), { code: 2 }), '/x');
    expect(result).toMatchObject({ status: 'failing' });
  });

  it('not installed', async () => {
    const empty = JSON.stringify({ ok: true, result: { plugins: [] } });
    const result = await assess(runnerOf(empty, inspectJson('h1')), '/x');
    expect(result).toMatchObject({ status: 'ok', installed: null, bundledHash: 'h1', decision: { action: 'install' } });
  });

  it('same hash and different hash', async () => {
    await withDirs(async (bundled) => {
      const same = await assess(runnerOf(listJson(bundled, 'h1'), inspectJson('h1')), bundled);
      expect(same).toMatchObject({ status: 'ok', decision: { action: 'up-to-date' } });
      const diff = await assess(runnerOf(listJson(bundled, 'h0'), inspectJson('h1')), bundled);
      expect(diff).toMatchObject({ status: 'ok', decision: { action: 'update' } });
    });
  });

  it('missing inspect hash is treated as different', async () => {
    await withDirs(async (bundled) => {
      const result = await assess(runnerOf(listJson(bundled, 'h0'), inspectJson(undefined)), bundled);
      expect(result).toMatchObject({ status: 'ok', bundledHash: undefined, decision: { action: 'update' } });
    });
  });

  it('inspects the bundled dir read-only', async () => {
    const calls: string[][] = [];
    const runner: OrcaRunner = async (args) => {
      calls.push(args);
      return { code: 0, stdout: args[1] === 'list' ? listJson('/x', 'h') : inspectJson('h'), stderr: '' };
    };
    await assess(runner, '/bundled/dir');
    expect(calls).toEqual([
      ['plugin', 'list', '--json'],
      ['plugin', 'inspect', '/bundled/dir', '--json'],
    ]);
  });
});
