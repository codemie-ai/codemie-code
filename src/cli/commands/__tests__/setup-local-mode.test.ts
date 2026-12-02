/**
 * `codemie setup` asks the collection mode's check before the wizard, after `--verbose` turned the debug log on: a
 * refusal ends it before the wizard's intro; a check that returns lets the wizard start as before.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ refuse: false, steps: [] as string[], debug: [] as (string | undefined)[] }));

class Exit extends Error {}
class WizardStopped extends Error {}

const GUARD_MODULE = '../shared/analytics-collection/guard.js';
const guardModuleMock = () => ({
  exitIfRefused: async (name: string) => {
    h.steps.push(`check ${name}`);
    h.debug.push(process.env.CODEMIE_DEBUG);
    if (h.refuse) process.exit(1);
  },
});

vi.mock('../shared/analytics-collection/guard.js', () => guardModuleMock());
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

let debugBefore: string | undefined;
beforeEach(() => {
  h.refuse = false;
  h.steps.length = 0;
  h.debug.length = 0;
  debugBefore = process.env.CODEMIE_DEBUG;
  delete process.env.CODEMIE_DEBUG;
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Exit(`exit ${code}`);
  }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
  if (debugBefore === undefined) delete process.env.CODEMIE_DEBUG;
  else process.env.CODEMIE_DEBUG = debugBefore;
});

async function setup(args: string[] = []): Promise<void> {
  const { createSetupCommand } = await import('../setup.js');
  await createSetupCommand().parseAsync(args, { from: 'user' });
}

/** `setup --verbose` with no log file opened: the logger answers no path. */
async function setupVerbose(): Promise<void> {
  const { logger } = await import('../../../utils/logger.js');
  vi.spyOn(logger, 'getLogFilePath').mockReturnValue(null);
  await setup(['--verbose']);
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
    expect(h.debug).toEqual([undefined]);
  });

  it('setup --verbose: the check runs with the debug log on, then the wizard shows its intro', async () => {
    await expect(setupVerbose()).rejects.toThrow(Exit);

    expect(h.debug).toEqual(['true']);
    expect(h.steps).toEqual(['check setup', 'intro']);
  });

  it('setup --verbose with a refusing check ends setup before the intro', async () => {
    h.refuse = true;

    await expect(setupVerbose()).rejects.toThrow(Exit);

    expect(h.steps).toEqual(['check setup']);
    expect(h.debug).toEqual(['true']);
  });

  it('a check module that cannot be loaded → the wizard shows its intro', async () => {
    // A mock registered anew is the one way to make the module's next load throw: a factory's answer is kept.
    vi.doMock(GUARD_MODULE, () => {
      throw new Error('guard module broken');
    });
    try {
      await expect(setup()).rejects.toThrow(Exit);
    } finally {
      vi.doMock(GUARD_MODULE, guardModuleMock);
    }

    expect(h.steps).toEqual(['intro']);
  });
});
