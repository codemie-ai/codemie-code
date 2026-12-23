/**
 * The daemon's analytics values (its sync URLs): the stored destination's when one is stored, the profile's only when
 * none is, never the profile's when the stored record is unreadable (PR-006). They never carry a project: the daemon's
 * request project stays the profile's, so no model-request header follows the stored destination.
 * @group unit
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigurationError } from '@/utils/errors.js';
import { writeStoredDestination } from '../stored-destination.js';
import { daemonAnalyticsOf } from '../daemon-analytics.js';

let home: string;
let prev: string | undefined;

const stored = {
  project: 'Stored-Proj',
  environmentUrl: 'https://stored.example.com/code-assistant-api',
  owner: 'stored@example.com',
  loginUrl: 'https://stored.example.com',
};
const profile = {
  codeMieProject: 'Profile-Proj',
  ssoConfig: { apiUrl: 'https://profile.example.com/code-assistant-api' },
  codeMieUrl: 'https://profile.example.com',
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'daemon-analytics-'));
  prev = process.env.CODEMIE_HOME;
  process.env.CODEMIE_HOME = home;
  mkdirSync(home, { recursive: true });
});

afterEach(() => {
  if (prev === undefined) delete process.env.CODEMIE_HOME; else process.env.CODEMIE_HOME = prev;
  rmSync(home, { recursive: true, force: true });
});

describe('daemonAnalyticsOf', () => {
  it('uses the stored destination whatever the profile says', async () => {
    await writeStoredDestination(stored);
    expect(await daemonAnalyticsOf(profile)).toEqual({
      syncApiUrl: 'https://stored.example.com/code-assistant-api',
      syncCodeMieUrl: 'https://stored.example.com',
    });
  });

  it('uses the profile values only when none is stored', async () => {
    expect(await daemonAnalyticsOf(profile)).toEqual({
      syncApiUrl: 'https://profile.example.com/code-assistant-api',
      syncCodeMieUrl: 'https://profile.example.com',
    });
  });

  it('throws a ConfigurationError naming the file when the stored record is unreadable, never the profile values', async () => {
    writeFileSync(join(home, 'background-destination.json'), '{not json');
    const attempt = daemonAnalyticsOf(profile);
    await expect(attempt).rejects.toBeInstanceOf(ConfigurationError);
    await expect(daemonAnalyticsOf(profile)).rejects.toThrow(join(home, 'background-destination.json'));
  });

  it('an override wins over the stored destination', async () => {
    await writeStoredDestination(stored);
    const override = { project: 'New', environmentUrl: 'https://new.example.com/api', owner: 'n@example.com', loginUrl: 'https://new.example.com' };
    expect(await daemonAnalyticsOf(profile, override)).toEqual({
      syncApiUrl: 'https://new.example.com/api',
      syncCodeMieUrl: 'https://new.example.com',
    });
  });
});
