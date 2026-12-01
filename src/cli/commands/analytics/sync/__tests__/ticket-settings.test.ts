import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { loadSyncSettings, loadTicketSettings, writeSyncSettings } from '../config-store.js';
import type { SyncSettings } from '../types.js';

describe('tickets section of the settings file', () => {
  let dir: string;
  let path: string;
  const settings: SyncSettings = { webhookUrl: 'https://example.com/hook', format: 'json', includeExternal: 'never', at: '03:00' };

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codemie-tickets-'));
    path = join(dir, 'analytics-sync.json');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('tolerates a missing file, invalid JSON and a bad section', async () => {
    expect(await loadTicketSettings(path)).toBeUndefined();
    await writeFile(path, '{not json');
    expect(await loadTicketSettings(path)).toBeUndefined();
    await writeFile(path, JSON.stringify({ tickets: 'nope' }));
    expect(await loadTicketSettings(path)).toBeUndefined();
  });

  it('reads the section even when no delivery target is configured', async () => {
    await writeFile(path, JSON.stringify({ tickets: { projects: ['au'], keyPattern: 7 } }));
    expect(await loadTicketSettings(path)).toEqual({ projects: ['AU'] });
  });

  it('loads it with the sync settings and keeps it when install rewrites the file', async () => {
    await writeFile(path, JSON.stringify({ ...settings, tickets: { projects: ['AU'] } }));
    expect((await loadSyncSettings(path))?.tickets).toEqual({ projects: ['AU'] });

    await writeSyncSettings({ ...settings, at: '04:00' }, path);
    const written = JSON.parse(await readFile(path, 'utf-8'));
    expect(written.at).toBe('04:00');
    expect(written.tickets).toEqual({ projects: ['AU'] });
  });

  it('writes no tickets section when there was none', async () => {
    await writeSyncSettings(settings, path);
    expect(JSON.parse(await readFile(path, 'utf-8'))).not.toHaveProperty('tickets');
  });
});
