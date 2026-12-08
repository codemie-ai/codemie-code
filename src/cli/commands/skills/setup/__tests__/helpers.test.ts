/**
 * Unit tests for skills setup helpers
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SkillDetail } from 'codemie-sdk';
import type { CodemieSkill } from '@/env/types.js';

vi.mock('@/utils/logger.js', () => ({
  logger: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock('@/cli/commands/skills/setup/generators/claude-skill-generator.js', () => ({
  registerClaudeSkill: vi.fn(),
  unregisterClaudeSkill: vi.fn(),
}));

vi.mock('@/cli/commands/skills/setup/generators/codex-skill-generator.js', () => ({
  registerCodexSkill: vi.fn(),
  unregisterCodexSkill: vi.fn(),
}));

vi.mock('@/cli/commands/skills/setup/generators/gemini-skill-generator.js', () => ({
  registerGeminiSkill: vi.fn(),
  unregisterGeminiSkill: vi.fn(),
}));

vi.mock('@/cli/commands/skills/setup/generators/agy-skill-generator.js', () => ({
  registerAgySkill: vi.fn(),
  unregisterAgySkill: vi.fn(),
}));

vi.mock('ora', () => ({
  default: vi.fn(() => ({
    start: vi.fn().mockReturnThis(),
    succeed: vi.fn().mockReturnThis(),
    fail: vi.fn().mockReturnThis(),
    clear: vi.fn().mockReturnThis(),
    stop: vi.fn().mockReturnThis(),
  })),
}));

import { registerSkill, resolveMissingSkills, unregisterSkill } from '../helpers.js';
import { RegistrationItemNotFoundError } from '@/utils/errors.js';
import { StorageScope } from '@/env/types.js';
import { registerClaudeSkill, unregisterClaudeSkill } from '@/cli/commands/skills/setup/generators/claude-skill-generator.js';
import { registerGeminiSkill, unregisterGeminiSkill } from '@/cli/commands/skills/setup/generators/gemini-skill-generator.js';
import { registerAgySkill, unregisterAgySkill } from '@/cli/commands/skills/setup/generators/agy-skill-generator.js';

describe('Antigravity CLI target', () => {
  const skill = {
    id: 'skill-1',
    name: 'Code Review',
    description: 'Reviews code',
    project: 'proj',
  } as SkillDetail;

  const registered: CodemieSkill = {
    id: 'skill-1',
    name: 'Code Review',
    slug: 'code-review',
    description: 'Reviews code',
    registeredAt: '2026-01-01T00:00:00.000Z',
    agentTargets: ['agy'],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(registerGeminiSkill).mockResolvedValue('code-review');
    vi.mocked(registerAgySkill).mockResolvedValue('code-review');
  });

  it('registers only the agy skill and records agy as the target', async () => {
    const result = await registerSkill(skill, StorageScope.LOCAL, '/work/project', ['agy']);

    expect(registerAgySkill).toHaveBeenCalledWith(skill, StorageScope.LOCAL, '/work/project');
    expect(registerClaudeSkill).not.toHaveBeenCalled();
    expect(result).toEqual(expect.objectContaining({ slug: 'code-review', agentTargets: ['agy'] }));
  });

  it('registers for Gemini CLI and Antigravity CLI together', async () => {
    await registerSkill(skill, StorageScope.GLOBAL, undefined, ['gemini', 'agy']);

    expect(registerGeminiSkill).toHaveBeenCalledWith(skill, StorageScope.GLOBAL, undefined);
    expect(registerAgySkill).toHaveBeenCalledWith(skill, StorageScope.GLOBAL, undefined);
  });

  it('unregisters only the agy skill for an agy target', async () => {
    await unregisterSkill(registered, StorageScope.LOCAL, '/work/project', ['agy']);

    expect(unregisterAgySkill).toHaveBeenCalledWith('code-review', StorageScope.LOCAL, '/work/project');
    expect(unregisterClaudeSkill).not.toHaveBeenCalled();
    expect(unregisterGeminiSkill).not.toHaveBeenCalled();
  });
});

describe('a skill registered for Claude Code and another agent', () => {
  const skill = { id: 'skill-1', name: 'Code Review', description: 'Reviews code', project: 'proj' } as SkillDetail;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(registerClaudeSkill).mockResolvedValue('code-review-proj-global');
    vi.mocked(registerAgySkill).mockResolvedValue('code-review');
  });

  it("records the folder name each agent wrote, keeping Claude Code's as the slug", async () => {
    const result = await registerSkill(skill, StorageScope.GLOBAL, undefined, ['claude', 'agy']);

    expect(result).toEqual(expect.objectContaining({
      slug: 'code-review-proj-global',
      targetSlugs: { claude: 'code-review-proj-global', agy: 'code-review' },
    }));
  });

  it("removes each agent's own folder", async () => {
    const registered = await registerSkill(skill, StorageScope.GLOBAL, undefined, ['claude', 'agy']);

    await unregisterSkill(registered, StorageScope.GLOBAL, undefined, ['claude', 'agy']);

    expect(unregisterClaudeSkill).toHaveBeenCalledWith('code-review-proj-global', StorageScope.GLOBAL, undefined);
    expect(unregisterAgySkill).toHaveBeenCalledWith('code-review', StorageScope.GLOBAL, undefined);
  });
});

describe('resolveMissingSkills', () => {
  const registered: CodemieSkill[] = [
    { id: 'stale-1', name: 'Stale One', slug: 'stale-one', description: '', registeredAt: '2026-01-01T00:00:00.000Z' },
    { id: 'stale-2', name: 'Stale Two', slug: 'stale-two', description: '', registeredAt: '2026-01-01T00:00:00.000Z' },
  ];

  it('returns an empty list when nothing is missing', () => {
    // Act
    const result = resolveMissingSkills([], registered);

    // Assert
    expect(result).toEqual([]);
  });

  it('returns the registered entries for missing registered ids, in missing order', () => {
    // Act
    const result = resolveMissingSkills(['stale-2', 'stale-1'], registered);

    // Assert
    expect(result).toEqual([registered[1], registered[0]]);
  });

  it('throws RegistrationItemNotFoundError naming a missing id that is not registered', () => {
    // Act & Assert
    expect(() => resolveMissingSkills(['new-id'], registered)).toThrow(RegistrationItemNotFoundError);
    expect(() => resolveMissingSkills(['new-id'], registered)).toThrow('new-id');
  });

  it('throws for an unregistered missing id even when a stale registered id precedes it', () => {
    // Act & Assert
    expect(() => resolveMissingSkills(['stale-1', 'new-id'], registered)).toThrow(RegistrationItemNotFoundError);
    expect(() => resolveMissingSkills(['stale-1', 'new-id'], registered)).toThrow('new-id');
  });
});
