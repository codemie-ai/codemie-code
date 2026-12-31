/**
 * Unit tests for syncRegisteredSkills: each registered skill is rewritten for
 * every agent it was registered for, in its own scope.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SkillDetail } from 'codemie-sdk';
import type { CodeMieConfigOptions, CodemieSkill } from '@/env/types.js';
import { StorageScope } from '@/env/types.js';

vi.mock('@/utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
  },
}));

vi.mock('@/utils/config.js', () => ({
  ConfigLoader: {
    loadSkillsByScope: vi.fn(),
  },
}));

vi.mock('@/utils/auth.js', () => ({
  getAuthenticatedClient: vi.fn(),
}));

vi.mock('@/cli/commands/skills/setup/generators/claude-skill-generator.js', () => ({
  registerClaudeSkill: vi.fn(),
}));

vi.mock('@/cli/commands/skills/setup/generators/codex-skill-generator.js', () => ({
  registerCodexSkill: vi.fn(),
}));

vi.mock('@/cli/commands/skills/setup/generators/gemini-skill-generator.js', () => ({
  registerGeminiSkill: vi.fn(),
}));

vi.mock('@/cli/commands/skills/setup/generators/agy-skill-generator.js', () => ({
  registerAgySkill: vi.fn(),
}));

import { ConfigLoader } from '@/utils/config.js';
import { getAuthenticatedClient } from '@/utils/auth.js';
import { logger } from '@/utils/logger.js';
import { registerClaudeSkill } from '@/cli/commands/skills/setup/generators/claude-skill-generator.js';
import { registerCodexSkill } from '@/cli/commands/skills/setup/generators/codex-skill-generator.js';
import { registerGeminiSkill } from '@/cli/commands/skills/setup/generators/gemini-skill-generator.js';
import { registerAgySkill } from '@/cli/commands/skills/setup/generators/agy-skill-generator.js';
import { syncRegisteredSkills } from '../sync.js';

const WORKING_DIR = '/work/project';
const CONFIG: CodeMieConfigOptions = { name: 'work', provider: 'ai-run-sso', baseUrl: 'https://work.example.com' };

const detail = { id: 'skill-1', name: 'Code Review', content: 'latest body' } as SkillDetail;

function registeredSkill(agentTargets?: CodemieSkill['agentTargets']): CodemieSkill {
  return {
    id: 'skill-1',
    name: 'Code Review',
    slug: 'code-review',
    description: 'Reviews code',
    registeredAt: '2026-01-01T00:00:00.000Z',
    agentTargets,
  };
}

function givenRegistered(scope: StorageScope, skills: CodemieSkill[]): void {
  vi.mocked(ConfigLoader.loadSkillsByScope).mockImplementation(async (requestedScope) =>
    requestedScope === scope ? skills : []
  );
}

describe('syncRegisteredSkills', () => {
  const getSkill = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    getSkill.mockResolvedValue(detail);
    vi.mocked(getAuthenticatedClient).mockResolvedValue({ skills: { get: getSkill } } as unknown as Awaited<ReturnType<typeof getAuthenticatedClient>>);
  });

  it('rewrites a local agy skill under the working directory', async () => {
    givenRegistered(StorageScope.LOCAL, [registeredSkill(['agy'])]);

    await syncRegisteredSkills(CONFIG, WORKING_DIR);

    expect(getSkill).toHaveBeenCalledWith('skill-1');
    expect(registerAgySkill).toHaveBeenCalledWith(detail, StorageScope.LOCAL, WORKING_DIR);
    expect(registerClaudeSkill).not.toHaveBeenCalled();
  });

  it('rewrites a global skill for every registered agent without a working directory', async () => {
    givenRegistered(StorageScope.GLOBAL, [registeredSkill(['codex', 'gemini', 'agy'])]);

    await syncRegisteredSkills(CONFIG, WORKING_DIR);

    expect(registerCodexSkill).toHaveBeenCalledWith(detail, StorageScope.GLOBAL, undefined);
    expect(registerGeminiSkill).toHaveBeenCalledWith(detail, StorageScope.GLOBAL, undefined);
    expect(registerAgySkill).toHaveBeenCalledWith(detail, StorageScope.GLOBAL, undefined);
    expect(registerClaudeSkill).not.toHaveBeenCalled();
  });

  it('rewrites a skill without recorded targets for Claude Code only', async () => {
    givenRegistered(StorageScope.GLOBAL, [registeredSkill()]);

    await syncRegisteredSkills(CONFIG, WORKING_DIR);

    expect(registerClaudeSkill).toHaveBeenCalledWith(detail, StorageScope.GLOBAL, undefined);
    expect(registerAgySkill).not.toHaveBeenCalled();
  });

  it('skips the platform when no skill is registered', async () => {
    givenRegistered(StorageScope.GLOBAL, []);

    await syncRegisteredSkills(CONFIG, WORKING_DIR);

    expect(getAuthenticatedClient).not.toHaveBeenCalled();
  });

  it('reads the registrations and builds the client from the launch configuration without prompting', async () => {
    givenRegistered(StorageScope.GLOBAL, [registeredSkill()]);

    await syncRegisteredSkills(CONFIG, WORKING_DIR);

    expect(ConfigLoader.loadSkillsByScope).toHaveBeenCalledWith(StorageScope.GLOBAL, WORKING_DIR, 'work');
    expect(getAuthenticatedClient).toHaveBeenCalledWith(CONFIG, { nonInteractive: true, quiet: true });
  });

  it.each(['ai-run-sso', 'bearer-auth'])('syncs a JWT launch on %s', async (provider) => {
    givenRegistered(StorageScope.GLOBAL, [registeredSkill()]);

    await syncRegisteredSkills({ ...CONFIG, provider, authMethod: 'jwt' }, WORKING_DIR);

    expect(registerClaudeSkill).toHaveBeenCalledOnce();
  });

  it.each(['litellm', 'anthropic-subscription'])('sends no JWT to the %s provider', async (provider) => {
    givenRegistered(StorageScope.GLOBAL, [registeredSkill()]);

    await syncRegisteredSkills({ ...CONFIG, provider, authMethod: 'jwt' }, WORKING_DIR);

    expect(getAuthenticatedClient).not.toHaveBeenCalled();
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('[skills-sync]'));
  });

  it('syncs a non-platform provider that does not authenticate with a JWT', async () => {
    givenRegistered(StorageScope.GLOBAL, [registeredSkill()]);

    await syncRegisteredSkills({ ...CONFIG, provider: 'anthropic-subscription' }, WORKING_DIR);

    expect(registerClaudeSkill).toHaveBeenCalledOnce();
  });

  it('writes nothing and does not reject when the client cannot be built', async () => {
    givenRegistered(StorageScope.GLOBAL, [registeredSkill()]);
    vi.mocked(getAuthenticatedClient).mockRejectedValue(new Error('no login'));

    await expect(syncRegisteredSkills(CONFIG, WORKING_DIR)).resolves.toBeUndefined();

    expect(registerClaudeSkill).not.toHaveBeenCalled();
  });

  it('keeps syncing the other skills when one fails to fetch', async () => {
    givenRegistered(StorageScope.GLOBAL, [
      { ...registeredSkill(['agy']), id: 'broken', name: 'Broken' },
      registeredSkill(['agy']),
    ]);
    getSkill.mockImplementation(async (id: string) => {
      if (id === 'broken') {
        throw new Error('403 forbidden');
      }
      return detail;
    });

    await expect(syncRegisteredSkills(CONFIG, WORKING_DIR)).resolves.toBeUndefined();

    expect(registerAgySkill).toHaveBeenCalledOnce();
    expect(registerAgySkill).toHaveBeenCalledWith(detail, StorageScope.GLOBAL, undefined);
  });
});
