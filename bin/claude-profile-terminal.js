// Interactive launcher: a persistent plugin asks for a switch and Claude restarts in the same terminal.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { TERMINAL_COMMAND_NAME } from './claude-profile-commands.js';
import { ensurePluginDir } from './claude-profile-plugin-dir.js';
import { splitOverrides, withoutOptions } from './claude-profile-overrides.js';
import { assertResumable, command, launchEnv, uuid, validateProfile, waitForExit } from './claude-profile-process.js';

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
        if (!profile) throw new Error('Usage: /' + TERMINAL_COMMAND_NAME + ' ' + command.argumentHint);
        await validateProfile(profile);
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

// Prepares the plugin folder before a spawn; any failure means starting without switching, never a crash.
async function pluginArguments(state) {
  try {
    const pluginDir = await ensurePluginDir();
    if (!state.announced) {
      state.announced = true;
      console.log('To switch profiles, type /' + TERMINAL_COMMAND_NAME + ' <profile>');
    }
    return ['--plugin-dir', pluginDir];
  } catch (error) {
    if (!state.warned) {
      state.warned = true;
      const reason = String(error?.message ?? error).replace(/\.$/, '');
      console.error('Cannot prepare the profile switch plugin (' + reason + '). Starting without profile switching.');
    }
    return [];
  }
}

// Runs one child after another until one exits without having asked for a switch.
// socketPath is undefined when switching could not be set up: the children then start without the variable.
async function runChildren(state, entry, args, socketPath) {
  let options = args;
  let forkId;
  while (true) {
    state.next = undefined;
    const pluginArgs = await pluginArguments(state);
    state.child = spawn(process.execPath, [entry, ...options, ...pluginArgs], {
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
  const state = { child: undefined, next: undefined, stopped: false, announced: false, warned: false };
  const stop = signal => {
    state.stopped = true;
    state.child?.kill(signal);
  };
  let dir;
  let server;
  let socketPath;
  let cleanup = async () => {};
  try {
    // The 0700 mkdtemp dir protects the control socket only; the plugin lives in the CodeMie home.
    dir = await makeDir(join(tmpdir(), 'cm-'));
    const path = join(dir, 'switch');
    server = switchServer(state);
    await listen(server, path);
    socketPath = path;
    cleanup = async () => {
      for (const name of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.off(name, stop);
      server.close();
      await rm(dir, { recursive: true, force: true });
    };
    process.on('SIGTERM', stop);
    process.on('SIGHUP', stop);
    process.on('SIGINT', stop);
  } catch (error) {
    const reason = String(error?.message ?? error).replace(/\.$/, '');
    console.error('Cannot set up profile switching (' + reason + '). Starting without it.');
    server?.close();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
    for (const name of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.off(name, stop);
  }
  try {
    return await runChildren(state, entry, args, socketPath);
  } finally {
    await cleanup();
  }
}
