/**
 * Start-up offer: gate cases, declined fingerprint skips every Orca call, hanging runner dropped within budget.
 * @group unit
 */
import { describe, expect, it, vi } from 'vitest';
import { runOffer, shouldOfferOrcaPlugin, type OfferDeps } from '../offer.js';
import type { Assessment } from '../decision.js';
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
    fingerprint: vi.fn(async () => 'fp1'),
    readDeclined: vi.fn(async () => undefined),
    writeDeclined: vi.fn(async () => undefined),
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
  it('refreshes the marker before any Orca call', async () => {
    const { deps, calls } = setup({ assess: vi.fn(async () => okAssessment('up-to-date')) });
    await runOffer(deps);
    expect(calls).toEqual(['marker', 'detect']);
  });

  it('declined fingerprint equal to current: no detect, no runner, no install', async () => {
    const { deps } = setup({ readDeclined: vi.fn(async () => 'fp1') });
    await runOffer(deps);
    expect(deps.writeMarker).toHaveBeenCalled();
    expect(deps.detect).not.toHaveBeenCalled();
    expect(deps.makeRunner).not.toHaveBeenCalled();
    expect(deps.assess).not.toHaveBeenCalled();
  });

  it('a different declined fingerprint does not suppress the offer', async () => {
    const { deps } = setup({ readDeclined: vi.fn(async () => 'old') });
    await runOffer(deps);
    expect(deps.confirm).toHaveBeenCalled();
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

  it('not installed: asks, then installs on yes', async () => {
    const { deps } = setup();
    await runOffer(deps);
    expect(deps.confirm).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.install).mock.calls[0][0]).toMatchObject({ action: 'install' });
    expect(deps.writeDeclined).not.toHaveBeenCalled();
  });

  it('update decision runs the update action', async () => {
    const { deps } = setup({ assess: vi.fn(async () => okAssessment('update')) });
    await runOffer(deps);
    expect(vi.mocked(deps.install).mock.calls[0][0]).toMatchObject({ action: 'update' });
  });

  it('declining the offer stores the fingerprint and installs nothing', async () => {
    const { deps } = setup({ confirm: vi.fn(async () => false) });
    await runOffer(deps);
    expect(deps.writeDeclined).toHaveBeenCalledWith('fp1');
    expect(deps.install).not.toHaveBeenCalled();
  });

  it('take-over: the installer asks (no extra offer question); its decline stores the fingerprint', async () => {
    const { deps } = setup({
      assess: vi.fn(async () => okAssessment('take-over')),
      install: vi.fn(async () => ({ exitCode: 0, status: 'ok' as const, declined: true })),
    });
    await runOffer(deps);
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(vi.mocked(deps.install).mock.calls[0][0]).toMatchObject({ action: 'install' });
    expect(deps.writeDeclined).toHaveBeenCalledWith('fp1');
  });

  it('declined Orca approval stores the fingerprint', async () => {
    const { deps } = setup({
      install: vi.fn(async () => ({ exitCode: 3, status: 'ok' as const, declined: true })),
    });
    await runOffer(deps);
    expect(deps.writeDeclined).toHaveBeenCalledWith('fp1');
  });

  it('no TTY: no prompt, nothing stored', async () => {
    const { deps } = setup({ isTTY: false });
    await runOffer(deps);
    expect(deps.confirm).not.toHaveBeenCalled();
    expect(deps.install).not.toHaveBeenCalled();
    expect(deps.writeDeclined).not.toHaveBeenCalled();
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
      confirm: vi.fn(() => new Promise<boolean>((r) => setTimeout(() => r(true), 150))),
    });
    await runOffer(deps);
    expect(deps.install).toHaveBeenCalled();
  });

  it('never throws', async () => {
    const boom = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(runOffer(setup({ writeMarker: boom }).deps)).resolves.toBeUndefined();
    await expect(runOffer(setup({ fingerprint: boom }).deps)).resolves.toBeUndefined();
    await expect(runOffer(setup({ assess: boom }).deps)).resolves.toBeUndefined();
    await expect(runOffer(setup({ install: boom }).deps)).resolves.toBeUndefined();
    await expect(runOffer(setup({ confirm: boom }).deps)).resolves.toBeUndefined();
  });
});
