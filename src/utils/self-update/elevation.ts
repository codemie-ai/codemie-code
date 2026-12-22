import fs from 'node:fs';

/** Raw disk device: Windows opens it only for a process holding an Administrator token. */
const WINDOWS_ADMIN_PROBE = '\\\\.\\PHYSICALDRIVE0';
/** Errors that prove the token is a normal one. */
const DENIED_CODES = new Set(['EACCES', 'EPERM']);

/**
 * True when this process is elevated: root outside Windows, an elevated Administrator token on
 * Windows. Such a process must not run or create code in the user-writable versions folder.
 * On Windows only a refusal means "not elevated": a machine without that disk (a container, some VMs)
 * cannot tell, and counts as elevated, the safe side.
 * Same rule as `isElevated()` in `bin/handoff.js`.
 */
export function isElevatedProcess(): boolean {
  if (process.platform === 'win32') {
    try {
      fs.closeSync(fs.openSync(WINDOWS_ADMIN_PROBE, 'r'));
      return true;
    } catch (error) {
      return !DENIED_CODES.has((error as NodeJS.ErrnoException)?.code ?? '');
    }
  }
  return process.geteuid?.() === 0;
}
