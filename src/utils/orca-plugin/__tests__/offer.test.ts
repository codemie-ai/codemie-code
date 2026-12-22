/**
 * Start-up offer: gate cases, permanent refusal, hanging runner dropped within budget.
 * @group unit
 */
import { describe, expect, it, vi } from 'vitest';
import { runOffer, shouldOfferOrcaPlugin, type OfferDeps } from '../offer.js';
import { BUNDLED_PLUGIN_DIR } from '../bundled.js';
import * as state from '../state.js';
import { runInstaller } from '../installer.js';
import { assess, type Assessment } from '../decision.js';
import type { OrcaRunner } from '../runner.js';

const tty = { stdin: { isTTY: true }, stdout: { isTTY: true } };
const yes = () => true;
const gate = (
  argv: string[] = [],
  env: NodeJS.ProcessEnv = {},
  stdio: { stdin: { isTTY?: boolean }; stdout: { isTTY?: boolean } } = tty,
  canPrompt: () => boolean = yes,
) => shouldOfferOrcaPlugin(argv, env, stdio, canPrompt);

describe('shouldOfferOrcaPlugin', () => {
  it('offers in a plain interactive terminal', () => {
    expect(gate(['analytics'])).toBe(true);
    expect(gate([])).toBe(true);
  });
  it('not when canPrompt is false', () => expect(gate([], {}, tty, () => false)).toBe(false));
  it('not when stdin is not a TTY', () => expect(gate([], {}, { ...tty, stdin: { isTTY: false } })).toBe(false));
  it('not when stdout is not a TTY', () => expect(gate([], {}, { ...tty, stdout: { isTTY: false } })).toBe(false));
  it('not in CI', () => expect(gate([], { CI: 'true' })).toBe(false));
  it('not for hook', () => expect(gate(['hook'])).toBe(false));
  it('not for scheduled sync', () => expect(gate(['analytics', 'sync', 'run', '--scheduled'])).toBe(false));
  it('not for --json', () => expect(gate(['analytics', '--json'])).toBe(false));
  it('not for completion', () => expect(gate(['completion', 'zsh'])).toBe(false));
  it('not under NODE_ENV=test', () => expect(gate([], { NODE_ENV: 'test' })).toBe(false));
  it('not under VITEST', () => expect(gate([], { VITEST: 'true' })).toBe(false));
  it('not when CODEMIE_ORCA_PLUGIN_OFFER=0', () => expect(gate([], { CODEMIE_ORCA_PLUGIN_OFFER: '0' })).toBe(false));
  it('not when CODEMIE_NO_PROMPTS=1', () => expect(gate([], { CODEMIE_NO_PROMPTS: '1' })).toBe(false));
  it('not for the orca-plugin command', () => {
    expect(gate(['orca-plugin', 'install'])).toBe(false);
    expect(gate(['--debug', 'orca-plugin'])).toBe(false);
  });
});

const okAssessment = (action: 'install' | 'update' | 'take-over' | 'up-to-date'): Assessment => ({
  status: 'ok',
  installed: null,
  needsApproval: true,
  bundledHash: 'h',
  decision: action === 'take-over' ? { action, reference: '/old' } : { action },
});

function setup(over: Partial<OfferDeps> = {}) {
  const runner: OrcaRunner = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }));
  const calls: string[] = [];
  const deps: OfferDeps = {
    writeMarker: vi.fn(async () => {
      calls.push('marker');
    }),
    claim: vi.fn(async () => true),
    release: vi.fn(async () => undefined),
    finish: vi.fn(async () => undefined),
    detect: vi.fn(async () => {
      calls.push('detect');
      return 'orca';
    }),
    makeRunner: vi.fn(() => runner),
    assess: vi.fn(async () => okAssessment('install')),
    install: vi.fn(async () => ({ exitCode: 0, status: 'ok' as const })),
    confirm: vi.fn(async () => true),
    write: vi.fn(),
    isTTY: true,
    budgetMs: 2000,
    ...over,
  };
  return { deps, calls, runner };
}

describe('runOffer', () => {
  it('refreshes the marker for a current bundled plugin', async () => {
    const { deps, calls } = setup({ assess: vi.fn(async () => okAssessment('up-to-date')) });
    await runOffer(deps);
    expect(calls).toEqual(['detect', 'marker']);
    expect(deps.finish).toHaveBeenCalled();
  });

  it('never asks again after the first offer', async () => {
    const { deps } = setup({ claim: vi.fn(async () => false) });
    await runOffer(deps);
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(deps.install).not.toHaveBeenCalled();
    expect(deps.finish).toHaveBeenCalled();
  });

  it.each(['up-to-date'] as const)('nothing to do when %s: no prompt', async (action) => {
    const { deps } = setup({ assess: vi.fn(async () => okAssessment(action)) });
    await runOffer(deps);
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(deps.install).not.toHaveBeenCalled();
  });

  it('Orca missing or failing: silent', async () => {
    for (const a of [{ status: 'orca-missing' }, { status: 'failing', detail: 'x' }] as Assessment[]) {
      const { deps } = setup({ assess: vi.fn(async () => a) });
      await runOffer(deps);
      expect(deps.confirm).not.toHaveBeenCalled();
      expect(deps.write).not.toHaveBeenCalled();
    }
    const { deps } = setup({ detect: vi.fn(async () => null) });
    await runOffer(deps);
    expect(deps.assess).not.toHaveBeenCalled();
  });

  it('delegates the one question to the installer when Orca requires approval', async () => {
    const { deps } = setup();
    await runOffer(deps);
    expect(deps.claim).toHaveBeenCalledTimes(1);
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(deps.install).toHaveBeenCalledWith(expect.objectContaining({
      action: 'install', deps: expect.objectContaining({ automatic: true, isTTY: true }),
    }));
  });

  it.each([false, true])('updates without an offer, even after a past refusal (TTY=%s)', async isTTY => {
    const { deps } = setup({ isTTY, claim: vi.fn(async () => false), assess: vi.fn(async () => okAssessment('update')) });
    await runOffer(deps);
    expect(deps.install).toHaveBeenCalledWith(expect.objectContaining({
      action: 'update', deps: expect.objectContaining({ isTTY: false, automatic: true }),
    }));
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(deps.claim).not.toHaveBeenCalled();
  });

  it('leaves other plugin sources alone', async () => {
    const { deps } = setup({ assess: vi.fn(async () => okAssessment('take-over')) });
    await runOffer(deps);
    expect(deps.install).not.toHaveBeenCalled();
    expect(deps.writeMarker).not.toHaveBeenCalled();
  });

  it('defers a missing plugin without a terminal', async () => {
    const { deps } = setup({ isTTY: false });
    await runOffer(deps);
    expect(deps.claim).not.toHaveBeenCalled();
    expect(deps.install).not.toHaveBeenCalled();
    expect(deps.finish).not.toHaveBeenCalled();
  });

  it('retries when Orca fails before the question is displayed', async () => {
    const { deps } = setup({ install: vi.fn(async () => ({ exitCode: 1, status: 'failing' as const })) });
    await runOffer(deps);
    expect(deps.release).toHaveBeenCalledOnce();
    expect(deps.finish).not.toHaveBeenCalled();
  });

  it('a hanging assess is dropped within the budget, silently', async () => {
    const { deps } = setup({ assess: vi.fn(() => new Promise<Assessment>(() => undefined)), budgetMs: 50 });
    const started = Date.now();
    await runOffer(deps);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(deps.write).not.toHaveBeenCalled();
  });

  it('a hanging detect is dropped within the budget', async () => {
    const { deps } = setup({ detect: vi.fn(() => new Promise<string | null>(() => undefined)), budgetMs: 50 });
    const started = Date.now();
    await runOffer(deps);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('the confirmation time does not count against the budget', async () => {
    const { deps } = setup({
      budgetMs: 50,
      claim: vi.fn(() => new Promise<boolean>((r) => setTimeout(() => r(true), 150))),
    });
    await runOffer(deps);
    expect(deps.install).toHaveBeenCalled();
  });

  it('never throws', async () => {
    const boom = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(runOffer(setup({ writeMarker: boom }).deps)).resolves.toBeUndefined();
    await expect(runOffer(setup({ claim: boom }).deps)).resolves.toBeUndefined();
    await expect(runOffer(setup({ assess: boom }).deps)).resolves.toBeUndefined();
    await expect(runOffer(setup({ install: boom }).deps)).resolves.toBeUndefined();
    await expect(runOffer(setup({ confirm: boom }).deps)).resolves.toBeUndefined();
  });
});

describe('first installation and subsequent updates', () => {
  it('keeps a refusal across bundles and updates a later manual install without prompting', async () => {
    const marker = vi.spyOn(state, 'writePackageRootMarker').mockResolvedValue(undefined);
    let offered = false;
    let installed = false;
    let hash = 'first';
    const calls: string[][] = [];
    const runner: OrcaRunner = async args => {
      calls.push(args);
      if (args[1] === 'list') {
        const plugins = installed ? [{ pluginKey: 'local.codemie', source: { reference: BUNDLED_PLUGIN_DIR, contentHash: 'old' } }] : [];
        return { code: 0, stdout: JSON.stringify({ plugins }), stderr: '' };
      }
      if (args[1] === 'inspect') {
        const plugin = { pluginKey: 'local.codemie', needsApproval: true };
        return { code: 0, stdout: JSON.stringify({ result: { plugin, contentHash: hash } }), stderr: '' };
      }
      if (args[1] === 'install') return { code: 3, stdout: 'access requested --approve example', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const { deps } = setup({
      makeRunner: () => runner, assess, install: runInstaller,
      confirm: vi.fn(async () => false),
      claim: async () => {
        if (offered) return false;
        offered = true;
        return true;
      },
    });
    await runOffer(deps);
    hash = 'second';
    await runOffer(deps);
    installed = true;
    await runOffer({ ...deps, isTTY: false });
    expect(marker).toHaveBeenCalledTimes(1);
    marker.mockRestore();
    expect(deps.confirm).toHaveBeenCalledTimes(1);
    expect(calls.filter(args => args[1] === 'install')).toEqual([['plugin', 'install', BUNDLED_PLUGIN_DIR]]);
    expect(calls.at(-1)).toEqual(['plugin', 'update', 'local.codemie']);
  });
});
