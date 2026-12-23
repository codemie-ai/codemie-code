/**
 * The ingest collection's own members: the teardown of `sync uninstall`, the daemon start and restart of
 * `proxy start | restart` without `--profile`, and the status rows. The daemon and Claude Code's settings are stand-ins.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const h = vi.hoisted(() => ({
  order: [] as string[],
  startIngestDaemon: vi.fn(),
  restartIngestDaemon: vi.fn(),
  stopIngestDaemon: vi.fn(),
  removeClaudeCodeOtlpConfig: vi.fn(),
}));

vi.mock('../../../proxy/ingest-daemon.js', () => ({
  startIngestDaemon: h.startIngestDaemon,
  restartIngestDaemon: h.restartIngestDaemon,
  stopIngestDaemon: h.stopIngestDaemon,
  ensureIngestOtlpProxy: vi.fn(),
}));
vi.mock('../../../proxy/connectors/claude-code-otlp.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../proxy/connectors/claude-code-otlp.js')>()),
  removeClaudeCodeOtlpConfig: h.removeClaudeCodeOtlpConfig,
}));
vi.mock('../../../proxy/daemon-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../proxy/daemon-manager.js')>()),
  readState: vi.fn(async () => ({ mode: 'ingest' })),
}));

const URL_ = 'https://ingest.example.com/api';
let home: string;

beforeEach(() => {
  vi.resetModules();
  home = mkdtempSync(join(tmpdir(), 'ingest-collection-'));
  vi.stubEnv('CODEMIE_HOME', home);
  h.order.length = 0;
  h.startIngestDaemon.mockReset().mockResolvedValue({ url: 'http://127.0.0.1:4999' });
  h.restartIngestDaemon.mockReset().mockResolvedValue({ url: 'http://127.0.0.1:4999' });
  h.stopIngestDaemon.mockReset().mockImplementation(async () => { h.order.push('stop'); return true; });
  h.removeClaudeCodeOtlpConfig.mockReset().mockImplementation(async () => { h.order.push('config'); return { removed: true }; });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await (await import('@/utils/logger.js')).logger.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function ingestOf(record: { project?: string; consent?: 'yes' | 'no'; receiverAssignsOwner?: boolean; ingestHeaders?: Record<string, string> } = {}) {
  const { writeIngestDestination, storedDestinationPath } = await import('../stored-destination.js');
  await writeIngestDestination({ ingestUrl: URL_, receiverAssignsOwner: true, ...record });
  const { ingestCollection } = await import('../ingest.js');
  return { collection: ingestCollection(), recordPath: storedDestinationPath() };
}

describe('ingestCollection teardown', () => {
  it('removes Claude Code\'s entries, runs the install removal, stops the daemon, removes the record and answers true', async () => {
    const { collection, recordPath } = await ingestOf({ project: 'p' });
    const removeInstall = vi.fn(async () => { h.order.push('install'); });

    expect(await collection.teardown(removeInstall)).toBe(true);

    expect(h.order).toEqual(['config', 'install', 'stop']);
    expect(existsSync(recordPath)).toBe(false);
  });

  it('answers true when only the Claude Code entries were there, and leaves a record of another kind alone', async () => {
    h.removeClaudeCodeOtlpConfig.mockResolvedValue({ removed: false });
    const { collection } = await ingestOf();
    expect(await collection.teardown(async () => {})).toBe(true);

    const { writeLocalFolderDestination, storedDestinationPath } = await import('../stored-destination.js');
    await writeLocalFolderDestination();
    const { ingestCollection } = await import('../ingest.js');
    await ingestCollection().teardown(async () => {});
    expect(existsSync(storedDestinationPath())).toBe(true);
  });
});

describe('ingestCollection daemon', () => {
  it('start passes the parsed --port and prints the daemon URL', async () => {
    const { collection } = await ingestOf();
    await collection.daemon!.start({ port: '4123' });
    expect(h.startIngestDaemon).toHaveBeenCalledWith(4123);
    expect(vi.mocked(console.log).mock.calls.join('\n')).toContain('http://127.0.0.1:4999');
  });

  it('start without --port passes none; restart restarts the ingest daemon', async () => {
    const { collection } = await ingestOf();
    await collection.daemon!.start({});
    expect(h.startIngestDaemon).toHaveBeenCalledWith(undefined);
    await collection.daemon!.restart({});
    expect(h.restartIngestDaemon).toHaveBeenCalledTimes(1);
  });
});

describe('ingestCollection status', () => {
  it('prints the Mode: ingest row and the URL, project, consent and owner rows', async () => {
    const { collection } = await ingestOf({ project: 'minion-1', consent: 'yes' });
    const lines = await collection.statusLines!();
    expect(lines[0]).toContain('Mode: ingest');
    const text = lines.join('\n');
    expect(text).toContain(URL_);
    expect(text).toContain('minion-1');
    expect(text).toContain('yes');
    expect(text).toContain('assigned by the receiver');
  });

  it('status and doctor show the ingest header names, never their values; no row without headers', async () => {
    const withHeaders = await ingestOf({ project: 'p', ingestHeaders: { Authorization: 'Bearer s3cr3t-value', 'X-Extra': 'other-secret' } });
    const status = (await withHeaders.collection.statusLines!()).join('\n');
    const doctor = JSON.stringify(await withHeaders.collection.doctorSections!());
    for (const text of [status, doctor]) {
      expect(text).toContain('Authorization, X-Extra');
      expect(text).not.toContain('s3cr3t-value');
      expect(text).not.toContain('other-secret');
    }

    const plain = await ingestOf({ project: 'p' });
    expect((await plain.collection.statusLines!()).join('\n')).not.toContain('Headers');
    expect(JSON.stringify(await plain.collection.doctorSections!())).not.toContain('Headers');
  });

  it('prints no row when the record is not an ingest one', async () => {
    const { ingestCollection } = await import('../ingest.js');
    expect(await ingestCollection().statusLines!()).toEqual([]);
  });
});
