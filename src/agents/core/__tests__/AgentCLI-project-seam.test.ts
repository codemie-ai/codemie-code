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
import { offerGlobalProfileInsteadOfLocal } from '../global-profile-offer.js';

vi.mock('../global-profile-offer.js', () => ({
  offerGlobalProfileInsteadOfLocal: vi.fn().mockResolvedValue(undefined),
}));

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

  describe('choosing a global profile instead of the repository local one', () => {
    async function launch(options: Record<string, unknown>) {
      const run = vi.fn().mockResolvedValue(undefined);
      const cli = new AgentCLI(adapter(run)) as unknown as {
        handleRun: (args: string[], options: Record<string, unknown>) => Promise<void>;
      };
      await cli.handleRun([], { task: 'x', ...options });
      return run;
    }

    afterEach(() => {
      vi.mocked(offerGlobalProfileInsteadOfLocal).mockReset().mockResolvedValue(undefined);
    });

    it('loads the picked global profile with ignoreLocalConfig and exports CODEMIE_IGNORE_LOCAL_CONFIG=1', async () => {
      vi.mocked(offerGlobalProfileInsteadOfLocal).mockResolvedValue('g');
      const load = vi.spyOn(ConfigLoader, 'load');

      const run = await launch({});

      expect(load).toHaveBeenCalledWith(
        expect.any(String), expect.objectContaining({ name: 'g' }), expect.any(String), { ignoreLocalConfig: true }
      );
      expect(run).toHaveBeenCalledWith(
        expect.any(Array), expect.objectContaining({ CODEMIE_IGNORE_LOCAL_CONFIG: '1', CODEMIE_PROJECT: 'profile-project' }), undefined
      );
    });

    it('never offers a choice when --profile is given', async () => {
      await launch({ profile: 'g' });
      expect(offerGlobalProfileInsteadOfLocal).not.toHaveBeenCalled();
    });

    describe('canPrompt handed to the offer', () => {
      const ttyDescriptors = {
        stdin: Object.getOwnPropertyDescriptor(process.stdin, 'isTTY'),
        stdout: Object.getOwnPropertyDescriptor(process.stdout, 'isTTY'),
      };

      function setTty(value: boolean): void {
        Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
        Object.defineProperty(process.stdout, 'isTTY', { value, configurable: true });
      }

      async function launchAndReadCanPrompt(options: Record<string, unknown>): Promise<boolean | undefined> {
        // A complete local profile so the launch proceeds after the offer returns undefined.
        await fs.writeFile(
          path.join(tmp, 'folder', '.codemie', 'codemie-cli.config.json'),
          JSON.stringify({
            version: 2,
            activeProfile: 'other',
            profiles: { other: { name: 'other', provider: 'ai-run-sso', authMethod: 'sso', model: 'm', baseUrl: 'https://o.example.com/code-assistant-api' } },
          })
        );
        await launch({ task: undefined, ...options });
        return vi.mocked(offerGlobalProfileInsteadOfLocal).mock.calls[0]?.[0].canPrompt;
      }

      beforeEach(() => {
        setTty(true);
        vi.stubEnv('CODEMIE_NO_PROMPTS', '');
        vi.stubEnv('CODEMIE_AGENT', '');
        delete process.env.CODEMIE_NO_PROMPTS;
        delete process.env.CODEMIE_AGENT;
      });

      afterEach(() => {
        for (const [stream, descriptor] of [[process.stdin, ttyDescriptors.stdin], [process.stdout, ttyDescriptors.stdout]] as const) {
          if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor);
          else delete (stream as { isTTY?: boolean }).isTTY;
        }
      });

      it('is true for an interactive launch with no task and no launching agent', async () => {
        expect(await launchAndReadCanPrompt({})).toBe(true);
      });

      it('is false when a task is given', async () => {
        expect(await launchAndReadCanPrompt({ task: 'x' })).toBe(false);
      });

      it('is false when an agent launched the run (CODEMIE_AGENT)', async () => {
        vi.stubEnv('CODEMIE_AGENT', 'claude');
        expect(await launchAndReadCanPrompt({})).toBe(false);
      });

      it('is false when CODEMIE_NO_PROMPTS=1', async () => {
        vi.stubEnv('CODEMIE_NO_PROMPTS', '1');
        expect(await launchAndReadCanPrompt({})).toBe(false);
      });

      it('is false without a TTY', async () => {
        setTty(false);
        expect(await launchAndReadCanPrompt({})).toBe(false);
      });
    });

    it('loads without the option and exports an empty flag when the offer returns undefined', async () => {
      // A complete local profile, so the launch can proceed with it.
      await fs.writeFile(
        path.join(tmp, 'folder', '.codemie', 'codemie-cli.config.json'),
        JSON.stringify({
          version: 2,
          activeProfile: 'other',
          profiles: { other: { name: 'other', provider: 'ai-run-sso', authMethod: 'sso', model: 'm', baseUrl: 'https://o.example.com/code-assistant-api' } },
        })
      );
      const load = vi.spyOn(ConfigLoader, 'load');

      const run = await launch({});

      expect(offerGlobalProfileInsteadOfLocal).toHaveBeenCalledOnce();
      expect(load.mock.calls[0][3]).toBeUndefined();
      expect(run).toHaveBeenCalledWith(
        expect.any(Array), expect.objectContaining({ CODEMIE_IGNORE_LOCAL_CONFIG: '' }), undefined
      );
    });
  });
});
