/**
 * Unit tests for loadRegisteredAssistants: the project registration of an assistant hides the
 * global one, but only among the registrations of the agents asked for.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { StorageScope, type CodemieAssistant } from '@/env/types.js';
import { ConfigLoader, loadRegisteredAssistants } from '../config.js';

function assistant(agentTargets: CodemieAssistant['agentTargets']): CodemieAssistant {
  return { id: 'a-1', name: 'Release Helper', slug: 'release-helper', registeredAt: '2026-12-01T00:00:00Z', agentTargets };
}

describe('loadRegisteredAssistants', () => {
  const projectAgy = assistant(['agy']);
  const globalClaude = assistant(['claude']);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function givenScopes(): void {
    vi.spyOn(ConfigLoader, 'loadAssistantsByScope').mockImplementation(async (scope) =>
      scope === StorageScope.LOCAL ? [projectAgy] : [globalClaude],
    );
  }

  it('lets the project registration hide the global one of the same assistant', async () => {
    givenScopes();

    await expect(loadRegisteredAssistants()).resolves.toEqual([projectAgy]);
  });

  it("keeps the global registration of an agent when only another agent's project registration has the same id", async () => {
    givenScopes();

    await expect(loadRegisteredAssistants(['claude'])).resolves.toEqual([globalClaude]);
  });
});
