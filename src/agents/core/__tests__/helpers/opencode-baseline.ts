/**
 * Shared fixture for the OpenCode config characterization tests (EPMCDME-16953).
 * Each test file keeps its own vi.mock calls; this holds the sandbox and the normalizer.
 *
 * The sandbox isolates only the variables in SANDBOX_VARS. The snapshots stay stable because the
 * code under test reads the env object it is passed (plus those variables); a new read of another
 * process.env key would need that key added here.
 */
import { mkdtempSync, realpathSync, readFileSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/** Two models the fixture catalogue serves: one chat-completions, one Responses API. */
export const CHAT_MODEL = 'baseline-chat-model';
export const RESPONSES_MODEL = 'baseline-responses-model';

export function baselineCatalogue(): Record<string, unknown> {
  const base = {
    family: 'baseline',
    tool_call: true,
    reasoning: true,
    attachment: false,
    temperature: true,
    modalities: { input: ['text'], output: ['text'] },
    knowledge: '2025-01-01',
    release_date: '2025-01-01',
    last_updated: '2025-01-01',
    open_weights: false,
    cost: { input: 1, output: 2 },
    limit: { context: 1000, output: 100 },
    providerOptions: { headers: { 'X-Baseline': '1' } },
  };
  return {
    [CHAT_MODEL]: { ...base, id: CHAT_MODEL, name: CHAT_MODEL },
    [RESPONSES_MODEL]: { ...base, id: RESPONSES_MODEL, name: RESPONSES_MODEL, use_responses_api: true },
  };
}

export const USER_HOOKS_PROFILE = JSON.stringify({
  hooks: {
    Stop: [{ hooks: [{ type: 'command', command: 'user-stop' }] }],
    PreToolUse: [{ hooks: [{ type: 'command', command: 'user-pre' }] }],
  },
});

const SANDBOX_VARS = ['CODEMIE_HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'HOME', 'OPENCODE_STORAGE_PATH', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT'];

export interface Sandbox {
  root: string;
  cleanup(): void;
  /** Stable text for snapshots: the sandbox root is masked. */
  mask(text: string): string;
  /** Env after beforeRun, JSON-valued keys parsed, temp config file read, paths masked. */
  snapshot(env: NodeJS.ProcessEnv): Record<string, unknown>;
}

export function createSandbox(): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'oc-baseline-')));
  const prevCwd = process.cwd();
  const prevEnv: Record<string, string | undefined> = {};
  for (const k of SANDBOX_VARS) prevEnv[k] = process.env[k];
  for (const d of ['cwd', 'home', 'codemie', 'data', 'config']) mkdirSync(join(root, d));
  process.env.HOME = join(root, 'home');
  process.env.CODEMIE_HOME = join(root, 'codemie');
  process.env.XDG_DATA_HOME = join(root, 'data');
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  for (const k of ['OPENCODE_STORAGE_PATH', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT']) delete process.env[k];
  process.chdir(join(root, 'cwd'));

  const longModel = 'm'.repeat(40 * 1024);
  const mask = (text: string): string => text.split(root).join('<ROOT>').split(longModel).join('<40K-MODEL-ID>');

  return {
    root,
    mask,
    cleanup() {
      process.chdir(prevCwd);
      for (const k of SANDBOX_VARS) {
        if (prevEnv[k] === undefined) delete process.env[k];
        else process.env[k] = prevEnv[k];
      }
      rmSync(root, { recursive: true, force: true });
    },
    snapshot(env) {
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(env).sort()) {
        const raw = env[key];
        if (raw === undefined) continue;
        if (key === 'OPENCODE_CONFIG') {
          out.OPENCODE_CONFIG = '<temp file>';
          out['OPENCODE_CONFIG file'] = JSON.parse(mask(readFileSync(raw, 'utf8')));
          rmSync(raw, { force: true });
        } else if (key === 'OPENCODE_CONFIG_CONTENT' || key === 'OPENCODE_HOOKS' || key === 'CODEMIE_PROFILE_CONFIG') {
          out[key] = JSON.parse(mask(raw));
        } else {
          out[key] = mask(raw);
        }
      }
      return out;
    },
  };
}
