/**
 * Which profile `codemie proxy connect` (background connector, no --profile) runs on when an earlier proxy connection
 * record names another SSO-backed profile than the active one.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ACTIVE = 'profile-a';
const RECORDED = 'profile-b';

let home: string;
let workspace: string;
let stdinTty: PropertyDescriptor | undefined;

beforeEach(async () => {
  vi.resetModules();
  home = await mkdtemp(join(tmpdir(), 'connect-active-profile-home-'));
  workspace = await mkdtemp(join(tmpdir(), 'connect-active-profile-cwd-'));
  await mkdir(home, { recursive: true });
  // CONNECTION_FILE and the global config path come from CODEMIE_HOME: set it before the modules load.
  vi.stubEnv('CODEMIE_HOME', home);
  for (const name of ['CODEMIE_BASE_URL', 'CODEMIE_PROVIDER', 'CODEMIE_PROFILE', 'CODEMIE_MODEL', 'CODEMIE_API_KEY']) {
    vi.stubEnv(name, undefined as unknown as string);
  }
  // A working folder with no repo-local config, so only the global config is seen.
  vi.spyOn(process, 'cwd').mockReturnValue(workspace);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  // No TTY on stdin in every environment, so a profile prompt fails fast instead of waiting in a local terminal.
  stdinTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true, writable: true });

  const profile = (name: string, host: string): Record<string, string> => ({
    name,
    provider: 'ai-run-sso',
    baseUrl: `https://${host}.example.com/code-assistant-api`,
    codeMieUrl: `https://${host}.example.com`,
    codeMieProject: `${host}-proj`,
  });
  await writeFile(
    join(home, 'codemie-cli.config.json'),
    JSON.stringify({
      version: 2,
      activeProfile: ACTIVE,
      profiles: { [ACTIVE]: profile(ACTIVE, 'alpha'), [RECORDED]: profile(RECORDED, 'beta') },
    })
  );
  // An earlier connect recorded the other profile; no background destination is stored.
  await writeFile(
    join(home, 'proxy-connection.json'),
    JSON.stringify({ version: 1, profile: RECORDED, updatedAt: '2026-12-01T00:00:00Z' })
  );
});

afterEach(async () => {
  await (await import('@/utils/logger.js')).logger.close();
  vi.restoreAllMocks();
  if (stdinTty) Object.defineProperty(process.stdin, 'isTTY', stdinTty);
  else delete (process.stdin as { isTTY?: boolean }).isTTY;
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
  await rm(workspace, { recursive: true, force: true });
});

describe('chooseConnectProfile — no --profile, a connection record naming another profile', () => {
  // @case proxy_connect_active_profile_TC_001
  // A fix conflicts with the AC18 test in connect-destination.test.ts:221 (record's profile wins); update that test with the fix.
  it.fails('known bug: proxy-connect-ignores-active-profile — runs on the active SSO-backed profile, not the profile of the earlier connection record', async () => {
    const { ConfigLoader } = await import('@/utils/config.js');
    const { readConnectionRecord } = await import('../daemon-manager.js');
    const { readStoredDestination } = await import('@/cli/commands/shared/analytics-collection/stored-destination.js');
    const { chooseConnectProfile, listSsoProfileNames } = await import('../connect-destination.js');

    const state = {
      active: await ConfigLoader.getActiveProfileName(workspace),
      recorded: (await readConnectionRecord())?.profile,
      sso: (await listSsoProfileNames()).sort(),
      stored: (await readStoredDestination()).kind,
    };
    expect(state).toEqual({ active: ACTIVE, recorded: RECORDED, sso: [ACTIVE, RECORDED], stored: 'none' }); // repro:precondition

    const choice = await chooseConnectProfile({ yes: false });

    expect({ profile: choice.config.name, source: choice.profileSource }).toEqual({ profile: ACTIVE, source: 'active' }); // repro:symptom
  });
});
