// Interactive launcher: a temporary plugin asks for a switch and Claude restarts in the same terminal.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, stat, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { TERMINAL_COMMAND_NAME, TERMINAL_PLUGIN_NAME, TERMINAL_SKILL_NAME } from './claude-profile-commands.js';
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

async function writePlugin(pluginDir) {
  const skill = join(pluginDir, 'skills', TERMINAL_SKILL_NAME);
  await mkdir(join(pluginDir, '.claude-plugin'), { recursive: true });
  await mkdir(skill, { recursive: true });
  await writeFile(join(pluginDir, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: TERMINAL_PLUGIN_NAME, description: 'CodeMie CLI session commands.', version: '1.0.0',
  }));
  await writeFile(join(skill, 'SKILL.md'), [
    '---', 'description: ' + command.description, 'argument-hint: "' + command.argumentHint + '"',
    'disable-model-invocation: true', '---',
    'If the local switch hook is disabled, report that profile switching is unavailable.',
  ].join('\n'));
  const hook = fileURLToPath(new URL('./claude-profile-hook.js', import.meta.url));
  const invoke = [process.execPath, hook].map(value => "'" + value.replaceAll("'", "'\\''") + "'").join(' ');
  await mkdir(join(pluginDir, 'hooks'), { recursive: true });
  await writeFile(join(pluginDir, 'hooks', 'hooks.json'), JSON.stringify({
    hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: invoke, timeout: 10 }] }] },
  }));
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

// Runs one child after another until one exits without having asked for a switch.
async function runChildren(state, entry, args, pluginDir, socketPath) {
  let options = args;
  let forkId;
  while (true) {
    state.next = undefined;
    state.child = spawn(process.execPath, [entry, ...options, '--plugin-dir', pluginDir], {
      stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
      env: { ...launchEnv(forkId), CODEMIE_CLAUDE_SWITCH_SOCKET: socketPath },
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

/**
 * @param {string} entry Claude entry script
 * @param {string[]} args launch arguments
 * @returns {Promise<number>} the exit code of the last child
 */
export async function runTerminal(entry, args) {
  const dir = await mkdtemp(join(tmpdir(), 'cm-'));
  const socketPath = join(dir, 'switch');
  // Stays inside the 0700 mkdtemp dir: that is what makes skipping the plugin trust dialog safe.
  const pluginDir = join(dir, 'plugin');
  const state = { child: undefined, next: undefined, stopped: false };
  const stop = signal => {
    state.stopped = true;
    state.child?.kill(signal);
  };
  const server = switchServer(state);
  try {
    await writePlugin(pluginDir);
    server.listen(socketPath);
    await once(server, 'listening');
    console.log('To switch profiles, type /' + TERMINAL_COMMAND_NAME + ' <profile>');
    process.on('SIGTERM', stop);
    process.on('SIGHUP', stop);
    process.on('SIGINT', stop);
    return await runChildren(state, entry, args, pluginDir, socketPath);
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGHUP', stop);
    process.off('SIGINT', stop);
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
}
