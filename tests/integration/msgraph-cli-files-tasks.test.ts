/**
 * `codemie msgraph` files and tasks end to end: `drive download` into the working directory, `planner tasks --mine`
 * (Planner rejects OData options, the fake answers 400 to them) and the To Do write gate. Real CLI against the
 * loopback fake Graph. Run `npm run build` first.
 */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnMsgraph, startFakeGraph, type FakeGraph } from '../helpers/fake-graph.js';

describe('msgraph files and tasks', () => {
  let graph: FakeGraph;
  beforeAll(async () => {
    graph = await startFakeGraph();
    graph.on('GET', '/v1.0/me/drive/items/ITEM1', {
      json: { id: 'ITEM1', name: 'report.txt', size: 11, file: {}, parentReference: { driveId: 'D1' } },
    });
    graph.on('GET', '/v1.0/me/drive/items/ITEM1/content', { text: 'hello drive' });
    graph.on('GET', '/v1.0/me/planner/tasks', {
      json: { value: [{ id: 'T1', title: 'Write notes', percentComplete: 0, assignments: {}, planId: 'P1', bucketId: 'B1' }] },
    });
    graph.on('GET', '/v1.0/planner/plans/P1', { json: { id: 'P1', title: 'Release' } });
    graph.on('GET', '/v1.0/planner/plans/P1/buckets', { json: { value: [{ id: 'B1', name: 'Todo' }] } });
    graph.on('GET', '/v1.0/me/todo/lists', { json: { value: [{ id: 'L1', displayName: 'Tasks' }] } });
  });
  afterAll(async () => {
    await graph.close();
  });

  it('drive download saves into the working directory', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'msgraph-cwd-'));
    try {
      const result = await spawnMsgraph({ graph, cwd, args: ['drive', 'download', 'ITEM1', '--out', '.', '--json'] });
      expect(result.code, result.stderr).toBe(0);
      expect(readFileSync(join(cwd, 'report.txt'), 'utf8')).toBe('hello drive');
      expect(JSON.parse(result.stdout)).toMatchObject({ name: 'report.txt', bytes: 11 });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('planner tasks --mine sends no OData option', async () => {
    const result = await spawnMsgraph({ graph, args: ['planner', 'tasks', '--mine', '--json'] });
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ items: [{ id: 'T1', title: 'Write notes', list: 'Release', bucket: 'Todo' }] });
    for (const request of graph.requests.filter((r) => r.path.includes('/planner'))) expect(request.url).not.toContain('?');
  });

  it('todo create is a dry run without --yes', async () => {
    const result = await spawnMsgraph({ graph, args: ['todo', 'create', '--list', 'L1', '--title', 'Renew certificate', '--json'] });
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ sent: false, would: { list: 'L1', title: 'Renew certificate' } });
    expect(graph.requests.some((r) => r.method === 'POST')).toBe(false);
  });

  it('todo create --yes is refused with exit 3 in a headless run', async () => {
    const result = await spawnMsgraph({
      graph,
      args: ['todo', 'create', '--list', 'L1', '--title', 'Renew certificate', '--yes'],
      env: { CODEMIE_MSGRAPH_HEADLESS: '1' },
    });
    expect(result.code, result.stderr).toBe(3);
    expect(graph.requests.some((r) => r.method === 'POST')).toBe(false);
  });
});
