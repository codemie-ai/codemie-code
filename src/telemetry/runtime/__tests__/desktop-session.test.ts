/**
 * desktop-session unit tests: hasActivityAfter boundaries and the project a Desktop session is attributed to
 * @group unit
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Session } from '@/agents/core/session/types.js';
import type { DesktopTelemetryRuntimeConfig } from '@/telemetry/runtime/types.js';
import type { StoredDestinationRead } from '@/cli/commands/shared/analytics-collection/stored-destination.js';

vi.mock('@/cli/commands/shared/analytics-collection/stored-destination.js', () => ({
  readStoredDestination: vi.fn(async (): Promise<StoredDestinationRead> => ({ kind: 'none' }))
}));

vi.mock('@/utils/processes.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/processes.js')>()),
  detectGitRemoteRepo: vi.fn(async (cwd: string) => `codemie-ai/${cwd.split('/').pop()}`),
  detectGitBranch: vi.fn(async (cwd: string) => `branch-${cwd.split('/').pop()}`)
}));

vi.mock('@/utils/config.js', () => ({
  ConfigLoader: { load: vi.fn(async (cwd: string) => ({ codeMieProject: `project-${cwd.split('/').pop()}` })) }
}));

vi.mock('@/utils/logger.js', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

import { readStoredDestination } from '@/cli/commands/shared/analytics-collection/stored-destination.js';
import { ConfigLoader } from '@/utils/config.js';
import { AnalyticsSourceError } from '@/utils/errors.js';
import { detectAttribution, followFolder, hasActivityAfter } from '../desktop-session.js';

function record(lastSeenActivityAt?: number, endTime?: number): Session {
  return {
    sessionId: 's-1',
    ...(lastSeenActivityAt === undefined ? {} : { runtimeCheckpoint: { lastSeenActivityAt } }),
    ...(endTime === undefined ? {} : { endTime })
  } as Session;
}

function stored(project: string): StoredDestinationRead {
  return {
    kind: 'stored',
    value: { project, environmentUrl: 'https://codemie.example', owner: 'owner-hash', loginUrl: 'https://codemie.example', savedAt: 1 }
  };
}

describe('hasActivityAfter', () => {
  it.each([
    { name: 'equal to the end, later than the activity', activity: 100, end: 200, updatedAt: 200, expected: false },
    { name: 'above the activity, below a later end', activity: 100, end: 200, updatedAt: 150, expected: false },
    { name: 'above both, the end later', activity: 100, end: 200, updatedAt: 201, expected: true },
    { name: 'equal to the activity, later than the end', activity: 300, end: 200, updatedAt: 300, expected: false },
    { name: 'above the end, below a later activity', activity: 300, end: 200, updatedAt: 250, expected: false },
    { name: 'above both, the activity later', activity: 300, end: 200, updatedAt: 301, expected: true },
    { name: 'a record with neither', activity: undefined, end: undefined, updatedAt: 1, expected: true }
  ])('$name: $expected', ({ activity, end, updatedAt, expected }) => {
    expect(hasActivityAfter(record(activity, end), updatedAt)).toBe(expected);
  });
});

describe('Desktop session project', () => {
  beforeEach(() => {
    vi.mocked(readStoredDestination).mockReset().mockResolvedValue({ kind: 'none' });
    vi.mocked(ConfigLoader.load).mockClear();
  });

  describe('detectAttribution', () => {
    it('should take the stored destination project over the folder project', async () => {
      vi.mocked(readStoredDestination).mockResolvedValue(stored('connected-project'));

      const attribution = await detectAttribution('/work/repo-a', 'daemon-profile');

      expect(attribution).toEqual(['branch-repo-a', 'codemie-ai/repo-a', 'connected-project']);
    });

    it('should not consult the profile when a destination is stored', async () => {
      vi.mocked(readStoredDestination).mockResolvedValue(stored('connected-project'));

      await detectAttribution('/work/repo-a', 'daemon-profile');

      expect(vi.mocked(ConfigLoader.load)).not.toHaveBeenCalled();
    });

    it('should take the folder project under the daemon profile when none is stored', async () => {
      const attribution = await detectAttribution('/work/repo-a', 'daemon-profile');

      expect(attribution).toEqual(['branch-repo-a', 'codemie-ai/repo-a', 'project-repo-a']);
      expect(vi.mocked(ConfigLoader.load)).toHaveBeenCalledWith('/work/repo-a', { name: 'daemon-profile' });
    });

    it('should reject when the stored destination record is unreadable', async () => {
      vi.mocked(readStoredDestination).mockResolvedValue({ kind: 'unreadable' });

      await expect(detectAttribution('/work/repo-a', 'daemon-profile')).rejects.toBeInstanceOf(AnalyticsSourceError);
      expect(vi.mocked(ConfigLoader.load)).not.toHaveBeenCalled();
    });

    it('should reject when the stored destination names no project', async () => {
      vi.mocked(readStoredDestination).mockResolvedValue(stored(''));

      await expect(detectAttribution('/work/repo-a', 'daemon-profile')).rejects.toBeInstanceOf(AnalyticsSourceError);
      expect(vi.mocked(ConfigLoader.load)).not.toHaveBeenCalled();
    });
  });

  describe('followFolder', () => {
    const config = { profile: 'daemon-profile' } as DesktopTelemetryRuntimeConfig;

    function session(): Session {
      return {
        sessionId: 's-1',
        workingDirectory: '/work/repo-a',
        gitBranch: 'branch-repo-a',
        repository: 'codemie-ai/repo-a',
        project: 'connected-project'
      } as Session;
    }

    it('should keep the project and follow repository and branch when a destination is stored', async () => {
      vi.mocked(readStoredDestination).mockResolvedValue(stored('connected-project'));
      const existing = session();

      await followFolder(config, existing, '/work/repo-b');

      expect(existing).toMatchObject({
        workingDirectory: '/work/repo-b',
        gitBranch: 'branch-repo-b',
        repository: 'codemie-ai/repo-b',
        project: 'connected-project'
      });
    });

    it('should take the new folder project when none is stored', async () => {
      const existing = { ...session(), project: 'project-repo-a' } as Session;

      await followFolder(config, existing, '/work/repo-b');

      expect(existing).toMatchObject({
        workingDirectory: '/work/repo-b',
        gitBranch: 'branch-repo-b',
        repository: 'codemie-ai/repo-b',
        project: 'project-repo-b'
      });
    });

    it('should leave the record unchanged when the stored destination is unreadable', async () => {
      vi.mocked(readStoredDestination).mockResolvedValue({ kind: 'unreadable' });
      const existing = session();

      await expect(followFolder(config, existing, '/work/repo-b')).rejects.toBeInstanceOf(AnalyticsSourceError);
      expect(existing).toEqual(session());
    });
  });
});
