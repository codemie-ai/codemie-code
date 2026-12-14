/** The Windows Task Scheduler (`schtasks`) side of the scheduler. */

import { join } from 'path';
import { tmpdir } from 'os';

import { SyncSchedulerRegisterError } from '@/utils/errors.js';

import { attempt, commandOutput } from './exec.js';
import { taskSchedulerXml, type JobCommand } from './generators.js';
import type { JobState, RegisterResult, SchedulerDeps, TaskPresence, UnregisterResult } from './index.js';

/** Temp file schtasks reads the task XML from. Not injected: it is write-then-read within
 * a single `register()` call and the real OS tmpdir is always writable. */
function windowsTaskXmlPath(): string {
  return join(tmpdir(), 'codemie-analytics-sync-task.xml');
}

/**
 * The command the Windows task runs: a variable whose value holds `%` or `"` is left out (`cmd.exe` would expand
 * or end at it), and every variable is when the Node's or the entry's path holds `%`; the warning names the keys
 * left out, never a value or a path.
 */
function windowsTaskCommand(cmd: JobCommand): { cmd: JobCommand; envWarning?: string } {
  const keys = Object.keys(cmd.env).sort();
  if (keys.length === 0) return { cmd };
  if (cmd.node.includes('%') || cmd.entry.includes('%')) {
    return {
      cmd: { ...cmd, env: {} },
      envWarning: `the Node or CLI path holds %: ${keys.join(', ')} is not passed to the Windows job; the job runs without it`,
    };
  }
  const left = keys.filter((key) => /[%"]/.test(cmd.env[key]));
  if (left.length === 0) return { cmd };
  const env = Object.fromEntries(keys.filter((key) => !left.includes(key)).map((key) => [key, cmd.env[key]]));
  return {
    cmd: { ...cmd, env },
    envWarning:
      `${left.join(', ')} holds % or " and is not passed to the Windows job: the job runs without it; ` +
      'choose a value without them and run the `codemie analytics sync install` line your team lead shared again',
  };
}

/**
 * Registers the task `name` running `cmd` daily at `at` from a Task Scheduler XML, replacing a task of that name;
 * answers the warning of the environment left out of the job, if any. Throws `SyncSchedulerRegisterError` when
 * `schtasks /Create` exits non-zero; a failure to write the XML file or to spawn `schtasks /Create` throws as it is.
 */
export async function registerWindows(deps: SchedulerDeps, name: string, cmd: JobCommand, at: string): Promise<RegisterResult> {
  const xmlPath = windowsTaskXmlPath();
  const task = windowsTaskCommand(cmd);
  const xml = taskSchedulerXml(task.cmd, at);
  const withBom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]);
  await deps.fs.writeFile(xmlPath, withBom);

  // Tolerates the task not existing yet.
  await deps.exec('schtasks', ['/Delete', '/F', '/TN', name]).catch(() => undefined);

  const create = await deps.exec('schtasks', ['/Create', '/XML', xmlPath, '/TN', name, '/F']);
  if (create.code !== 0) {
    const output = commandOutput(create);
    throw new SyncSchedulerRegisterError(`schtasks /Create failed: ${output}`, output);
  }

  return task.envWarning === undefined ? {} : { envWarning: task.envWarning };
}

/** Whether the task `name` is enabled; a task that is missing or a query that fails answers `disabled`. Never throws. */
export async function queryWindows(deps: SchedulerDeps, name: string): Promise<JobState> {
  try {
    const result = await deps.exec('schtasks', ['/Query', '/TN', name, '/FO', 'LIST', '/V']);
    if (result.code !== 0) {
      return 'disabled';
    }
    return /Status:\s*Disabled/i.test(result.stdout) ? 'disabled' : 'enabled';
  } catch {
    return 'disabled';
  }
}

/** Matches the first CSV field (`"\\Task Name"`) of each `schtasks /Query /FO CSV /NH` line. */
const SCHTASKS_FIRST_FIELD = /^"((?:[^"]|"")*)"/;

/**
 * Whether the top-level task `name` exists; a listing that fails answers `unknown`. Never throws.
 *
 * The listing is written in the console's code page, so a name holding a character outside it
 * (`’`, Cyrillic on code page 437) is listed as another name and never matches. A name the
 * listing does not show is asked for by name as well: schtasks takes the name as a Unicode
 * argument, and exit code 0 means the task is there.
 */
export async function existsWindows(deps: SchedulerDeps, name: string): Promise<TaskPresence> {
  try {
    // The full listing is locale-independent, unlike the error text of `/Query /TN <name>`.
    const result = await deps.exec('schtasks', ['/Query', '/FO', 'CSV', '/NH']);
    if (result.code !== 0) {
      return 'unknown';
    }
    const wanted = `\\${name}`.toLowerCase();
    const found = result.stdout.split(/\r?\n/).some((line) => {
      const field = SCHTASKS_FIRST_FIELD.exec(line.trim())?.[1]?.replace(/""/g, '"');
      return field !== undefined && field.toLowerCase() === wanted;
    });
    if (found) return 'present';
    const byName = await deps.exec('schtasks', ['/Query', '/TN', name]);
    return byName.code === 0 ? 'present' : 'absent';
  } catch {
    return 'unknown';
  }
}

/** Deletes the task `name`; `removed` when `schtasks /Delete` exited 0, else its output as the reason (a missing task
 * answers `removed: false` too: schtasks cannot tell it from a refused one). Never throws. */
export async function unregisterWindows(deps: SchedulerDeps, name: string): Promise<UnregisterResult> {
  // Deletes the task whether it is enabled or was disabled outside the CLI.
  const deleted = await attempt(deps, 'schtasks', ['/Delete', '/F', '/TN', name]);
  return deleted.ok ? { removed: true } : { removed: false, reason: deleted.reason, command: 'schtasks' };
}

/** The bound of a `schtasks` query, and of the whole search of the sync jobs: what hangs rejects instead of holding it. */
export const SEARCH_TIMEOUT_MS = 30_000;

/** A `schtasks` query bounded to `timeoutMs`, its stdin closed. */
function boundedQuery(timeoutMs: number): { timeout: number; closeStdin: boolean; killGraceMs: number } {
  return { timeout: Math.max(1, timeoutMs), closeStdin: true, killGraceMs: 500 };
}

/** The XML of the task of this name, `null` when the query fails; rejects when it times out after `timeoutMs`. */
export async function windowsTaskXml(deps: SchedulerDeps, name: string, timeoutMs = SEARCH_TIMEOUT_MS): Promise<string | null> {
  const result = await deps.exec('schtasks', ['/Query', '/TN', name, '/XML'], boundedQuery(timeoutMs));
  return result.code === 0 ? result.stdout : null;
}

/** The names of the user's top-level tasks; rejects when the listing times out after `timeoutMs`. */
export async function windowsJobNames(deps: SchedulerDeps, timeoutMs: number): Promise<string[]> {
  const result = await deps.exec('schtasks', ['/Query', '/FO', 'CSV', '/NH'], boundedQuery(timeoutMs));
  if (result.code !== 0) return [];
  return result.stdout.split(/\r?\n/).flatMap((line) => {
    const field = SCHTASKS_FIRST_FIELD.exec(line.trim())?.[1]?.replace(/""/g, '"');
    if (field === undefined || !field.startsWith('\\')) return [];
    const taskName = field.slice(1);
    return taskName.includes('\\') ? [] : [taskName];
  });
}
