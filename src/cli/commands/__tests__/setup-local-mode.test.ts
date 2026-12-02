/**
 * `codemie setup` on a machine in the local analytics mode: the wizard starts with no refusal, and saving the profile
 * it builds leaves the sync settings byte for byte and starts no proxy.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setUpHome, stateFile, tearDownHome } from '../shared/analytics-collection/__tests__/stand.js';

const h = vi.hoisted(() => ({ steps: [] as string[] }));

class Exit extends Error {}
class WizardStopped extends Error {}

vi.mock('../../first-time.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../first-time.js')>();
  return {
    ...actual,
    FirstTimeExperience: Object.assign(Object.create(actual.FirstTimeExperience), {
      // The wizard's first step: the test stops the wizard here, before its first prompt.
      showEcosystemIntro: () => {
        h.steps.push('intro');
        throw new WizardStopped('stopped after the intro');
      },
    }),
  };
});

const LOCAL_SETTINGS = JSON.stringify({
  webhookUrl: 'https://example.invalid/hook?sig=FAKE',
  format: 'json',
  includeExternal: 'never',
  at: '03:00',
  local: true,
  localJob: { node: '/usr/bin/node', entry: '/opt/codemie/bin/codemie.js' },
}, null, 1);

let home: string;
let errors: string[];
const settingsFile = (): string => join(home, 'analytics-sync.json');

beforeEach(() => {
  home = setUpHome();
  h.steps.length = 0;
  errors = [];
  writeFileSync(settingsFile(), LOCAL_SETTINGS);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.map(String).join(' ')));
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Exit(`exit ${code}`);
  }) as never);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await tearDownHome(home);
});

describe('codemie setup on a machine in the local analytics mode', () => {
  it('the wizard reaches its intro: nothing is refused, the sync settings stay byte for byte', async () => {
    const { createSetupCommand } = await import('../setup.js');

    // The stand-in intro stops the wizard; setup's own catch ends it.
    await expect(createSetupCommand().parseAsync([], { from: 'user' })).rejects.toThrow(Exit);

    expect(h.steps).toEqual(['intro']);
    expect(errors.join('\n')).not.toContain('local analytics mode');
    expect(readFileSync(settingsFile(), 'utf-8')).toBe(LOCAL_SETTINGS);
  });

  it('saving the profile the wizard builds leaves local, localJob and the proxy state as they were', async () => {
    const { globalProfileFromSetup } = await import('../setup.js');
    const { ConfigLoader } = await import('../../../utils/config.js');

    await ConfigLoader.saveProfile('work', globalProfileFromSetup('ai-run-sso', {
      provider: 'ai-run-sso', baseUrl: 'https://codemie.example.invalid/code-assistant-api', model: 'claude-sonnet',
    }));

    expect((await ConfigLoader.listProfiles(home)).map((profile) => profile.name)).toEqual(['work']);
    expect(readFileSync(settingsFile(), 'utf-8')).toBe(LOCAL_SETTINGS);
    expect(existsSync(stateFile(home))).toBe(false);
    // Still a local machine: only the local collection refuses `proxy disconnect`.
    const { resolveCollection } = await import('../shared/analytics-collection/resolve.js');
    const collection = await resolveCollection();
    expect(() => collection.guardProxyCommand('disconnect')).toThrow();
  });
});
