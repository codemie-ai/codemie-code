/**
 * Real launcher/config seam: AgentCLI.handleRun loads config BEFORE BaseAgentAdapter creates
 * CODEMIE_SESSION_ID, so a managed launch must export the profile's project even when a linked
 * folder's `.codemie` names another one. Nothing here presets CODEMIE_SESSION_ID or mocks ConfigLoader.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AgentCLI } from '../AgentCLI.js';
import type { AgentAdapter } from '../types.js';
import { ProviderRegistry } from '../../../providers/core/registry.js';
import '../../../providers/index.js';
import * as paths from '../../../utils/paths.js';
import { ConfigLoader } from '../../../utils/config.js';
import { chooseStartupProfile } from '../startup-profile-choice.js';

vi.mock('../startup-profile-choice.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../startup-profile-choice.js')>();
  return { ...actual, chooseStartupProfile: vi.fn(actual.chooseStartupProfile) };
});

let tmp: string;

function adapter(run: AgentAdapter['run']): AgentAdapter {
  return {
    name: 'claude',
    displayName: 'Claude Code',
    description: 'seam test adapter',
    metadata: {
      name: 'claude',
      displayName: 'Claude Code',
      description: 'seam test adapter',
      npmPackage: null,
      cliCommand: 'claude',
      envMapping: {},
      supportedProviders: [],
    },
    install: async () => {},
    uninstall: async () => {},
    isInstalled: async () => true,
    run,
    getVersion: async () => null,
    getMetricsConfig: () => undefined,
  };
}

describe('AgentCLI.handleRun — project exported by a managed launch (no preset session id)', () => {
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'codemie-seam-'));
    const home = path.join(tmp, 'home', '.codemie');
    const linked = path.join(tmp, 'folder', '.codemie');
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(linked, { recursive: true });
    vi.spyOn(paths, 'getCodemieHome').mockReturnValue(home);
    vi.spyOn(paths, 'getCodemiePath').mockImplementation((sub: string) => path.join(home, sub));
    vi.spyOn(process, 'cwd').mockReturnValue(path.join(tmp, 'folder'));
    vi.spyOn(ProviderRegistry, 'getSetupSteps').mockReturnValue(null as never);
    vi.stubEnv('CODEMIE_SESSION_ID', '');
    delete process.env.CODEMIE_SESSION_ID;
    vi.stubEnv('CODEMIE_PROJECT', '');
    delete process.env.CODEMIE_PROJECT;

    const profile = { name: 'g', provider: 'ai-run-sso', authMethod: 'sso', model: 'm', baseUrl: 'https://g.example.com/code-assistant-api' };
    await fs.writeFile(
      path.join(home, 'codemie-cli.config.json'),
      JSON.stringify({
        version: 2,
        activeProfile: 'g',
        profiles: { g: profile },
        workspace: { codeMieProject: 'profile-project', codeMieUrl: 'https://g.example.com' },
      })
    );
    await fs.writeFile(
      path.join(linked, 'codemie-cli.config.json'),
      JSON.stringify({ version: 2, activeProfile: 'other', profiles: { other: { name: 'other' } }, workspace: { codeMieProject: 'linked-project' } })
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it('exports the profile project, not the linked folder project', async () => {
    const run = vi.fn().mockResolvedValue(undefined);
    const cli = new AgentCLI(adapter(run)) as unknown as {
      handleRun: (args: string[], options: Record<string, unknown>) => Promise<void>;
    };

    await cli.handleRun([], { task: 'x', profile: 'g' });

    expect(run).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ CODEMIE_PROJECT: 'profile-project' }),
      undefined
    );
    expect(process.env.CODEMIE_SESSION_ID).toBeUndefined();
  });

  describe('startup profile choice', () => {
    type Cli = { handleRun: (args: string[], options: Record<string, unknown>) => Promise<void> };
    const launch = async (options: Record<string, unknown>): Promise<void> => {
      await (new AgentCLI(adapter(vi.fn().mockResolvedValue(undefined))) as unknown as Cli).handleRun([], options);
    };

    beforeEach(() => {
      vi.spyOn(ConfigLoader, 'isStartupProfileChoiceEnabled').mockResolvedValue(true);
      vi.mocked(chooseStartupProfile).mockReset();
      // Resolves to the complete global profile so the launch itself can finish.
      vi.mocked(chooseStartupProfile).mockResolvedValue({ name: 'g', ignoreLocalProfile: true });
      vi.stubEnv('CODEMIE_AGENT', '');
      vi.stubEnv('CODEMIE_NO_PROMPTS', '');
      delete process.env.CODEMIE_AGENT;
      delete process.env.CODEMIE_NO_PROMPTS;
    });

    it('skips the choice when --profile is given', async () => {
      await launch({ task: 'x', profile: 'g' });
      expect(chooseStartupProfile).not.toHaveBeenCalled();
    });

    it('loads the picked profile by name and, for the global pick, without the local profile', async () => {
      const load = vi.spyOn(ConfigLoader, 'load');
      vi.mocked(chooseStartupProfile).mockResolvedValue({ name: 'g', ignoreLocalProfile: true });
      await launch({ task: 'x' });
      expect(load).toHaveBeenCalledWith(
        expect.any(String), expect.objectContaining({ name: 'g' }), expect.any(String), { ignoreLocalProfile: true }
      );

      load.mockClear();
      vi.mocked(chooseStartupProfile).mockResolvedValue({ name: 'other' });
      await launch({ task: 'x' }).catch(() => undefined); // the local 'other' profile is incomplete; only the load call matters
      expect(load).toHaveBeenCalledWith(
        expect.any(String), expect.objectContaining({ name: 'other' }), expect.any(String), undefined
      );
    });

    describe('canPrompt', () => {
      const canPromptSeen = async (options: Record<string, unknown>): Promise<boolean> => {
        await launch(options);
        return vi.mocked(chooseStartupProfile).mock.calls[0][1].canPrompt;
      };
      const saved = [process.stdin, process.stdout].map(stream => ({ stream, had: 'isTTY' in stream, value: stream.isTTY }));
      const tty = (value: boolean): void => {
        for (const { stream } of saved) Object.defineProperty(stream, 'isTTY', { value, configurable: true, writable: true });
      };
      afterEach(() => {
        for (const { stream, had, value } of saved) {
          if (had) Object.defineProperty(stream, 'isTTY', { value, configurable: true, writable: true });
          else delete (stream as { isTTY?: boolean }).isTTY;
        }
      });

      it('is true on an interactive terminal without a task', async () => {
        tty(true);
        expect(await canPromptSeen({})).toBe(true);
      });

      it('is false in task mode', async () => {
        tty(true);
        expect(await canPromptSeen({ task: 'x' })).toBe(false);
      });

      it('is false under CODEMIE_AGENT', async () => {
        tty(true);
        vi.stubEnv('CODEMIE_AGENT', 'claude');
        expect(await canPromptSeen({})).toBe(false);
      });

      it('is false under CODEMIE_NO_PROMPTS', async () => {
        tty(true);
        vi.stubEnv('CODEMIE_NO_PROMPTS', '1');
        expect(await canPromptSeen({})).toBe(false);
      });

      it('is false without a TTY', async () => {
        tty(false);
        expect(await canPromptSeen({})).toBe(false);
      });
    });
  });
});
