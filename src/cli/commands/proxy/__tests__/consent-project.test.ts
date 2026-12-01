import { describe, it, expect, vi, beforeEach } from 'vitest';
import { homedir, tmpdir } from 'node:os';
import { parse } from 'node:path';
import { mkdtempSync } from 'node:fs';

const mocks = vi.hoisted(() => ({
  resolveAnalyticsProject: vi.fn(async (_cwd: string, _sid: string | undefined) => ({ project: 'P', origin: 'proxy' as const })),
  resolveProfileAnalyticsProject: vi.fn(async (_cwd: string, _profile: string) => ({ project: 'B', origin: 'proxy' as const })),
}));
vi.mock('@/agents/core/event-fields/identity-fields.js', () => ({
  resolveAnalyticsProject: mocks.resolveAnalyticsProject,
  resolveProfileAnalyticsProject: mocks.resolveProfileAnalyticsProject,
}));

const { resolveConsentProject } = await import('../consent-project.js');

describe('resolveConsentProject', () => {
  it('refuses the home directory before resolving a project', async () => {
    await expect(resolveConsentProject(homedir(), 'Proj-A')).rejects.toThrow(/home directory/);
  });

  it('refuses a filesystem root', async () => {
    await expect(resolveConsentProject(parse(homedir()).root, 'Proj-A')).rejects.toThrow(/filesystem root/);
  });

  describe('default project', () => {
    let folder: string;
    beforeEach(() => {
      folder = mkdtempSync(`${tmpdir()}/consent-project-`);
      mocks.resolveAnalyticsProject.mockClear();
      mocks.resolveProfileAnalyticsProject.mockClear();
    });

    it('defaults to the analytics project, resolved without a session id', async () => {
      expect(await resolveConsentProject(folder)).toBe('P');
      expect(mocks.resolveAnalyticsProject).toHaveBeenCalledWith(expect.any(String), undefined);
    });

    it('--project overrides the analytics project', async () => {
      expect(await resolveConsentProject(folder, 'Explicit')).toBe('Explicit');
      expect(mocks.resolveAnalyticsProject).not.toHaveBeenCalled();
    });

    it('with a profile, resolves for that profile (proxy connect --profile) and not the running proxy', async () => {
      expect(await resolveConsentProject(folder, undefined, 'profile-b')).toBe('B');
      expect(mocks.resolveProfileAnalyticsProject).toHaveBeenCalledWith(expect.any(String), 'profile-b');
      expect(mocks.resolveAnalyticsProject).not.toHaveBeenCalled();
    });

    it('--project still overrides with a profile, and nothing is looked up', async () => {
      expect(await resolveConsentProject(folder, 'Explicit', 'profile-b')).toBe('Explicit');
      expect(mocks.resolveProfileAnalyticsProject).not.toHaveBeenCalled();
    });
  });
});
