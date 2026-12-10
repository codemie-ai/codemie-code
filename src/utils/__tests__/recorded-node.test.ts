import { dirname, join, resolve } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveRecordedNode } from '../recorded-node.js';

/** The real path of each linked path; a path not in it is real; a path in `broken` cannot be resolved. */
const fsState = vi.hoisted(() => ({ links: new Map<string, string>(), broken: new Set<string>() }));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const native = (p: string, cb: (err: Error | null, real?: string) => void): void => {
    if (fsState.broken.has(p)) cb(new Error(`ENOENT: ${p}`));
    else cb(null, fsState.links.get(p) ?? p);
  };
  const realpath = Object.assign((p: string, cb: (err: Error | null, real?: string) => void) => native(p, cb), { native });
  return { ...actual, realpath, default: { ...actual, realpath } };
});

const { getCommandPath } = vi.hoisted(() => ({ getCommandPath: vi.fn() }));
vi.mock('../processes.js', () => ({ getCommandPath }));

const RUNNING = process.execPath;
const PATH_FOLDER = resolve('shims', 'node-current', 'bin');
const PATH_NODE = join(PATH_FOLDER, 'node');

describe('resolveRecordedNode', () => {
  beforeEach(() => {
    fsState.links.clear();
    fsState.broken.clear();
    getCommandPath.mockReset();
  });

  it('the PATH node resolves to the running binary through a linked folder: the running binary', async () => {
    getCommandPath.mockResolvedValue(PATH_NODE);
    fsState.links.set(PATH_NODE, RUNNING);
    fsState.links.set(PATH_FOLDER, dirname(RUNNING));

    expect(await resolveRecordedNode()).toBe(RUNNING);
  });

  it('the PATH node is the running binary and its folder is real: the PATH node', async () => {
    getCommandPath.mockResolvedValue(PATH_NODE);
    fsState.links.set(PATH_NODE, RUNNING);

    expect(await resolveRecordedNode()).toBe(PATH_NODE);
  });

  it('the PATH node is another binary: the running binary', async () => {
    getCommandPath.mockResolvedValue(PATH_NODE);

    expect(await resolveRecordedNode()).toBe(RUNNING);
  });

  it('no node on PATH: the running binary', async () => {
    getCommandPath.mockResolvedValue(null);

    expect(await resolveRecordedNode()).toBe(RUNNING);
  });

  it('a PATH answer that is not absolute: the running binary', async () => {
    getCommandPath.mockResolvedValue(join('bin', 'node'));
    fsState.links.set(join('bin', 'node'), RUNNING);

    expect(await resolveRecordedNode()).toBe(RUNNING);
  });

  it('a lookup that throws: the running binary, nothing thrown', async () => {
    getCommandPath.mockRejectedValue(new Error('where.exe timed out'));

    expect(await resolveRecordedNode()).toBe(RUNNING);
  });

  it('a real-path call that throws: the running binary, nothing thrown', async () => {
    getCommandPath.mockResolvedValue(PATH_NODE);
    fsState.links.set(PATH_NODE, RUNNING);
    fsState.broken.add(PATH_FOLDER);

    expect(await resolveRecordedNode()).toBe(RUNNING);
  });
});
