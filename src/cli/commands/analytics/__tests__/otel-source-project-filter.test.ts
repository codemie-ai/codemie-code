import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RawSessionData } from '../types.js';

const sessionIn = (id: string, workingDirectory: string): RawSessionData =>
  ({
    sessionId: id,
    startEvent: { agentName: 'claude', data: { workingDirectory, startTime: 0 } },
    deltas: [],
  }) as unknown as RawSessionData;

vi.mock('../otel-loader.js', () => ({
  loadOtelSessions: () => ({
    rawSessions: [sessionIn('a', '/work/a/app'), sessionIn('b', '/work/b/app'), sessionIn('c', '/work/c/app')],
    costIndex: new Map(),
    summary: {},
  }),
}));

import { OtelSource } from '../sources/otel-source.js';

describe('OtelSource project filter', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'otel-source-project-'));
    file = join(dir, 'otel-events.jsonl');
    writeFileSync(file, '');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const ids = async (projectPattern?: string[]): Promise<string[]> => {
    const res = await new OtelSource(file).load({ filter: { projectPattern } } as never);
    return res.rawSessions.map((s) => s.sessionId);
  };

  it('keeps sessions from any listed project', async () => {
    expect(await ids(['/work/a', '/work/c'])).toEqual(['a', 'c']);
  });

  it('keeps none when no pattern matches', async () => {
    expect(await ids(['/work/z'])).toEqual([]);
  });

  it('treats an empty list as no filter', async () => {
    expect(await ids([])).toEqual(['a', 'b', 'c']);
  });
});
