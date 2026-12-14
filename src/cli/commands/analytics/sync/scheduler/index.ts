/**
 * Thin register/unregister/query wiring around the pure generators in `./generators.ts`.
 *
 * Talks to the OS scheduler (`launchctl`, `systemctl --user` + `loginctl`, `schtasks`) through
 * an injected `exec` and a minimal async `fs` surface, so tests run against fakes and never
 * touch the real home directory or a real scheduler. Nothing here reads `process.platform`,
 * `os.homedir()`, `process.getuid()` or `os.userInfo()` directly — all of it comes through
 * `SchedulerDeps`, which the caller (install/status/uninstall, tasks 5-6) wires to the real
 * values.
 */

import { dirname, join } from 'path';
import { homedir as osHomedir, tmpdir, userInfo } from 'os';
import { access, mkdir, readdir, readFile, rm, writeFile } from 'fs/promises';

import { exec as realExec } from '@/utils/exec.js';
import { SyncSchedulerRegisterError, SyncSchedulerUnsupportedError } from '@/utils/errors.js';
import { getCodemiePath } from '@/utils/paths.js';

import {
  defaultSchedulerName,
  launchdPlist,
  sameSchedulerName,
  systemdUnits,
  type JobCommand
} from './generators.js';
import { attempt, commandOutput, succeeded } from './exec.js';
import {
  existsWindows,
  queryWindows,
  registerWindows,
  unregisterWindows
} from './windows.js';
import { commandOf, darwinPlistPath, linuxServicePath, linuxUnitDir } from './search.js';

export {
  assertNameSupportedOnPlatform,
  defaultSchedulerName,
  resolveJobCommand,
  sameSchedulerName,
  validateSchedulerName
} from './generators.js';
export { isOfThisHome, ownedKeptNames } from './ownership.js';
export { findSyncJobs, type FoundSyncJob } from './search.js';

/** Settings shape the name resolver needs (a subset of `SyncSettings`). */
export interface SchedulerNameSettings {
  taskName?: string;
}

/** Scheduler job name for the saved settings: the saved full name, or the platform default. */
export function resolveSchedulerName(settings: SchedulerNameSettings, platform: NodeJS.Platform): string {
  return settings.taskName ?? defaultSchedulerName(platform);
}

/** The job names install examines, de-duplicated by {@link sameSchedulerName}: the chosen
 * name, the saved names, then the platform default. */
export function candidateNames(chosen: string, saved: string[], platform: NodeJS.Platform): string[] {
  const names: string[] = [];
  for (const name of [chosen, ...saved, defaultSchedulerName(platform)]) {
    if (!names.some((known) => sameSchedulerName(known, name, platform))) names.push(name);
  }
  return names;
}
export type { JobCommand } from './generators.js';

/** The minimal async fs surface the scheduler needs — a builder's choice, kept small so
 * tests can fake it without touching the real filesystem. */
export interface SchedulerFs {
  mkdir(path: string, options: { recursive: boolean }): Promise<unknown>;
  writeFile(path: string, data: string | Buffer, options?: { encoding?: BufferEncoding }): Promise<void>;
  rm(path: string, options?: { force?: boolean }): Promise<void>;
  /** Whether `path` exists (any file type). */
  exists(path: string): Promise<boolean>;
  /** The text of the file at `path`, read as UTF-8. */
  readFile(path: string): Promise<string>;
  /** Read `path` as raw bytes, for a copy that must be written back unchanged. */
  readFileBytes(path: string): Promise<Buffer>;
  /** The names of the entries of the folder at `path`. */
  readdir(path: string): Promise<string[]>;
}

export interface SchedulerDeps {
  platform: NodeJS.Platform;
  exec: typeof realExec;
  homedir(): string;
  /** Numeric UID, used for the darwin `gui/<uid>/<label>` launchd domain target. */
  uid(): number;
  /** OS username, used for `loginctl enable-linger <user>` — injected rather than read from
   * `$USER`/`os.userInfo()` directly here, so tests control it. */
  username(): string;
  /** Waits `ms` — injected so tests do not actually wait on the launchd bootstrap retry. */
  sleep(ms: number): Promise<void>;
  fs: SchedulerFs;
}

export interface RegisterResult {
  /** Set (never thrown) when Linux `loginctl enable-linger` fails — the job is still
   * registered; the caller surfaces this as a warning. */
  lingerWarning?: string;
  /** Set (never thrown) when a variable of the command is left out of the Windows task — the
   * job is still registered, without it; the caller surfaces this as a warning. */
  envWarning?: string;
}

export type JobState = 'enabled' | 'disabled';

/** Whether a scheduler task with a name exists, enabled or not. `unknown` means the check
 * itself failed, so the task may or may not be there. */
export type TaskPresence = 'present' | 'absent' | 'unknown';

/** A job's definition files as found on disk, kept so a failed install can put the job back. */
export interface SavedJobDefinition {
  /** darwin plist, or linux service and timer; empty on win32. Raw bytes, so a file that is not
   * UTF-8 text (a binary plist) is written back unchanged. */
  files: Array<{ path: string; content: Buffer }>;
  /** Whether the job was enabled when saved. On win32 the task XML carries its own state. */
  enabled: boolean;
  /** win32 only: the task XML as `Export-ScheduledTask` returned it, encoded as UTF-16 LE with a
   * BOM — the encoding `schtasks /Create /XML` imports without loss. */
  windowsTaskXml?: Buffer;
}

/** What `unregister()` did. */
export interface UnregisterResult {
  /** `true` when anything was actually present (a loaded/registered job or its files) and is gone; `false` when there
   * was nothing to remove or the OS refused to remove the job and it is still there. */
  removed: boolean;
  /** Why the removal failed, as the OS said it, when `removed` is false and a removal call failed. */
  reason?: string;
  /** The program whose call failed, when `reason` is its output; absent when `reason` is a file's error. */
  command?: string;
}

export interface Scheduler {
  preflight(): Promise<void>;
  register(cmd: JobCommand, at: string): Promise<RegisterResult>;
  unregister(): Promise<UnregisterResult>;
  query(): Promise<JobState>;
  /** Whether a task with this name exists (enabled or disabled); errors yield `unknown`. */
  exists(): Promise<TaskPresence>;
  /** The command the registered job of this name runs; `null` when there is none, it cannot be read
   * or does not parse. Never throws. */
  command(): Promise<JobCommand | null>;
  /** A copy of the job's definition (darwin plist, linux service and timer, win32 task XML), or
   * `null` when it cannot be read. Never throws. */
  saveDefinition(): Promise<SavedJobDefinition | null>;
  /** Writes a saved definition back and enables the job again when it was enabled (win32:
   * imports the saved task XML). Throws when the platform rejects it. */
  restoreDefinition(saved: SavedJobDefinition): Promise<void>;
}

const SUPPORTED_PLATFORMS: readonly NodeJS.Platform[] = ['darwin', 'linux', 'win32'];

function darwinDomainTarget(deps: SchedulerDeps, name: string): string {
  return `gui/${deps.uid()}/${name}`;
}

function linuxTimerUnit(name: string): string {
  return `${name}.timer`;
}

function linuxTimerPath(deps: SchedulerDeps, name: string): string {
  return join(linuxUnitDir(deps), linuxTimerUnit(name));
}

/** Temp file a win32 restore imports the saved task XML from. Not the file `register` uses, so
 * a registration and a restore never share one. */
function windowsRestoreXmlPath(): string {
  return join(tmpdir(), 'codemie-analytics-sync-task-restore.xml');
}

function errorDetail(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Remove `path` (no `force`, so a missing file rejects): `removed`, `absent` when it did not exist, or `failed` with
 * the error that kept it. */
async function removeFile(deps: SchedulerDeps, path: string): Promise<'removed' | 'absent' | { failed: unknown }> {
  try {
    await deps.fs.rm(path);
    return 'removed';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : { failed: err };
  }
}

function unsupported(platform: NodeJS.Platform): SyncSchedulerUnsupportedError {
  return new SyncSchedulerUnsupportedError(
    `codemie analytics sync install is not supported on platform "${platform}".`
  );
}

async function preflight(deps: SchedulerDeps): Promise<void> {
  if (!SUPPORTED_PLATFORMS.includes(deps.platform)) {
    throw unsupported(deps.platform);
  }
  if (deps.platform !== 'linux') {
    return;
  }

  try {
    const result = await deps.exec('systemctl', ['--user', 'show-environment']);
    if (result.code !== 0) {
      throw new Error(commandOutput(result) || `exit code ${result.code}`);
    }
  } catch (err) {
    throw new SyncSchedulerUnsupportedError(
      `systemd --user is not reachable: ${errorDetail(err)}. ` +
        'This usually means the session has no user D-Bus/systemd (e.g. a non-interactive SSH session).'
    );
  }
}

/** Delay before retrying `launchctl bootstrap`: `bootout` finishes asynchronously, and an
 * immediate bootstrap of the same label can fail with "5: Input/output error". */
const BOOTSTRAP_RETRY_DELAY_MS = 1000;

/** `launchctl bootstrap` of `plistPath`, retried once after {@link BOOTSTRAP_RETRY_DELAY_MS}.
 * Throws `SyncSchedulerRegisterError` when both attempts fail. */
async function bootstrapDarwin(deps: SchedulerDeps, plistPath: string): Promise<void> {
  const bootstrapArgs = ['bootstrap', `gui/${deps.uid()}`, plistPath];
  let bootstrap = await deps.exec('launchctl', bootstrapArgs);
  if (bootstrap.code !== 0) {
    await deps.sleep(BOOTSTRAP_RETRY_DELAY_MS);
    bootstrap = await deps.exec('launchctl', bootstrapArgs);
  }
  if (bootstrap.code !== 0) {
    const output = commandOutput(bootstrap);
    throw new SyncSchedulerRegisterError(`launchctl bootstrap failed: ${output}`, output);
  }
}

async function registerDarwin(deps: SchedulerDeps, name: string, cmd: JobCommand, at: string): Promise<RegisterResult> {
  const plistPath = darwinPlistPath(deps, name);
  // launchd opens StandardOutPath itself and fails silently when its directory is missing.
  const launchdLogPath = getCodemiePath('logs', 'analytics-sync.launchd.log');
  await deps.fs.mkdir(dirname(launchdLogPath), { recursive: true });
  await deps.fs.mkdir(dirname(plistPath), { recursive: true });
  await deps.fs.writeFile(plistPath, launchdPlist(cmd, at, launchdLogPath, name), { encoding: 'utf-8' });

  // Tolerates "not loaded" (and any other failure) — a prior job may not exist.
  await deps.exec('launchctl', ['bootout', darwinDomainTarget(deps, name)]).catch(() => undefined);
  await bootstrapDarwin(deps, plistPath);

  return {};
}

async function enableLinger(deps: SchedulerDeps): Promise<RegisterResult> {
  try {
    const linger = await deps.exec('loginctl', ['enable-linger', deps.username()]);
    return linger.code === 0 ? {} : { lingerWarning: `loginctl enable-linger failed: ${commandOutput(linger)}` };
  } catch (err) {
    return { lingerWarning: `loginctl enable-linger failed: ${errorDetail(err)}` };
  }
}

async function registerLinux(deps: SchedulerDeps, name: string, cmd: JobCommand, at: string): Promise<RegisterResult> {
  await deps.fs.mkdir(linuxUnitDir(deps), { recursive: true });
  const { service, timer } = systemdUnits(cmd, at);
  await deps.fs.writeFile(linuxServicePath(deps, name), service, { encoding: 'utf-8' });
  await deps.fs.writeFile(linuxTimerPath(deps, name), timer, { encoding: 'utf-8' });

  const daemonReload = await deps.exec('systemctl', ['--user', 'daemon-reload']);
  if (daemonReload.code !== 0) {
    const output = commandOutput(daemonReload);
    throw new SyncSchedulerRegisterError(`systemctl --user daemon-reload failed: ${output}`, output);
  }

  const enableNow = await deps.exec('systemctl', ['--user', 'enable', '--now', linuxTimerUnit(name)]);
  if (enableNow.code !== 0) {
    const output = commandOutput(enableNow);
    throw new SyncSchedulerRegisterError(`systemctl --user enable --now failed: ${output}`, output);
  }

  return enableLinger(deps);
}

async function register(deps: SchedulerDeps, name: string, cmd: JobCommand, at: string): Promise<RegisterResult> {
  switch (deps.platform) {
    case 'darwin':
      return registerDarwin(deps, name, cmd, at);
    case 'linux':
      return registerLinux(deps, name, cmd, at);
    case 'win32':
      return registerWindows(deps, name, cmd, at);
    default:
      throw unsupported(deps.platform);
  }
}

async function queryDarwin(deps: SchedulerDeps, name: string): Promise<JobState> {
  return (await succeeded(deps, 'launchctl', ['print', darwinDomainTarget(deps, name)])) ? 'enabled' : 'disabled';
}

async function queryLinux(deps: SchedulerDeps, name: string): Promise<JobState> {
  try {
    const result = await deps.exec('systemctl', ['--user', 'is-enabled', linuxTimerUnit(name)]);
    return result.stdout.trim() === 'enabled' ? 'enabled' : 'disabled';
  } catch {
    return 'disabled';
  }
}

async function query(deps: SchedulerDeps, name: string): Promise<JobState> {
  switch (deps.platform) {
    case 'darwin':
      return queryDarwin(deps, name);
    case 'linux':
      return queryLinux(deps, name);
    case 'win32':
      return queryWindows(deps, name);
    default:
      return 'disabled';
  }
}

/** systemd states `is-enabled` prints for a unit file that exists, enabled or not. */
const SYSTEMD_KNOWN_STATES = new Set([
  'enabled', 'enabled-runtime', 'linked', 'linked-runtime', 'alias', 'masked', 'masked-runtime',
  'static', 'indirect', 'disabled', 'generated', 'transient', 'bad'
]);

async function existsDarwin(deps: SchedulerDeps, name: string): Promise<TaskPresence> {
  try {
    if ((await deps.exec('launchctl', ['print', darwinDomainTarget(deps, name)])).code === 0) {
      return 'present';
    }
    return (await deps.fs.exists(darwinPlistPath(deps, name))) ? 'present' : 'absent';
  } catch {
    return 'unknown';
  }
}

async function existsLinux(deps: SchedulerDeps, name: string): Promise<TaskPresence> {
  try {
    if ((await deps.fs.exists(linuxServicePath(deps, name))) || (await deps.fs.exists(linuxTimerPath(deps, name)))) {
      return 'present';
    }
    const result = await deps.exec('systemctl', ['--user', 'is-enabled', linuxTimerUnit(name)]);
    if (result.code === 0 || SYSTEMD_KNOWN_STATES.has(result.stdout.trim())) {
      return 'present';
    }
    if (!/no such file|not found|does not exist/i.test(commandOutput(result))) return 'unknown';
    // A timer with no unit file can still be running.
    return (await succeeded(deps, 'systemctl', ['--user', 'is-active', linuxTimerUnit(name)])) ? 'present' : 'absent';
  } catch {
    return 'unknown';
  }
}

async function exists(deps: SchedulerDeps, name: string): Promise<TaskPresence> {
  switch (deps.platform) {
    case 'darwin':
      return existsDarwin(deps, name);
    case 'linux':
      return existsLinux(deps, name);
    case 'win32':
      return existsWindows(deps, name);
    default:
      return 'unknown';
  }
}

async function unregisterDarwin(deps: SchedulerDeps, name: string): Promise<UnregisterResult> {
  const target = darwinDomainTarget(deps, name);
  const bootout = await attempt(deps, 'launchctl', ['bootout', target]);
  const plist = await removeFile(deps, darwinPlistPath(deps, name));
  // A plist that stays loads the job again at the next login, whatever the bootout did.
  if (typeof plist === 'object') return { removed: false, reason: errorDetail(plist.failed) };
  if (bootout.ok) return { removed: true };
  const refused: UnregisterResult = { removed: false, reason: bootout.reason, command: 'launchctl' };
  if (plist === 'absent') return refused;
  // A job launchd refused to boot out is not removed: with its plist gone it still runs until logout.
  // launchctl can answer a bootout it has started with "36: Operation now in progress", so a job that is still
  // there is asked for once more.
  const loaded = (): Promise<boolean> => succeeded(deps, 'launchctl', ['print', target]);
  if (!(await loaded())) return { removed: true };
  await deps.sleep(BOOTSTRAP_RETRY_DELAY_MS);
  return (await loaded()) ? refused : { removed: true };
}

/** Whether `is-active` answers the timer stopped: inactive, failed or an unknown unit (exit 3 or 4, or that word).
 * Any other failure, a missing user bus among them, is no answer. */
async function timerStopped(deps: SchedulerDeps, name: string): Promise<boolean> {
  try {
    const result = await deps.exec('systemctl', ['--user', 'is-active', linuxTimerUnit(name)]);
    return result.code === 3 || result.code === 4 || ['inactive', 'failed', 'unknown'].includes(result.stdout.trim());
  } catch {
    return false;
  }
}

async function unregisterLinux(deps: SchedulerDeps, name: string): Promise<UnregisterResult> {
  // Disable whatever state the timer is in (enabled, or disabled outside the CLI).
  const disable = await attempt(deps, 'systemctl', ['--user', 'disable', '--now', linuxTimerUnit(name)]);
  // A timer with no unit file can still run: `disable` refuses it, `stop` does not.
  const stop = disable.ok ? undefined : await attempt(deps, 'systemctl', ['--user', 'stop', linuxTimerUnit(name)]);
  const serviceRemoved = (await removeFile(deps, linuxServicePath(deps, name))) === 'removed';
  const timerRemoved = (await removeFile(deps, linuxTimerPath(deps, name))) === 'removed';
  if (serviceRemoved || timerRemoved) {
    await succeeded(deps, 'systemctl', ['--user', 'daemon-reload']);
  }
  if (disable.ok) return { removed: true };
  // A timer systemd refused to stop is not removed: with its units gone it still runs until the user's systemd stops.
  if ((stop?.ok || serviceRemoved || timerRemoved) && (await timerStopped(deps, name))) return { removed: true };
  const reason = stop !== undefined && !stop.ok ? stop.reason : disable.reason;
  return { removed: false, reason, command: 'systemctl' };
}

/** Remove the job regardless of its enabled state; see {@link UnregisterResult}. */
async function unregister(deps: SchedulerDeps, name: string): Promise<UnregisterResult> {
  switch (deps.platform) {
    case 'darwin':
      return unregisterDarwin(deps, name);
    case 'linux':
      return unregisterLinux(deps, name);
    case 'win32':
      return unregisterWindows(deps, name);
    default:
      return { removed: false };
  }
}

const UTF16LE_BOM = Buffer.from([0xff, 0xfe]);

/** Characters PowerShell's task cmdlets may read as a wildcard pattern in `-TaskName`. */
const POWERSHELL_WILDCARD = /[*?[\]`]/;

/** The variable that carries the task name into the export script, so the name never becomes
 * script text: PowerShell ends a quoted literal at a curly quote (U+2018-U+201B) as well. */
const POWERSHELL_TASK_NAME_VAR = 'CODEMIE_TASK_NAME';

/** How long the PowerShell export may take before the task counts as not saveable. */
const POWERSHELL_EXPORT_TIMEOUT_MS = 30_000;

/**
 * The root-folder task's XML as UTF-16 LE with a BOM, or `null` when it cannot be exported.
 *
 * Exported through PowerShell (`Export-ScheduledTask`) and carried over the pipe as base64 of
 * its UTF-16 text, not read from `schtasks /Query /XML`: schtasks writes to a pipe in the
 * console's OEM code page, so a character outside that code page is lost, and
 * `schtasks /Create /XML` reads those bytes back in a different code page. Measured on English
 * Windows with code page 437: "é" was written as 0x82 and imported as U+201A. The base64 text is
 * ASCII, so no code page touches it.
 *
 * A name PowerShell could read as a wildcard pattern is not exported: it might match another
 * task, and restoring that task's XML under this name would be worse than restoring nothing.
 */
async function saveWindowsDefinition(deps: SchedulerDeps, name: string): Promise<SavedJobDefinition | null> {
  if (POWERSHELL_WILDCARD.test(name)) {
    return null;
  }
  const script =
    "$ErrorActionPreference = 'Stop'; " +
    '[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes(' +
    `[string](Export-ScheduledTask -TaskName $env:${POWERSHELL_TASK_NAME_VAR} -TaskPath '\\')))`;
  try {
    const result = await deps.exec('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeout: POWERSHELL_EXPORT_TIMEOUT_MS,
      env: { [POWERSHELL_TASK_NAME_VAR]: name }
    });
    const base64 = result.stdout.trim();
    if (result.code !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
      return null;
    }
    const xml = Buffer.from(base64, 'base64');
    if (!xml.toString('utf16le').includes('<Task')) {
      return null;
    }
    return { files: [], enabled: true, windowsTaskXml: Buffer.concat([UTF16LE_BOM, xml]) };
  } catch {
    return null;
  }
}

async function restoreWindowsDefinition(deps: SchedulerDeps, name: string, xml: Buffer): Promise<void> {
  const xmlPath = windowsRestoreXmlPath();
  await deps.fs.writeFile(xmlPath, xml);
  try {
    const create = await deps.exec('schtasks', ['/Create', '/XML', xmlPath, '/TN', name, '/F']);
    if (create.code !== 0) {
      const output = commandOutput(create);
      throw new SyncSchedulerRegisterError(`schtasks /Create failed: ${output}`, output);
    }
  } finally {
    await deps.fs.rm(xmlPath, { force: true }).catch(() => undefined);
  }
}

async function saveDefinition(deps: SchedulerDeps, name: string): Promise<SavedJobDefinition | null> {
  let paths: string[];
  switch (deps.platform) {
    case 'darwin':
      paths = [darwinPlistPath(deps, name)];
      break;
    case 'linux':
      paths = [linuxServicePath(deps, name), linuxTimerPath(deps, name)];
      break;
    case 'win32':
      return saveWindowsDefinition(deps, name);
    default:
      return null;
  }
  try {
    const files: SavedJobDefinition['files'] = [];
    for (const path of paths) {
      files.push({ path, content: await deps.fs.readFileBytes(path) });
    }
    return { files, enabled: (await query(deps, name)) === 'enabled' };
  } catch {
    return null;
  }
}

async function restoreDefinition(deps: SchedulerDeps, name: string, saved: SavedJobDefinition): Promise<void> {
  if (deps.platform === 'win32') {
    if (!saved.windowsTaskXml) {
      throw new SyncSchedulerRegisterError('no saved task XML to import', '');
    }
    return restoreWindowsDefinition(deps, name, saved.windowsTaskXml);
  }

  for (const file of saved.files) {
    await deps.fs.mkdir(dirname(file.path), { recursive: true });
    await deps.fs.writeFile(file.path, file.content);
  }

  if (deps.platform === 'darwin') {
    await deps.exec('launchctl', ['bootout', darwinDomainTarget(deps, name)]).catch(() => undefined);
    if (saved.enabled) {
      // A rollback has just booted this label out, so the retry matters here as in `register`.
      await bootstrapDarwin(deps, saved.files[0].path);
    }
    return;
  }

  const daemonReload = await deps.exec('systemctl', ['--user', 'daemon-reload']);
  if (daemonReload.code !== 0) {
    const output = commandOutput(daemonReload);
    throw new SyncSchedulerRegisterError(`systemctl --user daemon-reload failed: ${output}`, output);
  }
  if (saved.enabled) {
    const enableNow = await deps.exec('systemctl', ['--user', 'enable', '--now', linuxTimerUnit(name)]);
    if (enableNow.code !== 0) {
      const output = commandOutput(enableNow);
      throw new SyncSchedulerRegisterError(`systemctl --user enable --now failed: ${output}`, output);
    }
  }
}

/** The command a person runs by hand to remove the task `name` on `platform`. */
export function manualRemoveCommand(name: string, platform: NodeJS.Platform): string {
  switch (platform) {
    case 'win32':
      return `schtasks /Delete /TN "${name}" /F`;
    case 'darwin':
      return `launchctl bootout gui/$(id -u)/${name} && rm ~/Library/LaunchAgents/${name}.plist`;
    default:
      return (
        `systemctl --user disable --now ${name}.timer && ` +
        `rm ~/.config/systemd/user/${name}.service ~/.config/systemd/user/${name}.timer`
      );
  }
}

export function createScheduler(deps: SchedulerDeps, name: string): Scheduler {
  return {
    preflight: () => preflight(deps),
    register: (cmd: JobCommand, at: string) => register(deps, name, cmd, at),
    unregister: () => unregister(deps, name),
    query: () => query(deps, name),
    exists: () => exists(deps, name),
    command: () => commandOf(deps, name),
    saveDefinition: () => saveDefinition(deps, name),
    restoreDefinition: (saved: SavedJobDefinition) => restoreDefinition(deps, name, saved)
  };
}

/**
 * Real {@link SchedulerDeps} wired to the actual process/OS — `process.platform`, the real
 * `exec`, `os.homedir()`, a `process.getuid` fallback (absent on Windows, hence `?? 0` — the
 * value is unused there since only the darwin branch reads `uid()`), `os.userInfo().username`
 * and `fs/promises`. Used by `install`/`status`/`uninstall`'s real-deps factories; tests
 * inject their own fakes instead.
 */
export function createRealSchedulerDeps(): SchedulerDeps {
  return {
    platform: process.platform,
    exec: realExec,
    homedir: () => osHomedir(),
    uid: () => process.getuid?.() ?? 0,
    username: () => userInfo().username,
    sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    fs: {
      mkdir,
      writeFile,
      rm,
      exists: async (path: string) => {
        try {
          await access(path);
          return true;
        } catch {
          return false;
        }
      },
      readFile: (path: string) => readFile(path, 'utf-8'),
      readFileBytes: (path: string) => readFile(path),
      readdir: (path: string) => readdir(path)
    }
  };
}
