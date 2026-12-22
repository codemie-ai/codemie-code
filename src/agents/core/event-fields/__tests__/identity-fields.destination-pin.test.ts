/**
 * An open session keeps its pinned project only across a project change on the same environment and login: once the
 * stored destination moves to another environment or another login, the rest of the session takes the new project.
 * Real: the session pin over a temp home. Mocked: the stored destination, config, cold-start target.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const m = vi.hoisted(() => ({ stored: { kind: 'none' } as unknown }));

vi.mock('@/cli/commands/shared/analytics-collection/stored-destination.js', () => ({
  readStoredDestination: vi.fn(async () => m.stored),
  readBackgroundChoice: vi.fn(async () => ({ kind: 'none' })),
}));
vi.mock('@/cli/commands/proxy/cold-start-target.js', () => ({ coldStartTarget: vi.fn(async () => undefined) }));
vi.mock('@/agents/core/hook-credentials.js', () => ({ resolveHookCredentials: vi.fn(async () => null) }));
vi.mock('@/utils/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const ENV_1 = 'https://one.example.com/code-assistant-api';
const ENV_2 = 'https://two.example.com/code-assistant-api';
const store = (project: string, environmentUrl: string, owner: string): void => {
  m.stored = { kind: 'stored', value: { project, environmentUrl, owner, loginUrl: environmentUrl, savedAt: 1 } };
};

describe('the session project pin and the stored destination', () => {
  let home = '';
  const priorHome = process.env.CODEMIE_HOME;
  const priorProject = process.env.CODEMIE_PROJECT;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'pin-destination-'));
    process.env.CODEMIE_HOME = home;
    delete process.env.CODEMIE_PROJECT;
    vi.resetModules();
  });
  afterEach(() => {
    if (priorHome === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = priorHome;
    if (priorProject !== undefined) process.env.CODEMIE_PROJECT = priorProject;
    rmSync(home, { recursive: true, force: true });
  });

  const projectOf = async (sessionId: string): Promise<string> => {
    const { resolveAnalyticsProject } = await import('../identity-fields.js');
    return (await resolveAnalyticsProject('/repo', sessionId)).project;
  };

  it('keeps its project across a project change on the same environment and login', async () => {
    store('Proj-A', ENV_1, 'a@example.com');
    expect(await projectOf('s1')).toBe('Proj-A');
    store('Proj-B', `${ENV_1}/`, 'A@example.com');
    expect(await projectOf('s1')).toBe('Proj-A');
  });

  it('takes the new destination\'s project once the environment changes, and keeps that one', async () => {
    store('Proj-A', ENV_1, 'a@example.com');
    expect(await projectOf('s1')).toBe('Proj-A');
    store('Proj-B', ENV_2, 'a@example.com');
    expect(await projectOf('s1')).toBe('Proj-B');
    expect(await projectOf('s1')).toBe('Proj-B');
  });

  it('takes the new destination\'s project once the login changes', async () => {
    store('Proj-A', ENV_1, 'a@example.com');
    expect(await projectOf('s1')).toBe('Proj-A');
    store('Proj-B', ENV_1, 'b@example.com');
    expect(await projectOf('s1')).toBe('Proj-B');
  });
});
