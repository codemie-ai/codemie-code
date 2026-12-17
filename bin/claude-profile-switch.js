import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, stat, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createConnection, createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import {
  STREAM_COMMAND_NAME, TERMINAL_COMMAND_NAME, TERMINAL_PLUGIN_NAME, TERMINAL_SKILL_NAME,
} from './claude-profile-commands.js';

const codemieHome = process.env.CODEMIE_HOME || join(homedir(), '.codemie');
const stateDir = join(codemieHome, 'claude-profile-switch');
const childMode = 'CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const command = {
  name: STREAM_COMMAND_NAME,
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

function isProfileName(name) {
  return typeof name === 'string' && name !== '' && !name.startsWith('-') && !/[\u0000-\u001f]/.test(name);
}

async function validateProfile(name) {
  if (!isProfileName(name)) {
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

// A native fork carries the conversation while giving both telemetry and hooks
// a new UUID. Ordinary --resume and user-initiated forks get no special handling.
function launchEnv(forkId) {
  const env = { ...process.env, [childMode]: '1' };
  delete env.CODEMIE_CLAUDE_PROFILE_FORK;
  if (forkId) env.CODEMIE_CLAUDE_PROFILE_FORK = forkId;
  return env;
}

function spawnClaude(entry, cliArgs, forkId) {
  return spawn(process.execPath, [entry, ...cliArgs], {
    env: launchEnv(forkId),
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

// Launch overrides a profile switch drops from a restart (flag: config name), and the config-only ones it keeps.
// Together they cover AgentCLI's CONFIG_ONLY_OPTIONS.
export const SWITCH_REMOVED_OPTIONS = {
  '--profile': 'profile', '--provider': 'provider', '--base-url': 'baseUrl',
  '--api-key': 'apiKey', '--jwt-token': 'jwtToken', '--model': 'model', '-m': 'model',
};
export const SWITCH_KEPT_OPTIONS = ['timeout', 'silent', 'status', 'reasoningEffort', 'analyticsReport'];

export function splitOverrides(args) {
  const rest = [];
  const named = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') {
      rest.push(...args.slice(index));
      break;
    }
    // Commander also accepts an attached value and a preceding -s: -mX, -smX, -sm X.
    const short = /^-(s*)m(.*)$/s.exec(arg);
    const flag = short ? '-m' : Object.keys(SWITCH_REMOVED_OPTIONS)
      .find((name) => arg === name || arg.startsWith(name + '='));
    if (!flag) {
      rest.push(arg);
      continue;
    }
    named.add(SWITCH_REMOVED_OPTIONS[flag]);
    if (short?.[1]) rest.push('-' + short[1]);
    if (short ? !short[2] : arg === flag) index += 1;
  }
  return { rest, named };
}

// Settings env keys that bind a model, endpoint or credential to the profile they were sent under.
const profileBoundEnv = /^(ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_SKIP_\w+_AUTH$|CLAUDE_CODE_SUBAGENT_MODEL$|CLAUDE_CODE_OAUTH_TOKEN$|AWS_BEARER_TOKEN_BEDROCK$)/;

// A copy of a replayed request without the previous profile's model, endpoint and credential.
function withoutProfileSettings(message) {
  if (!message.request.settings) return message;
  const settings = { ...message.request.settings };
  delete settings.model;
  if (settings.env) {
    settings.env = Object.fromEntries(Object.entries(settings.env).filter(([key]) => !profileBoundEnv.test(key)));
  }
  return { ...message, request: { ...message.request, settings } };
}

// A launcher that was killed hard (a force-quit, a crash, a power loss) leaves its socket file behind, and
// listening on a path that exists fails. A file nobody answers on is stale and goes; one that answers belongs to
// a launcher that is still running this session, which must not be taken over.
async function claimSocket(path) {
  const state = await new Promise((resolve, reject) => {
    const probe = createConnection(path);
    probe.once('connect', () => {
      probe.destroy();
      resolve('live');
    });
    probe.once('error', (error) => {
      if (error.code === 'ENOENT') resolve('free');
      else if (error.code === 'ECONNREFUSED' || error.code === 'ENOTSOCK') resolve('stale');
      else reject(error);
    });
  });
  if (state === 'live') throw new Error('This Claude session is already running in another launcher.');
  if (state === 'stale') await rm(path, { force: true });
}

async function runSwitchable(entry, args, id) {
  const paths = sessionPaths(id);
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const saved = await readOptional(paths.profile);
  const selection = saved === undefined ? undefined : frame(saved);
  if (saved !== undefined && !(isProfileName(selection?.profile) &&
      typeof selection.sessionId === 'string' && uuid.test(selection.sessionId))) {
    throw new Error('Invalid saved profile selection: ' + paths.profile);
  }
  // An explicit profile or provider override on the launch wins over the saved profile.
  const named = splitOverrides(args).named;
  const explicit = ['profile', 'provider', 'baseUrl', 'apiKey', 'jwtToken'].some((key) => named.has(key));
  // The launch arguments of the running selection: what a failed switch restarts.
  let running = selection && !explicit ? ['--profile', selection.profile, ...args] : args;
  let activeId = selection?.sessionId ?? id;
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

  function start(launchArgs, resume, forkId) {
    const nativeId = forkId ?? activeId;
    const options = resume ? withoutOptions(launchArgs, ['--session-id', '--resume', '-r']) : [...launchArgs];
    if (resume) options.push('--resume', activeId);
    if (forkId) options.push('--fork-session', '--session-id', forkId);
    const provider = spawnClaude(entry, options, forkId);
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
      // Keep the original stream handle stable across native forks. Only
      // translate the transport envelope, never message or tool content.
      if (nativeId !== id && message?.session_id === nativeId) {
        message.session_id = id;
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
    if (activeId !== id && message?.session_id === id) {
      message.session_id = activeId;
      line = JSON.stringify(message);
    }
    child.process.stdin.write(line + '\n');
  }

  async function restoreSettings(newProfile) {
    for (const [subtype, saved] of settings) {
      const requestId = 'codemie-switch-' + subtype;
      let timer;
      const reply = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Claude did not restore its stream settings.')), 15000);
        replay.set(requestId, (error) => error ? reject(error) : resolve());
      });
      try {
        const request = newProfile ? withoutProfileSettings(saved) : saved;
        child.process.stdin.write(JSON.stringify({ ...request, request_id: requestId }) + '\n');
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
      const forkId = randomUUID();
      const selected = ['--profile', nextProfile, ...splitOverrides(args).rest];
      child = start(selected, true, forkId);
      await restoreSettings(true);
      const temporary = paths.profile + '.next';
      await writeFile(temporary, JSON.stringify({ profile: nextProfile, sessionId: forkId }), { mode: 0o600 });
      await rename(temporary, paths.profile);
      activeId = forkId;
      running = selected;
      // Keep what the new child received: a later failed switch restarts it with exactly this.
      for (const [subtype, saved] of settings) settings.set(subtype, withoutProfileSettings(saved));
    } catch (error) {
      child.process.stdin.end();
      await child.exited.catch(() => {});
      try {
        child = start(running, true);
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

  await claimSocket(paths.socket);
  server.listen(paths.socket);
  await once(server, 'listening');
  child = start(running, activeId !== id);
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


function supportsTerminalSwitching(args) {
  if (!process.stdin.isTTY || !process.stdout.isTTY || process.platform === 'win32') return false;
  // Never replay a positional prompt, an authentication override or a one-shot command.
  const values = ['--profile', '--model', '-m', '--session-id', '--resume', '-r', '--reasoning-effort'];
  if (args.some((arg, index) => values.includes(arg) && !args[index + 1])) return false;
  const rest = withoutOptions(args, values);
  return rest.every(arg => ['--continue', '-c', '--status', '--no-analytics-report'].includes(arg));
}

async function runTerminal(entry, args) {
  const dir = await mkdtemp(join(tmpdir(), 'cm-'));
  const socketPath = join(dir, 'switch');
  // Stays inside the 0700 mkdtemp dir: that is what makes skipping the plugin trust dialog safe.
  const pluginDir = join(dir, 'plugin');
  const skill = join(pluginDir, 'skills', TERMINAL_SKILL_NAME);
  let child;
  let next;
  let stopped = false;
  const stop = signal => {
    stopped = true;
    child?.kill(signal);
  };
  const server = createServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(10000, () => socket.destroy());
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    const current = child;
    lines.once('line', async line => {
      try {
        const { id, profile, transcript } = JSON.parse(line);
        if (!profile) throw new Error('Usage: /' + TERMINAL_COMMAND_NAME + ' ' + command.argumentHint);
        await validateProfile(profile);
        if (!uuid.test(id) || !transcript || !(await stat(transcript).catch(() => null))?.size) {
          throw new Error('Finish a conversation turn before switching profiles.');
        }
        if (stopped || next || socket.destroyed || !current?.connected || current !== child) {
          throw new Error('The session is already restarting.');
        }
        next = { id, profile };
        socket.end(JSON.stringify({ reason: 'Switching CodeMie profile…' }));
        current.send('switch-profile');
      } catch (error) {
        socket.end(JSON.stringify({ reason: error.message }));
      }
    });
  });
  try {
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
    server.listen(socketPath);
    await once(server, 'listening');
    console.log('To switch profiles, type /' + TERMINAL_COMMAND_NAME + ' <profile>');
    process.on('SIGTERM', stop);
    process.on('SIGHUP', stop);
    process.on('SIGINT', stop);
    let options = args;
    let forkId;
    while (true) {
      next = undefined;
      child = spawn(process.execPath, [entry, ...options, '--plugin-dir', pluginDir], {
        stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
        env: { ...launchEnv(forkId), CODEMIE_CLAUDE_SWITCH_SOCKET: socketPath },
      });
      const code = await waitForExit(child);
      if (stopped || !next) return code;
      options = withoutOptions(splitOverrides(args).rest, ['--session-id', '--resume', '-r'])
        .filter(arg => arg !== '-c' && arg !== '--continue');
      forkId = randomUUID();
      options.push('--profile', next.profile, '--resume', next.id, '--fork-session', '--session-id', forkId);
      console.log('Resuming Claude with CodeMie profile ' + next.profile + '…');
    }
  } finally {
    process.off('SIGTERM', stop);
    process.off('SIGHUP', stop);
    process.off('SIGINT', stop);
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
}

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
  const options = args.includes('--') ? args : args.filter(arg => arg !== '--switchable');
  if (supportsTerminalSwitching(options)) {
    process.exitCode = await runTerminal(entry, options);
    return true;
  }
  if (options.length !== args.length) {
    throw new Error('Use codemie-claude [--profile <name>] in an interactive macOS or Linux terminal.');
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
