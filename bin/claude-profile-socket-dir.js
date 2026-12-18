// Where the control sockets live. The launcher and the out-of-band `switch-profile` command both resolve it here.
import { lstatSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

// A Unix socket address holds about 100 bytes, and a socket is named by a 36-character session UUID.
const maxBase = 100 - 37;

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
  if (base && isAbsolute(base) && base.length <= maxBase && ownPrivateDirectory(base, uid)) return join(base, 'cmsw');
  return join('/tmp', 'cmsw-' + uid);
}
