// What the stream and terminal launchers share: the command, the child environment and profile validation.
import { once } from 'node:events';

export const childMode = 'CODEMIE_CLAUDE_PROFILE_SWITCH_CHILD';
export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
// The one switch command name: the codemie plugin delivers it in terminal sessions and the stream launcher handles it itself.
export const COMMAND_NAME = 'codemie:switch-profile';
export const command = {
  name: COMMAND_NAME,
  argumentHint: '<profile>',
  description: 'Resume this session with another CodeMie profile and share its context with that provider.',
};

/**
 * @param {unknown} name
 * @returns {boolean} whether the value can be a profile name on a command line
 */
export function isProfileName(name) {
  return typeof name === 'string' && name !== '' && !name.startsWith('-') && !/[\u0000-\u001f]/.test(name);
}

/**
 * @param {string} name
 * @returns {Promise<{ provider?: string }>} the profile, so callers can read its provider
 * @throws {Error} when the name is invalid or names no profile in this workspace or the global config
 */
export async function validateProfile(name) {
  if (!isProfileName(name)) {
    throw new Error('Expected a CodeMie profile name.');
  }
  const { ConfigLoader } = await import('../dist/utils/config.js');
  const { findNearestConfigDir } = await import('../dist/agents/core/event-fields/identity-fields.js');
  const workspace = await findNearestConfigDir(process.cwd());
  const profile = await ConfigLoader.getProfile(name, workspace);
  if (!profile) throw new Error('CodeMie profile does not exist in this workspace or global config.');
  return profile;
}

/**
 * @returns {Promise<string | undefined>} the name of the profile a launch without --profile uses, if it resolves
 */
export async function activeProfileName() {
  try {
    const { ConfigLoader } = await import('../dist/utils/config.js');
    const { findNearestConfigDir } = await import('../dist/agents/core/event-fields/identity-fields.js');
    return (await ConfigLoader.getActiveProfileName(await findNearestConfigDir(process.cwd()))) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * @param {string} id native Claude session UUID
 * @returns {Promise<void>}
 * @throws {Error} unless a session record shows the chat is CodeMie's, so a switch may copy it to another provider
 */
export async function assertResumable(id) {
  let owned = false;
  try {
    const { resolveClaudeResumeSession } = await import('../dist/agents/core/session/session-ownership.js');
    owned = resolveClaudeResumeSession(id).owned;
  } catch { /* unconfirmed counts as not owned */ }
  if (!owned) throw new Error('CodeMie has no record of this chat, so its profile cannot be switched.');
}

/**
 * Waits for CodeMie's session record of a fork the launcher has just started: only a destination with CodeMie session
 * hooks writes one, and without it the next launch refuses to resume the chat.
 *
 * @param {string} id native Claude session UUID of the fork
 * @param {number} [waitMs] how long the hook may take
 * @returns {Promise<void>}
 * @throws {Error} when no record appears in time
 */
export async function assertForkRecorded(id, waitMs = 3000) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await assertResumable(id);
      return;
    } catch {
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error('The new profile did not record the switched chat with CodeMie, so it could not be reopened. ' +
    'The chat stays on its current profile.');
}

/**
 * @param {string} [forkId] session id of a native fork
 * @returns {NodeJS.ProcessEnv} the environment of a launched Claude child
 */
export function launchEnv(forkId) {
  // A native fork carries the conversation while giving both telemetry and hooks
  // a new UUID. Ordinary --resume and user-initiated forks get no special handling.
  const env = { ...process.env, [childMode]: '1' };
  delete env.CODEMIE_CLAUDE_PROFILE_FORK;
  // A socket inherited from an outer launcher would point this Claude at the wrong server.
  delete env.CODEMIE_CLAUDE_SWITCH_SOCKET;
  if (forkId) env.CODEMIE_CLAUDE_PROFILE_FORK = forkId;
  return env;
}

/**
 * @param {import('node:child_process').ChildProcess} child
 * @returns {Promise<number>} the exit code, 1 when the child ended on a signal
 */
export async function waitForExit(child) {
  const [code] = await once(child, 'close');
  return code ?? 1;
}
