// The state directory holds control sockets and saved selections: only a private directory of this user is used.
import { chmod, lstat, mkdir } from 'node:fs/promises';

/**
 * Creates the directory, or checks an existing one and tightens it to 0700.
 *
 * @param {string} dir
 * @returns {Promise<void>}
 * @throws {Error} when the path is not a real directory of this user, or group or others can write to it; an error
 * with `unavailable: true` when the directory could not be created at all, so nothing untrusted was found there
 */
export async function ensureStateDir(dir) {
  const refuse = (why) => new Error('Cannot use the profile switch directory ' + dir + ': ' + why + '.');
  await mkdir(dir, { recursive: true, mode: 0o700 }).catch((error) => {
    if (error.code === 'EEXIST') return;
    throw Object.assign(refuse(error.message), { unavailable: true });
  });
  const info = await lstat(dir);
  if (!info.isDirectory()) throw refuse('it is not a real directory');
  if (info.uid !== process.getuid()) throw refuse('another user owns it');
  if (info.mode & 0o022) throw refuse('group or others can write to it');
  if ((info.mode & 0o777) !== 0o700) {
    await chmod(dir, 0o700).catch((error) => { throw refuse(error.message); });
  }
}
