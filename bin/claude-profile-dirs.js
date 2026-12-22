// Directories of the profile switch: the state directory (saved selections) and the control-socket directory.
// Only a private directory of this user is ever trusted.
import { lstatSync } from 'node:fs';
import { chmod, mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';

/** Message shown when no launcher listens for the session UUID. */
export const NO_ACTIVE_SESSION = 'No active switchable Claude session for this UUID.';

// A Unix socket address holds about 100 bytes. A socket is named by a 36-character session UUID.
const maxSocketPathBytes = 100;
const sessionName = 'x'.repeat(36);

const refusal = (dir, why) => new Error('Cannot use the profile switch directory ' + dir + ': ' + why + '.');

/**
 * Checks an existing directory without changing anything.
 *
 * @param {string} dir
 * @param {number} [uid] the expected owner, this process's user by default
 * @returns {import('node:fs').Stats}
 * @throws {Error} when the path is not a real directory of this user, or group or others can write to it; the
 * lstat error (code ENOENT when it does not exist) otherwise
 */
export function inspectStateDir(dir, uid = process.getuid()) {
  const info = lstatSync(dir);
  if (!info.isDirectory()) throw refusal(dir, 'it is not a real directory');
  if (info.uid !== uid) throw refusal(dir, 'another user owns it');
  if (info.mode & 0o022) throw refusal(dir, 'group or others can write to it');
  return info;
}

/**
 * Tells whether the path is a real directory of this user that group and others cannot write to.
 *
 * @param {string} path
 * @param {number} uid
 * @returns {boolean} false on any error
 */
export function ownPrivateDirectory(path, uid) {
  try {
    inspectStateDir(path, uid);
    return true;
  } catch {
    return false;
  }
}

/**
 * Picks the directory for the control sockets: a `cmsw` folder in the user's own runtime directory
 * (`XDG_RUNTIME_DIR`) when that is a private directory of this user and short enough for a socket address, else the
 * shared-tmp fallback `/tmp/cmsw-<uid>`. The fallback is a predictable name that another account can pre-create, so
 * the caller must verify it (ensureStateDir) and never trust one it did not create.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveSocketDir(env = process.env) {
  const uid = process.getuid?.() ?? 0;
  const base = env.XDG_RUNTIME_DIR;
  // The whole socket address counts, in bytes, with the cmsw folder and the session file name.
  const folder = base && isAbsolute(base) ? join(base, 'cmsw') : undefined;
  if (folder && Buffer.byteLength(join(folder, sessionName)) <= maxSocketPathBytes && ownPrivateDirectory(base, uid)) {
    return folder;
  }
  return join('/tmp', 'cmsw-' + uid);
}

/**
 * Creates the directory, or checks an existing one and tightens it to 0700.
 *
 * @param {string} dir
 * @returns {Promise<void>}
 * @throws {Error} when the path is not a real directory of this user, or group or others can write to it; an error
 * with `unavailable: true` when the directory could not be created at all, so nothing untrusted was found there
 */
export async function ensureStateDir(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 }).catch((error) => {
    if (error.code === 'EEXIST') return;
    throw Object.assign(refusal(dir, error.message), { unavailable: true });
  });
  const info = inspectStateDir(dir);
  if ((info.mode & 0o777) !== 0o700) {
    await chmod(dir, 0o700).catch((error) => { throw refusal(dir, error.message); });
  }
}

/**
 * Only a socket of this user in a directory nobody else can write to may hear the profile name.
 *
 * @param {string} path
 * @returns {void}
 * @throws {Error} NO_ACTIVE_SESSION when nothing exists there; another error when the socket or its directory is not trusted
 */
export function assertTrustedSocket(path) {
  try {
    inspectStateDir(dirname(path));
    const info = lstatSync(path);
    if (!info.isSocket() || info.uid !== process.getuid()) throw new Error('Not a control socket of this user: ' + path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(NO_ACTIVE_SESSION);
  }
}
