/**
 * Unit tests for syncRegisteredSkills: each registered skill is rewritten for
 * every agent it was registered for, in its own scope.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SkillDetail } from 'codemie-sdk';
import type { CodemieSkill } from '@/env/types.js';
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

vi.mock('@/utils/sdk-client.js', () => ({
  getCodemieClient: vi.fn(),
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
import { getCodemieClient } from '@/utils/sdk-client.js';
import { registerClaudeSkill } from '@/cli/commands/skills/setup/generators/claude-skill-generator.js';
import { registerCodexSkill } from '@/cli/commands/skills/setup/generators/codex-skill-generator.js';
import { registerGeminiSkill } from '@/cli/commands/skills/setup/generators/gemini-skill-generator.js';
import { registerAgySkill } from '@/cli/commands/skills/setup/generators/agy-skill-generator.js';
import { syncRegisteredSkills } from '../sync.js';

const WORKING_DIR = '/work/project';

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
    vi.mocked(getCodemieClient).mockResolvedValue({ skills: { get: getSkill } } as unknown as Awaited<ReturnType<typeof getCodemieClient>>);
  });

  it('rewrites a local agy skill under the working directory', async () => {
    givenRegistered(StorageScope.LOCAL, [registeredSkill(['agy'])]);

    await syncRegisteredSkills('default', WORKING_DIR);

    expect(getSkill).toHaveBeenCalledWith('skill-1');
    expect(registerAgySkill).toHaveBeenCalledWith(detail, StorageScope.LOCAL, WORKING_DIR);
    expect(registerClaudeSkill).not.toHaveBeenCalled();
  });

  it('rewrites a global skill for every registered agent without a working directory', async () => {
    givenRegistered(StorageScope.GLOBAL, [registeredSkill(['codex', 'gemini', 'agy'])]);

    await syncRegisteredSkills('default', WORKING_DIR);

    expect(registerCodexSkill).toHaveBeenCalledWith(detail, StorageScope.GLOBAL, undefined);
    expect(registerGeminiSkill).toHaveBeenCalledWith(detail, StorageScope.GLOBAL, undefined);
    expect(registerAgySkill).toHaveBeenCalledWith(detail, StorageScope.GLOBAL, undefined);
    expect(registerClaudeSkill).not.toHaveBeenCalled();
  });

  it('rewrites a skill without recorded targets for Claude Code only', async () => {
    givenRegistered(StorageScope.GLOBAL, [registeredSkill()]);

    await syncRegisteredSkills('default', WORKING_DIR);

    expect(registerClaudeSkill).toHaveBeenCalledWith(detail, StorageScope.GLOBAL, undefined);
    expect(registerAgySkill).not.toHaveBeenCalled();
  });

  it('skips the platform when no skill is registered', async () => {
    givenRegistered(StorageScope.GLOBAL, []);

    await syncRegisteredSkills('default', WORKING_DIR);

    expect(getCodemieClient).not.toHaveBeenCalled();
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

    await expect(syncRegisteredSkills('default', WORKING_DIR)).resolves.toBeUndefined();

    expect(registerAgySkill).toHaveBeenCalledOnce();
    expect(registerAgySkill).toHaveBeenCalledWith(detail, StorageScope.GLOBAL, undefined);
  });
});
