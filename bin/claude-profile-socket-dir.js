// Where the control sockets live. The launcher and the out-of-band `switch-profile` command both resolve it here.
import { lstatSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

// A Unix socket address holds about 100 bytes. A socket is named by a 36-character session UUID.
const maxSocketPathBytes = 100;
const sessionName = 'x'.repeat(36);

function ownPrivateDirectory(path, uid) {
  try {
    const info = lstatSync(path);
    return info.isDirectory() && info.uid === uid && !(info.mode & 0o022);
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
