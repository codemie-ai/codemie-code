/**
 * `codemie setup` asks the collection mode's check first: a refusal ends it before the wizard's intro; a check that
 * returns lets the wizard start as before.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ refuse: false, steps: [] as string[] }));

class Exit extends Error {}
class WizardStopped extends Error {}

vi.mock('../shared/analytics-collection/guard.js', () => ({
  exitIfRefused: async (name: string) => {
    h.steps.push(`check ${name}`);
    if (h.refuse) process.exit(1);
  },
}));
vi.mock('../../first-time.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../first-time.js')>();
  return {
    ...actual,
    FirstTimeExperience: Object.assign(Object.create(actual.FirstTimeExperience), {
      // The wizard's first step: the test stops the wizard here.
      showEcosystemIntro: () => {
        h.steps.push('intro');
        throw new WizardStopped('stopped after the intro');
      },
    }),
  };
});

beforeEach(() => {
  h.refuse = false;
  h.steps.length = 0;
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Exit(`exit ${code}`);
  }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function setup(): Promise<void> {
  const { createSetupCommand } = await import('../setup.js');
  await createSetupCommand().parseAsync([], { from: 'user' });
}

describe('codemie setup', () => {
  it('a refusing check ends setup before the intro', async () => {
    h.refuse = true;

    await expect(setup()).rejects.toThrow(Exit);

    expect(h.steps).toEqual(['check setup']);
  });

  it('a check that returns → the wizard shows its intro', async () => {
    await expect(setup()).rejects.toThrow(Exit);

    expect(h.steps).toEqual(['check setup', 'intro']);
  });
});
