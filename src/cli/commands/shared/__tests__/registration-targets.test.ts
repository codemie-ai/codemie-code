/**
 * Unit tests for the agent-aware change of saved registrations: which registrations an agent has,
 * and how a run that sets up some agents adds and removes registrations for those agents only.
 */

import { describe, expect, it } from 'vitest';
import type { CodemieAssistant, CodemieSkill } from '@/env/types.js';
import { missingTargets, RegistrationList } from '../registration-targets.js';
import { registeredFor, sharedTargets } from '@/utils/skill-registrations.js';
import { SKILL_REGISTRATION_MERGE } from '../../skills/setup/helpers.js';
import { ASSISTANT_REGISTRATION_MERGE } from '../../assistants/setup/helpers.js';

function skill(overrides: Partial<CodemieSkill>): CodemieSkill {
  return { id: 's-1', name: 'Code Review', slug: 'code-review', description: '', registeredAt: '2026-12-01T00:00:00Z', ...overrides };
}

function assistant(overrides: Partial<CodemieAssistant>): CodemieAssistant {
  return { id: 'a-1', name: 'Release Helper', slug: 'release-helper', registeredAt: '2026-12-01T00:00:00Z', ...overrides };
}

describe('registration targets', () => {
  it('counts a registration saved without targets as Claude Code only', () => {
    const legacy = skill({});

    expect(sharedTargets(legacy, ['claude', 'agy'])).toEqual(['claude']);
    expect(missingTargets(legacy, ['claude', 'agy'])).toEqual(['agy']);
  });

  it('keeps only the registrations that one of the agents being set up has', () => {
    const codexOnly = skill({ id: 'codex-only', agentTargets: ['codex'] });
    const mixed = skill({ id: 'mixed', agentTargets: ['codex', 'claude'] });

    expect(registeredFor([codexOnly, mixed], ['claude'])).toEqual([mixed]);
  });
});

describe('RegistrationList', () => {
  it('adds the agents of a write to the saved registration, keeping the others and their folder names', () => {
    const previous = skill({ slug: 'code-review-proj-global', agentTargets: ['claude'] });
    const list = new RegistrationList([previous], SKILL_REGISTRATION_MERGE);

    list.added(skill({ slug: 'code-review', agentTargets: ['agy'], targetSlugs: { agy: 'code-review' } }));

    expect(list.items).toEqual([expect.objectContaining({
      slug: 'code-review-proj-global',
      agentTargets: ['claude', 'agy'],
      targetSlugs: { claude: 'code-review-proj-global', agy: 'code-review' },
    })]);
    expect(list.hasChanges).toBe(true);
  });

  it('removes only the given agents, and the registration with its last agent', () => {
    const mixed = skill({ agentTargets: ['claude', 'codex'], targetSlugs: { claude: 'code-review-global', codex: 'code-review' } });
    const list = new RegistrationList([mixed], SKILL_REGISTRATION_MERGE);

    list.removed(mixed, ['claude']);
    expect(list.items).toEqual([expect.objectContaining({ agentTargets: ['codex'], targetSlugs: { codex: 'code-review' } })]);

    list.removed(mixed, ['codex']);
    expect(list.items).toEqual([]);
  });

  it('ignores a removal of a registration it does not hold, which belongs to another scope', () => {
    const list = new RegistrationList<CodemieSkill>([], SKILL_REGISTRATION_MERGE);

    list.removed(skill({}), ['claude']);

    expect(list.items).toEqual([]);
    expect(list.hasChanges).toBe(false);
  });
});

describe('ASSISTANT_REGISTRATION_MERGE', () => {
  it("keeps Claude Code's mode when a write for another agent comes in another mode", () => {
    const claudeSubagent = assistant({ agentTargets: ['claude'], registrationMode: 'agent' });

    const merged = ASSISTANT_REGISTRATION_MERGE.add(claudeSubagent, assistant({ agentTargets: ['agy'], registrationMode: 'skill' }));

    expect(merged).toEqual(expect.objectContaining({ agentTargets: ['claude', 'agy'], registrationMode: 'agent' }));
  });

  it("takes the new mode when the write is Claude Code's", () => {
    const merged = ASSISTANT_REGISTRATION_MERGE.add(
      assistant({ agentTargets: ['codex'] }),
      assistant({ agentTargets: ['claude'], registrationMode: 'skill' }),
    );

    expect(merged).toEqual(expect.objectContaining({ agentTargets: ['codex', 'claude'], registrationMode: 'skill' }));
  });
});
