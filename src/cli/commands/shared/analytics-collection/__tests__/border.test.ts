/**
 * The border reader of the local mode: what puts a machine on the backend side, and the two rules over it.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setUpHome, tearDownHome } from './stand.js';
import type { BorderFacts } from '../border.js';

let home: string;
beforeEach(() => {
  home = setUpHome();
  vi.resetModules();
});
afterEach(async () => {
  await tearDownHome(home);
  vi.doUnmock('../../../proxy/client-targets.js');
});

const PROFILES = { version: 2, activeProfile: 'work', profiles: { work: { name: 'work', provider: 'ai-run-sso' } } };

/** The client targets: [label, connected, error?, hook-based connector?]. */
function stubClients(...states: Array<[string, boolean, string?, boolean?]>): void {
  vi.doMock('../../../proxy/client-targets.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../proxy/client-targets.js')>()),
    readClientTargetStates: vi.fn(async () =>
      states.map(([label, connected, error, hooks]) => ({
        target: { label, ...(hooks === true && { readHookInstall: async () => null }) },
        connected,
        ...(error !== undefined && { error }),
      }))
    ),
  }));
}

describe('readBorderFacts', () => {
  it('lists the profiles and every connected client, an errored check included', async () => {
    writeFileSync(join(home, 'codemie-cli.config.json'), JSON.stringify(PROFILES));
    stubClients(['Claude Code', true], ['Codex', false], ['Gemini CLI', false, 'boom']);
    const { readBorderFacts } = await import('../border.js');

    expect(await readBorderFacts(null)).toEqual({ local: false, profiles: ['work'], connectors: ['Claude Code', 'Gemini CLI'] });
  });

  it.each([
    ['the local spool', ['analytics', 'spool']],
    ['the exclusion marks', ['analytics', 'excluded']],
  ] as const)("with %s on the machine, a hook-based connector is the local install's own entry, not a connection", async (_trace, dir) => {
    mkdirSync(join(home, ...dir), { recursive: true });
    stubClients(['Claude Code', true, undefined, true], ['Copilot CLI', false, 'boom', true], ['Codex desktop', true], ['VS Code BYOK', false, 'boom']);
    const { readBorderFacts } = await import('../border.js');

    expect(await readBorderFacts(null)).toEqual({ local: false, profiles: [], connectors: ['Codex desktop', 'VS Code BYOK'] });
  });

  it('with no trace of the local mode a hook-based connector is a connection', async () => {
    stubClients(['Claude Code', true, undefined, true], ['Codex desktop', false]);
    const { readBorderFacts } = await import('../border.js');

    expect(await readBorderFacts(null)).toEqual({ local: false, profiles: [], connectors: ['Claude Code'] });
  });

  it('reads no connectors when the settings say local', async () => {
    const readClientTargetStates = vi.fn(async () => {
      throw new Error('read');
    });
    vi.doMock('../../../proxy/client-targets.js', async (importOriginal) => ({
      ...(await importOriginal<typeof import('../../../proxy/client-targets.js')>()), readClientTargetStates }));
    const { readBorderFacts } = await import('../border.js');

    expect(await readBorderFacts({ local: true } as never)).toEqual({ local: true, profiles: [], connectors: [] });
    expect(readClientTargetStates).not.toHaveBeenCalled();
  });

  it('a config that does not parse → throws a SyncConfigError naming the file', async () => {
    writeFileSync(join(home, 'codemie-cli.config.json'), '{ nope');
    const { readBorderFacts } = await import('../border.js');
    const { SyncConfigError } = await import('@/utils/errors.js');

    await expect(readBorderFacts(null)).rejects.toBeInstanceOf(SyncConfigError);
  });
});

describe('the two rules', () => {
  const facts = (over: Partial<BorderFacts>): BorderFacts => ({ local: false, profiles: [], connectors: [], ...over });

  it.each([
    ['nothing', facts({}), false, true],
    ['a profile', facts({ profiles: ['work'] }), false, false],
    ['a connector', facts({ connectors: ['Codex'] }), true, false],
    ['a profile and a connector', facts({ profiles: ['w'], connectors: ['Codex'] }), true, false],
    ['local', facts({ local: true }), false, false],
  ] as const)('%s → installKeepsProject %s, switchMayTry %s', async (_name, f, keeps, mayTry) => {
    const { installKeepsProject, switchMayTry } = await import('../border.js');

    expect(installKeepsProject(f)).toBe(keeps);
    expect(switchMayTry(f)).toBe(mayTry);
  });
});
