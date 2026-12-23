// Stream-json launcher: relays the protocol and restarts Claude with another profile between replies.
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createConnection, createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { hasFlagBeforeSeparator, splitOverrides, withoutLaunchBindings, withoutOptions, withoutProfileSettings } from './claude-profile-overrides.js';
import { assertForkRecorded, assertResumable, command, isProfileName, launchEnv, uuid, validateProfile, waitForExit } from './claude-profile-process.js';
import { relaySignals } from './claude-profile-signals.js';
import { ensureStateDir, resolveSocketDir } from './claude-profile-dirs.js';

const stateDir = join(process.env.CODEMIE_HOME || join(homedir(), '.codemie'), 'claude-profile-switch');
// A Unix socket address holds about 100 bytes, so the control sockets live in a short private directory of their own
// instead of under the configured home. The saved selections stay under the home.
const socketDir = resolveSocketDir();
const replayable = new Set([
  'initialize', 'set_permission_mode',
  'set_prompt_suggestions_paused', 'set_flag_settings', 'apply_flag_settings',
]);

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

/**
 * @param {string} id native Claude session UUID
 * @returns {{ socket: string, profile: string }} the state files of that session
 * @throws {Error} when the id is not a UUID
 */
export function sessionPaths(id) {
  if (!uuid.test(id)) throw new Error('Expected the native Claude session UUID.');
  return {
    socket: join(socketDir, id),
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

function frame(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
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

async function loadSelection(path) {
  const saved = await readOptional(path);
  if (saved === undefined) return;
  const selection = frame(saved);
  if (!(isProfileName(selection?.profile) &&
      typeof selection.sessionId === 'string' && uuid.test(selection.sessionId))) {
    throw new Error('Invalid saved profile selection: ' + path);
  }
  return selection;
}

// An explicit profile or provider override on the launch wins over the saved profile.
function overridesSelection(args) {
  const named = splitOverrides(args).named;
  return ['profile', 'provider', 'baseUrl', 'apiKey', 'jwtToken'].some((key) => named.has(key));
}

function createState(entry, args, id, paths, selection) {
  const state = {
    entry, args, id, paths,
    // Claude launched without slash commands: the command is neither offered nor intercepted.
    slashDisabled: hasFlagBeforeSeparator(args, '--disable-slash-commands'),
    settingsDir: paths.profile + '.settings',
    // The launch arguments of the running selection: what a failed switch restarts.
    running: args,
    activeId: selection?.sessionId ?? id,
    bound: false, busy: true, inputClosed: false, switching: false, child: undefined,
    queued: [], controls: new Map(), settings: new Map(), replay: new Map(),
  };
  state.done = new Promise((resolve) => { state.finish = resolve; });
  return state;
}

// Settles a replayed request, or remembers a successful client request for the next replay.
// Says whether the line must not reach the client ('consumed') or was edited ('changed').
function handleResponse(state, message) {
  const response = message.response;
  const requestId = response?.request_id;
  if (state.replay.has(requestId)) {
    const completeReplay = state.replay.get(requestId);
    state.replay.delete(requestId);
    completeReplay(response.subtype === 'success' ? null : new Error('Claude refused a startup setting.'));
    return 'consumed';
  }
  if (!state.controls.has(requestId)) return;
  const request = state.controls.get(requestId);
  state.controls.delete(requestId);
  if (response.subtype === 'success' && replayable.has(request.request.subtype)) {
    state.settings.set(request.request.subtype, request);
    const commands = response.response?.commands;
    if (!state.slashDisabled && request.request.subtype === 'initialize' && Array.isArray(commands)) {
      // Claude with the codemie plugin loaded already lists the command.
      if (commands.some((entry) => entry?.name === command.name)) return;
      commands.push(command);
      return 'changed';
    }
  }
}

// The line the client gets for one child output line, or nothing.
function clientLine(state, line, nativeId) {
  const message = frame(line);
  const outcome = message?.type === 'control_response' ? handleResponse(state, message) : undefined;
  if (outcome === 'consumed') return;
  let changed = outcome === 'changed';
  if (!state.slashDisabled && message?.type === 'system' && message.subtype === 'init' &&
      Array.isArray(message.slash_commands)) {
    if (!message.slash_commands.includes(command.name)) {
      message.slash_commands.push(command.name);
      changed = true;
    }
  }
  // Keep the original stream handle stable across native forks. Only
  // translate the transport envelope, never message or tool content.
  if (nativeId !== state.id && message?.session_id === nativeId) {
    message.session_id = state.id;
    changed = true;
  }
  if (message?.type === 'result') state.busy = false;
  return changed ? JSON.stringify(message) : line;
}

function startChild(state, launchArgs, resume, forkId) {
  const nativeId = forkId ?? state.activeId;
  const options = resume ? withoutOptions(launchArgs, ['--session-id', '--resume', '-r']) : [...launchArgs];
  if (resume) options.push('--resume', state.activeId);
  if (forkId) options.push('--fork-session', '--session-id', forkId);
  const provider = spawn(process.execPath, [state.entry, ...options], {
    env: launchEnv(forkId),
    detached: true,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  provider.stdin.on('error', (error) => {
    if (error.code !== 'EPIPE') console.error(error.message);
  });
  const child = { process: provider, exited: waitForExit(provider), code: undefined };
  const output = createInterface({ input: provider.stdout, crlfDelay: Infinity });
  output.on('line', (line) => {
    const forwarded = clientLine(state, line, nativeId);
    if (forwarded !== undefined) process.stdout.write(forwarded + '\n');
  });
  const ended = (code) => {
    child.code = code;
    if (!state.switching) state.finish(code);
  };
  child.exited.then(ended, () => ended(1));
  return child;
}

// A child that exited while a switch held the session still ends it.
function settle(state) {
  if (state.child.code !== undefined) state.finish(state.child.code);
}

function send(state, line) {
  let message = frame(line);
  const argument = state.slashDisabled ? undefined : commandArgument(message);
  if (argument !== undefined) {
    void runCommand(state, argument);
    return;
  }
  if (message?.type === 'user') state.busy = true;
  if (message?.type === 'control_request') {
    // Under a saved profile a reconnecting client's old endpoint, credentials and model must not reach the child.
    if (state.bound) {
      message = withoutProfileSettings(message);
      line = JSON.stringify(message);
    }
    state.controls.set(message.request_id, message);
  }
  if (state.activeId !== state.id && message?.session_id === state.id) {
    message.session_id = state.activeId;
    line = JSON.stringify(message);
  }
  state.child.process.stdin.write(line + '\n');
}

async function restoreSettings(state, newProfile) {
  for (const [subtype, saved] of state.settings) {
    const requestId = 'codemie-switch-' + subtype;
    let timer;
    const reply = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Claude did not restore its stream settings.')), 15000);
      state.replay.set(requestId, (error) => error ? reject(error) : resolve());
    });
    try {
      const request = newProfile ? withoutProfileSettings(saved) : saved;
      state.child.process.stdin.write(JSON.stringify({ ...request, request_id: requestId }) + '\n');
      await Promise.race([reply, state.child.exited.then(() => {
        throw new Error('Claude exited while restoring its stream settings.');
      })]);
    } finally {
      clearTimeout(timer);
      state.replay.delete(requestId);
    }
  }
}

// Checks everything that can refuse a switch while the current child is still running.
async function prepareSwitch(state, nextProfile) {
  if (state.busy || state.switching || state.controls.size || !state.settings.has('initialize')) {
    throw new Error('Wait until Claude finishes its current reply, then retry.');
  }
  state.switching = true;
  try {
    await assertResumable(state.activeId);
    await validateProfile(nextProfile);
    const rest = await withoutLaunchBindings(splitOverrides(state.args).rest, state.settingsDir);
    return ['--profile', nextProfile, ...rest];
  } catch (error) {
    state.switching = false;
    settle(state);
    throw error;
  }
}

async function startSwitched(state, nextProfile, selected) {
  state.child.process.stdin.end();
  const code = await state.child.exited;
  if (state.shutdown) {
    state.finish(code);
    throw new Error('The session is shutting down.');
  }
  const forkId = randomUUID();
  state.child = startChild(state, selected, true, forkId);
  await restoreSettings(state, true);
  // Only a fork CodeMie recorded can be reopened later: never save a selection that would not resume.
  await assertForkRecorded(forkId);
  const temporary = state.paths.profile + '.next';
  await writeFile(temporary, JSON.stringify({ profile: nextProfile, sessionId: forkId }), { mode: 0o600 });
  await rename(temporary, state.paths.profile);
  state.activeId = forkId;
  state.running = selected;
  // The saved profile now owns the endpoint and credentials: a client re-sending the old ones must not undo it.
  state.bound = true;
  // Keep what the new child received: a later failed switch restarts it with exactly this.
  for (const [subtype, saved] of state.settings) state.settings.set(subtype, withoutProfileSettings(saved));
}

async function restartPrevious(state) {
  state.child.process.stdin.end();
  await state.child.exited.catch(() => {});
  if (state.shutdown) {
    state.finish(1);
    return;
  }
  try {
    state.child = startChild(state, state.running, true);
    await restoreSettings(state);
  } catch {
    state.finish(1);
    state.child.process.stdin.end();
  }
}

async function changeProfile(state, nextProfile) {
  const selected = await prepareSwitch(state, nextProfile);
  try {
    await startSwitched(state, nextProfile, selected);
  } catch (error) {
    await restartPrevious(state);
    throw error;
  } finally {
    state.switching = false;
    settle(state);
  }
}

function flush(state) {
  while (!state.switching && state.queued.length && !state.child.process.stdin.destroyed) {
    send(state, state.queued.shift());
  }
  if (state.inputClosed && !state.switching) state.child.process.stdin.end();
}

async function runCommand(state, argument) {
  const started = Date.now();
  try {
    if (!argument) throw new Error('Usage: /' + command.name + ' ' + command.argumentHint);
    await changeProfile(state, argument);
    reportCommand(state.id, 'Switched to CodeMie profile ' + argument + '.', false, Date.now() - started);
  } catch (error) {
    reportCommand(state.id, error.message, true, Date.now() - started);
  } finally {
    flush(state);
  }
}

// Serves `codemie-claude switch-profile` from another terminal.
function controlServer(state) {
  return createServer((socket) => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(30000, () => socket.destroy());
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    void (async () => {
      for await (const line of lines) {
        try {
          const { profile: requested } = JSON.parse(line);
          await changeProfile(state, requested);
          socket.end(JSON.stringify({ ok: true }) + '\n');
        } catch (error) {
          socket.end(JSON.stringify({ error: error.message }) + '\n');
        }
        flush(state);
        break;
      }
    })();
  });
}

// Feeds the client's input to the child until the session ends.
async function relayInput(state) {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', (line) => {
    if (state.switching) state.queued.push(line);
    else send(state, line);
  });
  input.on('close', () => { state.inputClosed = true; flush(state); });
  try {
    return await state.done;
  } finally {
    input.close();
    process.stdin.pause();
  }
}

// Claims the session's socket and runs its first child.
async function serve(state) {
  const server = controlServer(state);
  await claimSocket(state.paths.socket);
  server.listen(state.paths.socket);
  await once(server, 'listening');
  try {
    if (state.shutdown) return 1;
    state.child = startChild(state, state.running, state.activeId !== state.id);
    return await relayInput(state);
  } finally {
    await rm(state.paths.socket, { force: true });
    await rm(state.settingsDir, { recursive: true, force: true });
    server.close();
  }
}

/**
 * Reports that switching is unavailable; the chat then starts without it.
 * @param {string} message why switching is unavailable
 * @returns {undefined} always nothing, so callers can `return degrade(...)`
 */
function degrade(message) {
  console.error(message + ' Starting without profile switching.');
}

/**
 * @param {string} entry Claude entry script
 * @param {string[]} args launch arguments
 * @param {string} id native Claude session UUID
 * @returns {Promise<number | undefined>} the exit code of the session, or nothing when switching is unavailable
 * @throws {Error} on an invalid saved selection or a session another launcher is running
 */
export async function runSwitchable(entry, args, id) {
  const paths = sessionPaths(id);
  try {
    await ensureStateDir(stateDir);
  } catch (error) {
    // A directory that cannot be created holds no saved selection and nothing untrusted: launch without switching.
    // An existing directory that is not private still stops the chat.
    if (!error.unavailable) throw error;
    return degrade(error.message);
  }
  const selection = await loadSelection(paths.profile);
  const socketProblem = await ensureStateDir(socketDir).then(() => undefined, (error) => error);
  if (socketProblem) {
    // The socket folder sits in shared tmp, where another account can pre-create it: it is never trusted, but it must
    // not stop a chat that has nothing saved to restore. A saved selection still needs the relay, so it stops.
    if (selection) throw socketProblem;
    return degrade(socketProblem.message);
  }
  const state = createState(entry, args, id, paths, selection);
  const signals = relaySignals(state);
  try {
    if (selection && !overridesSelection(args)) {
      // The saved profile decides the endpoint and credentials: the launch's own bindings must not override it.
      state.running = ['--profile', selection.profile, ...await withoutLaunchBindings(args, state.settingsDir)];
      state.bound = true;
    }
    return await serve(state);
  } finally {
    signals.dispose();
    await rm(state.settingsDir, { recursive: true, force: true });
  }
}
