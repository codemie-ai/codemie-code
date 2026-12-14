/**
 * The sync settings file read and written as raw text, and the file of the job names alone a refused uninstall leaves:
 * `taskName` / `taskNames`, the names a retry looks for. Such a name-only file loads as `null` through
 * `loadSyncSettings`: no delivery target, not installed.
 */

import { readFile } from 'fs/promises';

import { getSyncSettingsPath } from './config-store.js';
import { writePrivateJson, writePrivateText } from './private-file.js';
import { validateSchedulerName } from './scheduler/generators.js';

/**
 * The settings file at `path` exactly as stored, or `null` when there is none. `install`
 * keeps it before overwriting, so a failed install can put back the previous file —
 * including a standalone collector's, whose shape `writeSyncSettings` would not reproduce.
 * @throws the read's error for anything but a missing file.
 */
export async function readSyncSettingsRaw(path: string = getSyncSettingsPath()): Promise<string | null> {
  try {
    return await readFile(path, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

/** The object a raw settings file parses to, or `null` when it is missing, malformed or not an object. */
function parsedRaw(raw: string | null): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw ?? 'null');
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The name a scheduler accepts, or `undefined` for anything else. */
function validName(value: unknown): string | undefined {
  try {
    return typeof value === 'string' ? validateSchedulerName(value) : undefined;
  } catch {
    return undefined;
  }
}

/** The saved `taskName` of a raw settings file, or `undefined` when absent, invalid or unreadable
 * (then only the default name is owned, so no path is built from a bad value). Never throws. */
export function storedTaskName(raw: string | null): string | undefined {
  return validName(parsedRaw(raw)?.taskName);
}

/**
 * Every job name a raw settings file keeps: the valid entries of `taskNames` (an invalid entry is dropped alone), else
 * the {@link storedTaskName} when set, else none. Never throws.
 */
export function storedTaskNames(raw: string | null): string[] {
  const taskNames = parsedRaw(raw)?.taskNames;
  if (Array.isArray(taskNames)) {
    return taskNames.flatMap((name) => validName(name) ?? []);
  }
  const taskName = storedTaskName(raw);
  return taskName === undefined ? [] : [taskName];
}

/** Whether a raw settings file has a `taskName` at all, valid or not. Never throws. */
export function hasStoredTaskName(raw: string | null): boolean {
  return typeof parsedRaw(raw)?.taskName === 'string';
}

/** Whether a raw settings file names a delivery target, a webhook or a git repository. Never throws. */
export function hasDeliveryTarget(raw: string | null): boolean {
  const parsed = parsedRaw(raw);
  const git = parsed?.git as { repoUrl?: unknown } | null | undefined;
  return typeof parsed?.webhookUrl === 'string' || typeof git?.repoUrl === 'string';
}

/** Whether a raw settings file holds only job names (`taskName` / `taskNames`), as `uninstall` leaves it after the OS
 * refused to remove a job. Never throws. */
export function isNameOnlySettings(raw: string | null): boolean {
  const parsed = parsedRaw(raw);
  const keys = parsed === null ? [] : Object.keys(parsed);
  return keys.length > 0 && keys.every((key) => key === 'taskName' || key === 'taskNames');
}

/** Write the name-only settings file, `{ taskName, taskNames }`, mode `0o600`: the names of the jobs left or not
 * checked, so the next `uninstall` finds them.
 * @throws the write's error when the file cannot be written. */
export async function writeNameOnlySyncSettings(
  taskName: string,
  taskNames: string[],
  path: string = getSyncSettingsPath()
): Promise<void> {
  await writePrivateJson(path, { taskName, taskNames });
}

/** Put back a settings file read by {@link readSyncSettingsRaw}, mode `0o600`.
 * @throws the write's error when the file cannot be written. */
export async function restoreSyncSettingsRaw(raw: string, path: string = getSyncSettingsPath()): Promise<void> {
  await writePrivateText(path, raw);
}
