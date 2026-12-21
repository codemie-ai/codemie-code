/**
 * `codemie update` for the built-in agent installs through the versioned installer in the foreground
 * and never runs `npm install -g --force` on the CodeMie package.
 *
 * @group unit
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const getAgentMock = vi.hoisted(() => vi.fn());
const getManageableAgentsMock = vi.hoisted(() => vi.fn());
const spinner = vi.hoisted(() => ({
  text: '',
  succeed: vi.fn(),
  fail: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
  stop: vi.fn()
}));

vi.mock('../../../agents/registry.js', () => ({
  AgentRegistry: { getAgent: getAgentMock, getManageableAgents: getManageableAgentsMock }
}));

vi.mock('../../../utils/logger.js', () => ({
  logger: { debug: vi.fn(), error: vi.fn() }
}));

vi.mock('ora', () => ({
  default: vi.fn(() => ({ start: vi.fn(() => spinner) }))
}));

vi.mock('../../../utils/processes.js', () => ({
  installGlobal: vi.fn(),
  getLatestVersion: vi.fn()
}));

vi.mock('../../../utils/cli-bin.js', () => ({
  restoreCliBinLink: vi.fn(async () => undefined)
}));

vi.mock('../../../utils/cli-updater.js', () => ({
  CLI_PACKAGE_NAME: '@codemieai/code',
  CODEMIE_CONNECT_UPDATE_MESSAGE: 'connect',
  getCurrentCliVersion: vi.fn(async () => '1.0.0'),
  isCodemieConnectInstall: vi.fn(async () => false)
}));

vi.mock('../../../utils/self-update/installer.js', () => ({
  runInstall: vi.fn()
}));

vi.mock('../../../utils/self-update/update-lock.js', () => ({
  waitForLockRelease: vi.fn(async () => undefined)
}));

import * as npm from '../../../utils/processes.js';
import { runInstall } from '../../../utils/self-update/installer.js';
import { waitForLockRelease } from '../../../utils/self-update/update-lock.js';
import { createUpdateCommand } from '../update.js';

describe('update the built-in agent', () => {
  const builtIn = {
    name: 'codemie-code',
    displayName: 'CodeMie Code',
    metadata: { name: 'codemie-code', isBuiltIn: true, npmPackage: '@codemieai/code' },
    isInstalled: vi.fn().mockResolvedValue(true),
    getVersion: vi.fn().mockResolvedValue('1.0.0'),
    warnOnceIfUntested: vi.fn().mockResolvedValue(undefined)
  };

  beforeEach(() => {
    vi.clearAllMocks();
    spinner.text = '';
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    getAgentMock.mockReturnValue(builtIn);
    getManageableAgentsMock.mockReturnValue([builtIn]);
    vi.mocked(npm.getLatestVersion).mockResolvedValue('1.1.0');
    vi.mocked(waitForLockRelease).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function updateAll(): Promise<void> {
    // The interactive picker is not under test: pick the built-in agent
    const inquirer = (await import('inquirer')).default;
    vi.spyOn(inquirer, 'prompt').mockResolvedValue({ selectedAgents: ['codemie-code'] } as never);
    await createUpdateCommand().parseAsync(['node', 'update']);
  }

  it('installs through the versioned installer and never runs a forced global install', async () => {
    vi.mocked(runInstall).mockResolvedValue({ ok: true, version: '1.1.0' });

    await updateAll();

    expect(runInstall).toHaveBeenCalledWith('1.1.0', expect.objectContaining({ foreground: true }));
    expect(npm.installGlobal).not.toHaveBeenCalledWith('@codemieai/code', expect.objectContaining({ force: true }));
    expect(npm.installGlobal).not.toHaveBeenCalled();
    expect(spinner.succeed).toHaveBeenCalledWith(expect.stringContaining('updated to 1.1.0'));
  });

  it('shows the in-progress notice and the installer steps as the spinner text', async () => {
    const seen: string[] = [];
    vi.mocked(waitForLockRelease).mockImplementation(async (onWait) => {
      onWait();
      seen.push(spinner.text);
    });
    vi.mocked(runInstall).mockImplementation((async (_t: string, opts: { onProgress?: (l: string) => void }) => {
      opts.onProgress?.('Verifying…');
      seen.push(spinner.text);
      return { ok: true, version: '1.1.0' };
    }) as never);

    await updateAll();

    expect(seen[0]).toContain('An update is already installing…');
    expect(seen[1]).toContain('Verifying…');
  });

  it('fails the update with the not-writable guidance', async () => {
    vi.mocked(runInstall).mockResolvedValue({ ok: false, reason: 'not writable', skipped: 'not-writable' });

    await updateAll();

    expect(spinner.fail).toHaveBeenCalledWith(expect.stringContaining('npm install -g @codemieai/code'));
    expect(npm.installGlobal).not.toHaveBeenCalled();
  });
});
