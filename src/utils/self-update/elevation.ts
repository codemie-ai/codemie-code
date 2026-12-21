import fs from 'node:fs';

/** Raw disk device: Windows opens it only for a process holding an Administrator token. */
const WINDOWS_ADMIN_PROBE = '\\\\.\\PHYSICALDRIVE0';

/**
 * True when this process is elevated: root outside Windows, an elevated Administrator token on
 * Windows. Such a process must not run or create code in the user-writable versions folder.
 * Same rule as `isElevated()` in `bin/handoff.js`.
 */
export function isElevatedProcess(): boolean {
  if (process.platform === 'win32') {
    try {
      fs.closeSync(fs.openSync(WINDOWS_ADMIN_PROBE, 'r'));
      return true;
    } catch {
      return false;
    }
  }
  return process.geteuid?.() === 0;
}
