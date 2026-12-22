import fs from 'node:fs';

/** Raw disk device: Windows opens it only for a process holding an Administrator token. */
const WINDOWS_DISK_PROBE = '\\\\.\\PHYSICALDRIVE0';
/**
 * Asked when there is no such disk (a container, some VMs, a disk with another number): only
 * administrators may list this folder. The path does not go through `%SystemRoot%`, which the user controls.
 */
const WINDOWS_FOLDER_PROBE = '\\\\?\\GLOBALROOT\\SystemRoot\\System32\\config';
/** Errors that prove the token is a normal one. */
const DENIED_CODES = new Set(['EACCES', 'EPERM']);

/** What `probe`, open to administrators only, says: true (allowed), false (refused) or null (cannot tell). */
function allowed(probe: () => unknown): boolean | null {
  try {
    probe();
    return true;
  } catch (error) {
    return DENIED_CODES.has((error as NodeJS.ErrnoException)?.code ?? '') ? false : null;
  }
}

/**
 * True when this process is elevated: root outside Windows, an elevated Administrator token on
 * Windows. Such a process must not run or create code in the user-writable versions folder.
 * On Windows only a refusal means "not elevated": when neither probe can tell, the process counts as
 * elevated, the safe side.
 * Same rule as `isElevated()` in `bin/handoff.js`.
 */
export function isElevatedProcess(): boolean {
  if (process.platform === 'win32') {
    return (
      allowed(() => fs.closeSync(fs.openSync(WINDOWS_DISK_PROBE, 'r'))) ??
      allowed(() => fs.readdirSync(WINDOWS_FOLDER_PROBE)) ??
      true
    );
  }
  return process.geteuid?.() === 0;
}
