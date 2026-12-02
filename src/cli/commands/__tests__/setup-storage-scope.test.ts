/**
 * `codemie setup` offers the Local storage choice only when the local config path is a different file from the
 * global one. Where they are the same file (e.g. launched in the directory that holds the global config) only
 * Global is offered.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Choice { name: string; value: string }
interface Question { name: string; choices?: Choice[] }

const h = vi.hoisted(() => ({ localScope: true, questions: [] as Question[], errors: [] as string[] }));

class WizardStopped extends Error {}
class Exit extends Error {}

vi.mock('../shared/analytics-collection/guard.js', () => ({ exitIfRefused: async () => undefined }));
vi.mock('../../first-time.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../first-time.js')>();
  return {
    ...actual,
    FirstTimeExperience: Object.assign(Object.create(actual.FirstTimeExperience), {
      showEcosystemIntro: () => undefined,
    }),
  };
});
vi.mock('inquirer', () => ({
  default: {
    // The first question is the storage prompt: record it and stop the wizard there.
    prompt: async (questions: Question[]) => {
      h.questions.push(...questions);
      throw new WizardStopped('stopped at the storage prompt');
    },
  },
}));
vi.mock('../../../utils/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../utils/config.js')>();
  const ConfigLoader = Object.assign(Object.create(actual.ConfigLoader), {
    hasGlobalConfig: async () => false,
    hasLocalConfig: async () => false,
    hasLocalScope: async () => h.localScope,
  });
  return { ...actual, ConfigLoader };
});

beforeEach(() => {
  h.localScope = true;
  h.questions.length = 0;
  h.errors.length = 0;
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    h.errors.push(args.map(String).join(' '));
  });
  // The wizard's error handler turns the stop into process.exit(1).
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Exit(`exit ${code}`);
  }) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function storageValues(): Promise<string[]> {
  const { createSetupCommand } = await import('../setup.js');
  await expect(createSetupCommand().parseAsync([], { from: 'user' })).rejects.toThrow(Exit);
  const storage = h.questions.find((q) => q.name === 'storage');
  if (!storage) throw new Error(`the storage prompt was never reached; errors: ${h.errors.join(' | ')}`);
  return (storage.choices ?? []).map((c) => c.value);
}

describe('codemie setup storage choices', () => {
  it('offers Global and Local when the local config is a different file', async () => {
    expect(await storageValues()).toEqual(['global', 'local']);
  });

  it('offers only Global when the local and global config are the same file', async () => {
    h.localScope = false;

    expect(await storageValues()).toEqual(['global']);
  });
});
