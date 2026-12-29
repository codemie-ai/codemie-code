/**
 * Claude Code's own settings files: where each layer lives on this platform and how one layer, the managed
 * `managed-settings.d` drop-ins and the macOS managed plist are read. Shared by every plugin that needs
 * Claude's settings (analytics evidence, the cloud-provider settings check); it reads only and never writes.
 */
import { access, readFile, readdir } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join, posix } from 'node:path';
import { resolveHomeDir } from '@/utils/paths.js';
import { exec } from '@/utils/exec.js';
import { CodeMieError } from '@/utils/errors.js';

/**
 * Enterprise managed settings, highest precedence; only the file Claude Code reads on this platform. Claude Code
 * itself uses these fixed folders: on Windows always `C:\Program Files\ClaudeCode` (not `%ProgramFiles%`, and
 * no longer `C:\ProgramData\ClaudeCode`), so a policy placed anywhere else does not apply to it either.
 */
export function managedSettingsPaths(platform: NodeJS.Platform = process.platform): string[] {
  if (platform === 'win32') return ['C:/Program Files/ClaudeCode/managed-settings.json'];
  if (platform === 'darwin') return ['/Library/Application Support/ClaudeCode/managed-settings.json'];
  return ['/etc/claude-code/managed-settings.json'];
}

/** Settings layers, lowest to highest precedence (later wins): user, project, local, managed. */
export function settingsLayerPaths(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): string[] {
  const projectDir = env.CLAUDE_PROJECT_DIR?.trim() || cwd;
  const userDir = env.CLAUDE_CONFIG_DIR?.trim() || resolveHomeDir('.claude');
  return [
    join(userDir, 'settings.json'),
    join(projectDir, '.claude', 'settings.json'),
    join(projectDir, '.claude', 'settings.local.json'),
    ...managedSettingsPaths(platform),
  ];
}

export type SettingsLayerState = 'absent' | 'malformed' | 'unreadable' | 'ok';

export interface SettingsLayerResult {
  path: string;
  /** absent: no file; malformed: not valid JSON, or a root that is not an object; unreadable: I/O error; ok: parsed. */
  state: SettingsLayerState;
  /** Set only when `state` is 'ok'. */
  parsed?: Record<string, unknown>;
}

/** A JSON value Claude Code accepts as a settings object: a plain object, not null or an array. */
function isSettingsObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/** Reads one of Claude Code's own JSON settings files (strict JSON; the VS Code file is JSONC and is read elsewhere). */
export async function readSettingsLayer(file: string): Promise<SettingsLayerResult> {
  let raw: string;
  try {
    raw = await readFile(file, 'utf-8');
  } catch (err) {
    return { path: file, state: isMissing(err) ? 'absent' : 'unreadable' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { path: file, state: 'malformed' };
  }
  if (!isSettingsObject(parsed)) {
    // Valid JSON that is not a settings object holds no settings at all: as malformed as broken JSON.
    return { path: file, state: 'malformed' };
  }
  return { path: file, state: 'ok', parsed };
}

/**
 * The `env` of settings layers already read, merged lowest precedence first (a later layer wins on a name). A layer
 * counts only when its state is 'ok' with an `env` object; a string, number or boolean value contributes as its
 * string, any other value nothing.
 */
export function settingsEnv(layers: SettingsLayerResult[]): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const layer of layers) {
    const env = layer.state === 'ok' ? layer.parsed?.env : undefined;
    if (!isSettingsObject(env)) continue;
    for (const [name, value] of Object.entries(env)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        merged[name] = String(value);
      }
    }
  }
  return merged;
}

/** `settingsEnv` of `files`, read one after another in the order given, lowest precedence first. Never rejects. */
export async function readSettingsEnv(files: string[]): Promise<Record<string, string>> {
  const layers: SettingsLayerResult[] = [];
  for (const file of files) layers.push(await readSettingsLayer(file));
  return settingsEnv(layers);
}

/** `managed-settings.d` directories, one beside each managed-settings.json of the platform. */
export function managedDropInDirs(platform: NodeJS.Platform): string[] {
  return managedSettingsPaths(platform).map((file) => `${posix.dirname(file)}/managed-settings.d`);
}

/**
 * Managed drop-in files (`managed-settings.d/*.json`), each directory in name order. A missing directory yields
 * nothing; a directory that exists but cannot be listed yields one 'unreadable' result for the directory itself.
 * `dropInDirs` replaces the platform default (tests inject a tmp dir).
 */
export async function readManagedDropIns(
  platform: NodeJS.Platform = process.platform,
  dropInDirs: string[] = managedDropInDirs(platform)
): Promise<SettingsLayerResult[]> {
  const results: SettingsLayerResult[] = [];
  for (const dir of dropInDirs) {
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (err) {
      if (!isMissing(err)) results.push({ path: dir, state: 'unreadable' });
      continue;
    }
    // Same selection as Claude Code: `.json` files, hidden files (a leading dot) left out, in name order.
    const files = names.filter((n) => n.endsWith('.json') && !n.startsWith('.')).sort();
    for (const name of files) results.push(await readSettingsLayer(join(dir, name)));
  }
  return results;
}

/** Result of one external command; a runner rejects when the command cannot start or is killed. */
export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (command: string, args: string[]) => Promise<CommandResult>;

/** Upper bound for one managed-source query; a timeout reads as "cannot tell". */
export const MANAGED_QUERY_TIMEOUT_MS = 2500;

/** Default runner: the shared exec helper with the managed-query timeout. */
export const defaultCommandRunner: CommandRunner = (command, args) =>
  exec(command, args, { timeout: MANAGED_QUERY_TIMEOUT_MS });

export interface ManagedReaderOptions {
  timeoutMs?: number;
}

/** macOS managed-preferences domain Claude Code reads its MDM policy from. */
export const MANAGED_PLIST_DOMAIN = 'com.anthropic.claudecode';

/** macOS managed-preferences plist for the `com.anthropic.claudecode` domain (device-level scope). */
export const MANAGED_PLIST_PATH = `/Library/Managed Preferences/${MANAGED_PLIST_DOMAIN}.plist`;

/** Called by its full path, as Claude Code does, so a `plutil` earlier on PATH is never run. */
export const PLUTIL_PATH = '/usr/bin/plutil';

/** The login name, or '' when the OS cannot tell (Claude Code then reads the device-level plist only). */
function currentUsername(): string {
  try {
    return userInfo().username;
  } catch {
    return '';
  }
}

/**
 * The macOS managed plists Claude Code reads, in its order: the per-user plist
 * (`/Library/Managed Preferences/<user>/com.anthropic.claudecode.plist`), then the device-level one. A name that
 * cannot be a single folder name leaves the per-user plist out.
 */
export function managedPlistPaths(username: string = currentUsername()): string[] {
  const usable = username !== '' && username !== '.' && username !== '..' && !/[/\\\0]/.test(username);
  return [...(usable ? [`/Library/Managed Preferences/${username}/${MANAGED_PLIST_DOMAIN}.plist`] : []), MANAGED_PLIST_PATH];
}

/** A managed-source query (for example `plutil`) did not answer in time; the source reads as "cannot tell". */
export class ManagedQueryTimeoutError extends CodeMieError {
  constructor(command: string, timeoutMs: number) {
    super(`${command} timed out after ${timeoutMs}ms`);
    this.name = 'ManagedQueryTimeoutError';
  }
}

async function runWithTimeout(run: CommandRunner, command: string, args: string[], timeoutMs: number): Promise<CommandResult> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ManagedQueryTimeoutError(command, timeoutMs)), timeoutMs);
  });
  try {
    return await Promise.race([run(command, args), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parseSettingsObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isSettingsObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

async function defaultExists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * macOS managed plist. A missing file is "no policy" (absent, plutil never runs); an existing file that plutil
 * cannot run on, times out on, or whose output is not a JSON object is 'unreadable' (cannot tell).
 */
export async function readManagedPlist(
  run: CommandRunner,
  exists: (file: string) => boolean | Promise<boolean> = defaultExists,
  options: ManagedReaderOptions & { file?: string } = {}
): Promise<SettingsLayerResult> {
  const file = options.file ?? MANAGED_PLIST_PATH;
  try {
    if (!(await exists(file))) return { path: file, state: 'absent' };
    const result = await runWithTimeout(
      run,
      PLUTIL_PATH,
      ['-convert', 'json', '-o', '-', '--', file],
      options.timeoutMs ?? MANAGED_QUERY_TIMEOUT_MS
    );
    if (result.code !== 0) return { path: file, state: 'unreadable' };
    const parsed = parseSettingsObject(result.stdout);
    return parsed ? { path: file, state: 'ok', parsed } : { path: file, state: 'unreadable' };
  } catch {
    return { path: file, state: 'unreadable' };
  }
}

/**
 * Every macOS managed plist Claude Code reads (`managedPlistPaths`), in its order, one result each and read in
 * parallel. `files` replaces the default list (tests inject tmp paths).
 */
export async function readManagedPlists(
  run: CommandRunner,
  exists: (file: string) => boolean | Promise<boolean> = defaultExists,
  options: ManagedReaderOptions & { files?: string[] } = {}
): Promise<SettingsLayerResult[]> {
  const files = options.files ?? managedPlistPaths();
  return Promise.all(files.map((file) => readManagedPlist(run, exists, { file, timeoutMs: options.timeoutMs })));
}

/** Top-level plist keys that say how to read the policy and are no policy themselves. */
const PLIST_META_KEYS = new Set(['managedSourcesBehavior', 'wslInheritsWindowsSettings']);

/** The OTLP exporter variables Claude Code takes from one managed source only. */
const EXPORTER_FAMILY_PREFIXES = ['OTEL_EXPORTER_OTLP_', 'ANT_OTEL_EXPORTER_OTLP_'];
const EXPORTER_FAMILY_NAMES = new Set([
  'OTEL_LOG_RAW_API_BODIES',
  'OTEL_LOG_USER_PROMPTS',
  'OTEL_LOG_ASSISTANT_RESPONSES',
  'OTEL_LOG_TOOL_CONTENT',
  'OTEL_LOG_TOOL_DETAILS',
  'OTEL_LOG_MANAGED_SETTINGS',
  'OTEL_LOGS_EXPORTER',
  'ENABLE_BETA_TRACING_DETAILED',
  'BETA_TRACING_ENDPOINT',
  'ANT_OTEL_LOGS_EXPORTER',
]);

interface ManagedSource {
  env: Record<string, string>;
  otelHeadersHelper: unknown;
}

/** The `env` of managed sources given highest first: a per-name union, the exporter family from one source. */
function composeManagedEnv(sources: ManagedSource[]): Record<string, string> {
  const composed: Record<string, string> = {};
  /** Upper-case name → the value of the source that owns it. */
  const owner = new Map<string, string>();
  let familyLocked = false;
  sources.forEach((source, index) => {
    const hasHelper = typeof source.otelHeadersHelper === 'string' && source.otelHeadersHelper.trim() !== '';
    const ownedHere = new Set<string>();
    let setsFamily = false;
    for (const [name, value] of Object.entries(source.env)) {
      const key = name.toUpperCase();
      if (EXPORTER_FAMILY_NAMES.has(key) || EXPORTER_FAMILY_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        if (value.trim() === '') continue;
        setsFamily = true;
        if (familyLocked || (index > 0 && hasHelper)) continue;
      }
      const ownerValue = owner.get(key);
      if (ownerValue === undefined) {
        owner.set(key, value);
        ownedHere.add(key);
        composed[name] = value;
      } else if (ownedHere.has(key)) {
        // Another spelling of a name this source owns keeps its own value.
        composed[name] = value;
      } else if (!(name in composed)) {
        // A lower source's spelling of an owned name is kept, with the owner's value.
        composed[name] = ownerValue;
      }
    }
    if (setsFamily || hasHelper) familyLocked = true;
  });
  return composed;
}

/**
 * The `env` of Claude Code's managed tier, composed as Claude Code 2.1.281 composes it from two sources, highest
 * first. The plist source (macOS only) is one plist, the first that reads — the per-user managed plist, else the
 * device-level one — and only when it holds a policy key. The file source is the managed settings file merged with
 * the `managed-settings.d` drop-ins in name order, a later one winning. `env` is a union across the sources by
 * upper-case name, the higher source owning the value of a name it sets. The OTLP exporter variables come from one
 * source only: once a source sets one of them, or an `otelHeadersHelper`, the lower source's ones are dropped, and a
 * lower source with an `otelHeadersHelper` of its own contributes none. A source that is absent, malformed or
 * unreadable contributes nothing; never rejects. The server-managed settings and the Windows registry policy are not
 * read.
 */
export async function readManagedSettingsEnv(
  platform: NodeJS.Platform = process.platform,
  run: CommandRunner = defaultCommandRunner
): Promise<Record<string, string>> {
  const [files, dropIns, plists] = await Promise.all([
    Promise.all(managedSettingsPaths(platform).map(readSettingsLayer)),
    readManagedDropIns(platform),
    platform === 'darwin' ? readManagedPlists(run) : [],
  ]);
  const fileLayers = [...files, ...dropIns];
  const fileSettings: Record<string, unknown> = Object.assign({}, ...fileLayers.map((layer) => (layer.state === 'ok' ? layer.parsed : {})));
  const firstRead = plists.find((layer) => layer.state === 'ok');
  const plist = Object.keys(firstRead?.parsed ?? {}).some((key) => !PLIST_META_KEYS.has(key)) ? firstRead : undefined;
  return composeManagedEnv([
    ...(plist ? [{ env: settingsEnv([plist]), otelHeadersHelper: plist.parsed?.otelHeadersHelper }] : []),
    { env: settingsEnv(fileLayers), otelHeadersHelper: fileSettings.otelHeadersHelper },
  ]);
}
