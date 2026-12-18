// Interactive launcher: the codemie plugin's hook asks for a switch and Claude restarts in the same terminal.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtemp, stat, rm } from 'node:fs/promises';
import { constants, homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { lastOptionValue, splitOverrides, withoutOptions } from './claude-profile-overrides.js';
import {
  activeProfileName, assertResumable, command, launchEnv, uuid, validateProfile, waitForExit,
} from './claude-profile-process.js';

/** Providers whose templates install and load the codemie plugin (guarded by tests/integration/claude-profile-switch/provider-gate.test.ts). */
export const PLUGIN_LOADING_PROVIDERS = ['sso', 'jwt', 'anthropic-subscription'];

// Profiles store the provider's registered name, which differs from the template directory for these two.
const REGISTERED_NAMES = { 'ai-run-sso': 'sso', 'bearer-auth': 'jwt' };

/**
 * @param {unknown} provider provider name of a profile, either its registered name or its template directory
 * @returns {boolean} whether a Claude launched with this provider loads the codemie plugin
 */
export function providerLoadsPlugin(provider) {
  return typeof provider === 'string' &&
    PLUGIN_LOADING_PROVIDERS.includes(REGISTERED_NAMES[provider] ?? provider);
}

/** First plugin version whose `codemie hook` answers the switch command; older installs still ship the script hook. */
export const MIN_SWITCH_PLUGIN_VERSION = '1.0.37';

/**
 * The installer ignores CODEMIE_HOME and always writes under the user's home directory, and refreshes the plugin
 * whenever its version differs, so the installed version says whether its hooks carry the switch check.
 *
 * @param {string} homeDir the user's home directory
 * @returns {boolean} whether the installed plugin is at least MIN_SWITCH_PLUGIN_VERSION; false when unreadable
 */
export function installedPluginSupportsSwitching(homeDir) {
  try {
    const manifest = join(homeDir, '.codemie', 'claude-plugin', '.claude-plugin', 'plugin.json');
    const installed = String(JSON.parse(readFileSync(manifest, 'utf8')).version).split('.').map(Number);
    const minimum = MIN_SWITCH_PLUGIN_VERSION.split('.').map(Number);
    if (installed.length !== 3 || installed.some(part => !Number.isInteger(part))) return false;
    for (let index = 0; index < 3; index++) {
      if (installed[index] !== minimum[index]) return installed[index] > minimum[index];
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} profile name of the target profile
 * @param {unknown} provider provider of the target profile, when it has one
 * @returns {string} the reason shown when a switch to this profile is refused
 */
export function refusalReason(profile, provider) {
  const detail = typeof provider === 'string' && provider ? 'provider "' + provider + '"' : 'no provider set';
  return 'Cannot switch to profile "' + profile + '" (' + detail + '): it would not load the codemie plugin, ' +
    'so switching back from that session would be impossible. ' +
    'Working providers: ' + PLUGIN_LOADING_PROVIDERS.join(', ') + '.';
}

/**
 * @param {string[]} args launch arguments
 * @returns {boolean} whether this launch can restart interactively with another profile
 */
export function supportsTerminalSwitching(args) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.platform === 'win32') return false;
  // Never replay a positional prompt, an authentication override or a one-shot command.
  const values = ['--profile', '--model', '-m', '--session-id', '--resume', '-r', '--reasoning-effort'];
  if (args.some((arg, index) => values.includes(arg) && !args[index + 1])) return false;
  const rest = withoutOptions(args, values);
  return rest.every(arg => ['--continue', '-c', '--status', '--no-analytics-report'].includes(arg));
}

// Accepts one switch request from the running child's hook and asks that child to exit.
function switchServer(state) {
  return createServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(10000, () => socket.destroy());
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    const current = state.child;
    lines.once('line', async line => {
      try {
        const { id, profile, transcript } = JSON.parse(line);
        if (!profile) throw new Error('Usage: /' + command.name + ' ' + command.argumentHint);
        const target = await validateProfile(profile);
        if (!providerLoadsPlugin(target.provider)) {
          throw new Error(refusalReason(profile, target.provider));
        }
        if (!uuid.test(id) || !transcript || !(await stat(transcript).catch(() => null))?.size) {
          throw new Error('Finish a conversation turn before switching profiles.');
        }
        await assertResumable(id);
        if (state.stopped || state.next || socket.destroyed || !current?.connected || current !== state.child) {
          throw new Error('The session is already restarting.');
        }
        state.next = { id, profile };
        socket.end(JSON.stringify({ reason: 'Switching CodeMie profile…' }));
        current.send('switch-profile');
      } catch (error) {
        socket.end(JSON.stringify({ reason: error.message }));
      }
    });
  });
}

// Runs one child after another until one exits without having asked for a switch.
// socketPath is undefined when switching could not be set up: the children then start without the variable.
async function runChildren(state, entry, args, socketPath) {
  let options = args;
  let forkId;
  while (true) {
    // A signal received before this child exists cancels the launch: the first child must not open after it.
    if (state.stopped) return 128 + (constants.signals[state.stopped] ?? 0);
    state.next = undefined;
    state.child = spawn(process.execPath, [entry, ...options], {
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      env: socketPath ? { ...launchEnv(forkId), CODEMIE_CLAUDE_SWITCH_SOCKET: socketPath } : launchEnv(forkId),
    });
    const code = await waitForExit(state.child);
    if (state.stopped || !state.next) return code;
    options = withoutOptions(splitOverrides(args).rest, ['--session-id', '--resume', '-r'])
      .filter(arg => arg !== '-c' && arg !== '--continue');
    forkId = randomUUID();
    options.push('--profile', state.next.profile, '--resume', state.next.id, '--fork-session', '--session-id', forkId);
    console.log('Resuming Claude with CodeMie profile ' + state.next.profile + '…');
  }
}

// Whether this launch's own profile loads the installed codemie plugin, so that its command can ask for a switch.
async function launchCanSwitch(args) {
  if (!installedPluginSupportsSwitching(homedir())) return false;
  try {
    const name = lastOptionValue(args, ['--profile']) ?? await activeProfileName();
    return providerLoadsPlugin((await validateProfile(name)).provider);
  } catch {
    return false;
  }
}

const listenOn = async (server, path) => {
  server.listen(path);
  await once(server, 'listening');
};

/**
 * @param {string} entry Claude entry script
 * @param {string[]} args launch arguments
 * @param {{ mkdtemp?: typeof mkdtemp, listen?: (server: import('node:net').Server, path: string) => Promise<void> }} [deps] injectable socket setup
 * @returns {Promise<number>} the exit code of the last child
 */
export async function runTerminal(entry, args, deps = {}) {
  const makeDir = deps.mkdtemp ?? mkdtemp;
  const listen = deps.listen ?? listenOn;
  const state = { child: undefined, next: undefined, stopped: undefined };
  const running = () => state.child && state.child.exitCode === null && state.child.signalCode === null;
  const stop = signal => {
    // The child shares this foreground group, so the terminal delivers a Ctrl+C to it itself: forwarding it too would
    // count as the wrapper's double interrupt. Without a running child it cancels the pending launch.
    if (signal === 'SIGINT' && running()) return;
    state.stopped = signal;
    state.child?.kill(signal);
  };
  const signals = ['SIGTERM', 'SIGHUP', 'SIGINT'];
  // Every launch forwards signals to its child, switching or not.
  for (const name of signals) process.on(name, stop);
  const release = () => { for (const name of signals) process.off(name, stop); };
  // Without the plugin in Claude there is no command to ask for a switch: start without a socket, silently.
  if (!await launchCanSwitch(args)) {
    try {
      return await runChildren(state, entry, args, undefined);
    } finally {
      release();
    }
  }
  let dir;
  let server;
  let socketPath;
  let cleanup = async () => {};
  try {
    // The 0700 mkdtemp dir protects the control socket only; the command comes from the codemie plugin.
    dir = await makeDir(join(tmpdir(), 'cm-'));
    const path = join(dir, 'switch');
    server = switchServer(state);
    await listen(server, path);
    socketPath = path;
    console.log('To switch profiles, type /' + command.name + ' <profile>');
    cleanup = async () => {
      server.close();
      await rm(dir, { recursive: true, force: true });
    };
  } catch (error) {
    const reason = String(error?.message ?? error).replace(/\.$/, '');
    console.error('Cannot set up profile switching (' + reason + '). Starting without it.');
    server?.close();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  try {
    return await runChildren(state, entry, args, socketPath);
  } finally {
    release();
    await cleanup();
  }
}
