/**
 * The one builder of the names `sync run` delivers: the slug, the hash of the email and the installation id, the date;
 * an id that is empty or cannot be read names the id file.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigurationError } from '@/utils/errors.js';

const NOW = new Date('2026-12-09T23:30:00.000Z');
const ID = '11111111-2222-4333-8444-555555555555';
let home: string;

async function load() {
  vi.resetModules();
  return import('../export-name.js');
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'export-name-'));
  vi.stubEnv('CODEMIE_HOME', home);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await (await import('@/utils/logger.js')).logger.close();
  rmSync(home, { recursive: true, force: true });
});

describe('exportBaseName', () => {
  it('is the slug of the lowercased email, 8 hex of its hash with the id, and the UTC date', async () => {
    const { exportBaseName } = await load();
    expect(exportBaseName('Jane.Doe@Example.com', NOW, ID)).toBe('codemie-analytics-jane-doe-example-com-c0728e0c-2026-12-09');
  });

  it('two homes of one email, and two emails of one slug → different names', async () => {
    const { exportBaseName } = await load();
    expect(exportBaseName('jane.doe@example.com', NOW, '99999999-2222-4333-8444-555555555555')).toBe(
      'codemie-analytics-jane-doe-example-com-8594bb6a-2026-12-09'
    );
    expect(exportBaseName('jane-doe@example.com', NOW, ID)).toBe('codemie-analytics-jane-doe-example-com-f7e5d0a0-2026-12-09');
  });

  it('an id with a space or a newline around it gives the name of the id itself', async () => {
    const { exportBaseName } = await load();
    expect(exportBaseName('Jane.Doe@Example.com', NOW, `${ID}\n`)).toBe('codemie-analytics-jane-doe-example-com-c0728e0c-2026-12-09');
    expect(exportBaseName('Jane.Doe@Example.com', NOW, `  ${ID}`)).toBe('codemie-analytics-jane-doe-example-com-c0728e0c-2026-12-09');
  });

  it.each(['', '  \n'])('an id %j → a ConfigurationError naming the id file and the remedy', async (id) => {
    const { exportBaseName } = await load();
    const error = (() => {
      try {
        exportBaseName('jane.doe@example.com', NOW, id);
        return undefined;
      } catch (err) {
        return err;
      }
    })();
    // A fresh module per case: the class is that module's, so it is told by its name.
    expect((error as Error).name).toBe(ConfigurationError.name);
    expect((error as Error).message).toBe(
      `The installation id in ${join(home, 'installation-id')} is empty. Remove the file and the next run makes a new id.`
    );
  });
});

describe('exportInstallationId', () => {
  it('a read that fails → a ConfigurationError naming the id file, the reason and the remedy', async () => {
    const { exportInstallationId } = await load();
    await expect(exportInstallationId(async () => Promise.reject(new Error('EACCES: permission denied')))).rejects.toThrow(
      `The installation id in ${join(home, 'installation-id')} cannot be read (EACCES: permission denied). ` +
        'Remove the file and the next run makes a new id.'
    );
  });
});
