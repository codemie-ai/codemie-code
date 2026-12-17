import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createConnection, createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

const codemieHome = process.env.CODEMIE_HOME || join(homedir(), '.codemie');
const stateDir = join(codemieHome, 'claude-profile-switch');
const childMode = 'CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const command = {
  name: 'codemie-switch-profile',
  argumentHint: '<profile>',
  description: 'Resume this session with another CodeMie profile and share its context with that provider.',
};

function commandArgument(message) {
  if (message?.type !== 'user' || message.parent_tool_use_id || message.isSynthetic) return;
  const content = message.message?.content;
  const text = Array.isArray(content) && content.length === 1 && content[0]?.type === 'text'
    ? content[0].text : content;
  if (typeof text !== 'string') return;
  const prefix = '/' + command.name;
  if (text === prefix || text.startsWith(prefix + ' ')) return text.slice(prefix.length).trim();
}

function reportCommand(id, text, failed, duration) {
  const usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const emit = (event) => process.stdout.write(JSON.stringify({ ...event, uuid: randomUUID(), session_id: id }) + '\n');
  emit({
    type: 'assistant', parent_tool_use_id: null,
    message: {
      id: randomUUID(), type: 'message', role: 'assistant', model: '<synthetic>',
      content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage,
    },
  });
  emit({
    type: 'result', local_command: command.name, is_error: failed, duration_ms: duration,
    duration_api_ms: 0, num_turns: 0, total_cost_usd: 0, usage, modelUsage: {}, permission_denials: [],
    ...(failed ? { subtype: 'error_during_execution', errors: [text] } : { subtype: 'success', result: text }),
  });
}

function sessionPaths(id) {
  if (!uuid.test(id)) throw new Error('Expected the native Claude session UUID.');
  return {
    socket: join(stateDir, id),
    profile: join(stateDir, id + '.profile'),
  };
}

async function readOptional(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

async function validateProfile(name) {
  if (typeof name !== 'string' || !name || name.startsWith('-') || /[\u0000-\u001f]/.test(name)) {
    throw new Error('Expected a CodeMie profile name.');
  }
  const { ConfigLoader } = await import('../dist/utils/config.js');
  const { findNearestConfigDir } = await import('../dist/agents/core/event-fields/identity-fields.js');
  const workspace = await findNearestConfigDir(process.cwd());
  if (!await ConfigLoader.getProfile(name, workspace)) {
    throw new Error('CodeMie profile does not exist in this workspace or global config.');
  }
}

async function switchProfile(id, profile) {
  const paths = sessionPaths(id);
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
      console.log('Profile selected. Send the next message in the same chat.');
      return;
    }
    throw new Error('The Claude launcher closed before confirming the selection.');
  } finally {
    socket.destroy();
  }
}

function optionValue(args, flags) {
  for (const [index, arg] of args.entries()) {
    if (flags.includes(arg)) return args[index + 1];
    const flag = flags.find((name) => arg.startsWith(name + '='));
    if (flag) return arg.slice(flag.length + 1);
  }
}

function spawnClaude(entry, cliArgs) {
  return spawn(process.execPath, [entry, ...cliArgs], {
    env: { ...process.env, [childMode]: '1' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
}

async function waitForExit(child) {
  const [code] = await once(child, 'close');
  return code ?? 1;
}

function frame(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function withoutOptions(options, flags) {
  const clean = [];
  for (let index = 0; index < options.length; index += 1) {
    const arg = options[index];
    if (flags.includes(arg)) index += 1;
    else if (!flags.some((flag) => arg.startsWith(flag + '='))) clean.push(arg);
  }
  return clean;
}

async function runSwitchable(entry, args, id) {
  const paths = sessionPaths(id);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  let profile = await readOptional(paths.profile);
  let busy = true;
  let inputClosed = false;
  let switching = false;
  let child;
  const queued = [];
  const controls = new Map();
  const settings = new Map();
  const replay = new Map();
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const replayable = new Set([
    'initialize', 'set_permission_mode',
    'set_prompt_suggestions_paused', 'set_flag_settings', 'apply_flag_settings',
  ]);

  function start(nextProfile, resume) {
    const flags = nextProfile ? ['--profile', '--model'] : [];
    if (resume) flags.push('--session-id', '--resume', '-r');
    const options = withoutOptions(args, flags);
    if (nextProfile) options.unshift('--profile', nextProfile);
    if (resume) options.push('--resume', id);
    const provider = spawnClaude(entry, options);
    provider.stdin.on('error', (error) => {
      if (error.code !== 'EPIPE') console.error(error.message);
    });
    const output = createInterface({ input: provider.stdout, crlfDelay: Infinity });
    output.on('line', (line) => {
      const message = frame(line);
      const response = message?.type === 'control_response' ? message.response : null;
      const requestId = response?.request_id;
      if (replay.has(requestId)) {
        const completeReplay = replay.get(requestId);
        replay.delete(requestId);
        completeReplay(response.subtype === 'success' ? null : new Error('Claude refused a startup setting.'));
        return;
      }
      if (controls.has(requestId)) {
        const request = controls.get(requestId);
        controls.delete(requestId);
        if (response.subtype === 'success' && replayable.has(request.request.subtype)) {
          settings.set(request.request.subtype, request);
          const commands = response.response?.commands;
          if (request.request.subtype === 'initialize' && Array.isArray(commands)) {
            commands.push(command);
            line = JSON.stringify(message);
          }
        }
      }
      if (message?.type === 'system' && message.subtype === 'init' && Array.isArray(message.slash_commands)) {
        message.slash_commands.push(command.name);
        line = JSON.stringify(message);
      }
      if (message?.type === 'result') busy = false;
      process.stdout.write(line + '\n');
    });
    const exited = waitForExit(provider);
    exited.then((code) => {
      if (!switching) finish(code);
    }, () => finish(1));
    return { process: provider, exited };
  }

  function send(line) {
    const message = frame(line);
    const argument = commandArgument(message);
    if (argument !== undefined) {
      void runCommand(argument);
      return;
    }
    if (message?.type === 'user') busy = true;
    if (message?.type === 'control_request') controls.set(message.request_id, message);
    child.process.stdin.write(line + '\n');
  }

  async function restoreSettings() {
    for (const [subtype, saved] of settings) {
      const requestId = 'codemie-switch-' + subtype;
      let timer;
      const reply = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Claude did not restore its stream settings.')), 15000);
        replay.set(requestId, (error) => error ? reject(error) : resolve());
      });
      try {
        child.process.stdin.write(JSON.stringify({ ...saved, request_id: requestId }) + '\n');
        await Promise.race([reply, child.exited.then(() => {
          throw new Error('Claude exited while restoring its stream settings.');
        })]);
      } finally {
        clearTimeout(timer);
        replay.delete(requestId);
      }
    }
  }

  async function changeProfile(nextProfile) {
    if (busy || switching || controls.size || !settings.has('initialize')) {
      throw new Error('Wait until Claude finishes its current reply, then retry.');
    }
    switching = true;
    try {
      await validateProfile(nextProfile);
    } catch (error) {
      switching = false;
      throw error;
    }
    try {
      child.process.stdin.end();
      await child.exited;
      child = start(nextProfile, true);
      await restoreSettings();
      const temporary = paths.profile + '.next';
      await writeFile(temporary, nextProfile, { mode: 0o600 });
      await rename(temporary, paths.profile);
      profile = nextProfile;
    } catch (error) {
      child.process.stdin.end();
      await child.exited.catch(() => {});
      try {
        child = start(profile, true);
        await restoreSettings();
      } catch {
        finish(1);
        child.process.stdin.end();
      }
      throw error;
    } finally {
      switching = false;
    }
  }

  function flush() {
    while (!switching && queued.length && !child.process.stdin.destroyed) send(queued.shift());
    if (inputClosed && !switching) child.process.stdin.end();
  }

  async function runCommand(argument) {
    const started = Date.now();
    try {
      if (!argument) throw new Error('Usage: /' + command.name + ' ' + command.argumentHint);
      await changeProfile(argument);
      reportCommand(id, 'Switched to CodeMie profile ' + argument + '.', false, Date.now() - started);
    } catch (error) {
      reportCommand(id, error.message, true, Date.now() - started);
    } finally {
      flush();
    }
  }

  const server = createServer((socket) => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(30000, () => socket.destroy());
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    void (async () => {
      for await (const line of lines) {
        try {
          const { profile: requested } = JSON.parse(line);
          await changeProfile(requested);
          socket.end(JSON.stringify({ ok: true }) + '\n');
        } catch (error) {
          socket.end(JSON.stringify({ error: error.message }) + '\n');
        }
        flush();
        break;
      }
    })();
  });

  server.listen(paths.socket);
  await once(server, 'listening');
  child = start(profile, false);
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', (line) => {
    if (switching) queued.push(line);
    else send(line);
  });
  input.on('close', () => { inputClosed = true; flush(); });
  const terminate = () => child.process.kill('SIGTERM');
  process.once('SIGINT', terminate);
  process.once('SIGTERM', terminate);
  process.once('SIGHUP', terminate);
  try {
    return await done;
  } finally {
    input.close();
    process.stdin.pause();
    process.removeListener('SIGINT', terminate);
    process.removeListener('SIGTERM', terminate);
    process.removeListener('SIGHUP', terminate);
    await rm(paths.socket, { force: true });
    server.close();
  }
}


/**
 * Keep the session's stream-JSON connection open while restarting the Claude CLI.
 * Other invocations go directly to the standard CodeMie launcher.
 */
export async function handleClaudeProfileSwitch(entry, args) {
  if (process.env[childMode]) {
    delete process.env[childMode];
    return false;
  }
  if (args[0] === 'switch-profile') {
    if (args.length === 2 && ['--help', '-h'].includes(args[1])) {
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
  const id = optionValue(args, ['--session-id']) || optionValue(args, ['--resume', '-r']);
  if (process.platform === 'win32' || args.includes('--fork-session') || !id || !uuid.test(id) ||
      optionValue(args, ['--input-format']) !== 'stream-json' ||
      optionValue(args, ['--output-format']) !== 'stream-json') {
    return false;
  }
  process.exitCode = await runSwitchable(entry, args, id);
  return true;
}
