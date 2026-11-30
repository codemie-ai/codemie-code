import { describe, it, expect, vi, beforeEach } from 'vitest';
import { homedir, tmpdir } from 'node:os';
import { parse } from 'node:path';
import { mkdtempSync } from 'node:fs';

const mocks = vi.hoisted(() => ({
  resolveAnalyticsProject: vi.fn(async (_cwd: string, _sid: string | undefined) => ({ project: 'P', origin: 'proxy' as const })),
}));
vi.mock('@/agents/core/event-fields/identity-fields.js', () => ({ resolveAnalyticsProject: mocks.resolveAnalyticsProject }));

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
    });

    it('defaults to the analytics project, resolved without a session id', async () => {
      expect(await resolveConsentProject(folder)).toBe('P');
      expect(mocks.resolveAnalyticsProject).toHaveBeenCalledWith(expect.any(String), undefined);
    });

    it('--project overrides the analytics project', async () => {
      expect(await resolveConsentProject(folder, 'Explicit')).toBe('Explicit');
      expect(mocks.resolveAnalyticsProject).not.toHaveBeenCalled();
    });
  });
});
