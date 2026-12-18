// codemie-claude profile switching: decides which launcher, if any, handles this launch.
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { lstat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { lastOptionValue, optionValue } from './claude-profile-overrides.js';
import { childMode, uuid } from './claude-profile-process.js';
import { inspectStateDir } from './claude-profile-state-dir.js';
import { runSwitchable, sessionPaths } from './claude-profile-stream.js';
import { runTerminal, supportsTerminalSwitching } from './claude-profile-terminal.js';

// Only a socket of this user in a directory nobody else can write to may hear the profile name.
async function assertTrustedSocket(path) {
  try {
    await inspectStateDir(dirname(path));
    const info = await lstat(path);
    if (!info.isSocket() || info.uid !== process.getuid()) throw new Error('Not a control socket of this user: ' + path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error('No active switchable Claude session for this UUID.');
  }
}

async function switchProfile(id, profile) {
  const paths = sessionPaths(id);
  await assertTrustedSocket(paths.socket);
  const socket = createConnection(paths.socket);
  socket.setTimeout(30000, () => socket.destroy(new Error('Profile switch timed out.')));
  try {
    try {
      await once(socket, 'connect');
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ECONNREFUSED') throw error;
      throw new Error('No active switchable Claude session for this UUID.');
    }
    socket.write(JSON.stringify({ profile }) + '\n');
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    for await (const line of lines) {
      const result = JSON.parse(line);
      if (result.error) throw new Error(result.error);
      if (result.ok !== true) throw new Error('The Claude launcher did not confirm the selection.');
      console.log('Profile selected. Send the next message in the same chat.');
      return;
    }
    throw new Error('The Claude launcher closed before confirming the selection.');
  } finally {
    socket.destroy();
  }
}

/**
 * @param {string} entry Claude entry script
 * @param {string[]} args launch arguments
 * @returns {Promise<boolean>} whether the launcher handled this launch itself
 * @throws {Error} on wrong switch-profile usage or a failed switch
 */
export async function handleClaudeProfileSwitch(entry, args) {
  if (process.env[childMode]) {
    delete process.env[childMode];
    if (process.send && process.env.CODEMIE_CLAUDE_SWITCH_SOCKET) {
      // Only the parent launcher can request an intentional shutdown over IPC.
      process.once('message', message => {
        if (message === 'switch-profile') {
          process.env.CODEMIE_CLAUDE_SWITCHING = '1';
          process.kill(process.pid, 'SIGTERM');
        }
      });
      process.channel.unref();
    }
    return false;
  }
  const help = args.length === 2 && ['--help', '-h'].includes(args[1]);
  // A later flag means this is a Claude prompt that happens to start with the subcommand's name.
  if (args[0] === 'switch-profile' && (help || !args.slice(1).some(arg => arg.startsWith('-')))) {
    if (help) {
      console.log('Usage: codemie-claude switch-profile <claude-session-uuid> <profile>');
      return true;
    }
    if (args.length !== 3) {
      throw new Error('Usage: codemie-claude switch-profile <claude-session-uuid> <profile>');
    }
    if (process.platform === 'win32') {
      throw new Error('Claude profile switching is supported on macOS and Linux.');
    }
    await switchProfile(args[1], args[2]);
    return true;
  }
  if (supportsTerminalSwitching(args)) {
    process.exitCode = await runTerminal(entry, args);
    return true;
  }
  // AgentCLI's Commander takes the last --resume, so the relay must follow the same one.
  const id = lastOptionValue(args, ['--session-id']) || lastOptionValue(args, ['--resume', '-r']);
  if (process.platform === 'win32' || args.includes('--fork-session') || !id || !uuid.test(id) ||
      optionValue(args, ['--input-format']) !== 'stream-json' ||
      optionValue(args, ['--output-format']) !== 'stream-json') {
    return false;
  }
  const code = await runSwitchable(entry, args, id);
  if (code === undefined) return false;
  process.exitCode = code;
  return true;
}
