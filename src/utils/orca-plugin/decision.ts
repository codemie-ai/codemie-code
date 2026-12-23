/**
 * Install/update decision for the bundled Orca plugin.
 * `decide` is a pure function over already-fetched data (plus real-path lookups);
 * `assess` fetches that data through an `OrcaRunner` and never throws.
 */
import { realpath } from 'fs/promises';
import { BUNDLED_PLUGIN_DIR } from './bundled.js';
import type { OrcaRunner } from './runner.js';
import { PLUGIN_KEY } from './state.js';

/** The registered plugin as `orca plugin list --json` reports it (`source.reference`, `source.contentHash`). */
export interface InstalledPlugin {
  reference?: string;
  contentHash?: string;
}

export type Decision =
  | { action: 'install' }
  | { action: 'up-to-date' }
  | { action: 'update' }
  /** Registered source is not the current bundled folder (other, stale or missing path): re-point with `install`. */
  | { action: 'take-over'; reference?: string };

export type Assessment =
  | { status: 'orca-missing' }
  | { status: 'failing'; detail: string }
  | { status: 'ok'; installed: InstalledPlugin | null; bundledHash?: string; needsApproval?: boolean; decision: Decision };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const str = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

/** Real path, or null when the path is missing or dangling. */
async function safeRealpath(path: string, resolver: (p: string) => Promise<string>): Promise<string | null> {
  try {
    return await resolver(path);
  } catch {
    return null;
  }
}

/**
 * Decide what to do. "Bundled source" means equal real paths; a missing, dangling or different path is a take-over.
 * An unknown bundled hash (`undefined`) counts as different.
 */
export async function decide(
  installed: InstalledPlugin | null,
  bundledHash: string | undefined,
  bundledDir: string = BUNDLED_PLUGIN_DIR,
  resolver: (p: string) => Promise<string> = realpath,
): Promise<Decision> {
  if (!installed) return { action: 'install' };
  const registered = installed.reference ? await safeRealpath(installed.reference, resolver) : null;
  const bundled = await safeRealpath(bundledDir, resolver);
  if (registered === null || bundled === null || registered !== bundled) {
    return { action: 'take-over', reference: installed.reference };
  }
  const same = bundledHash !== undefined && installed.contentHash !== undefined && installed.contentHash === bundledHash;
  return same ? { action: 'up-to-date' } : { action: 'update' };
}

/** Plugin entries from `list --json`: a bare array, `{plugins}` or `{result: {plugins} | [...]}`. */
function pluginEntries(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  if (!isRecord(parsed)) return [];
  if (Array.isArray(parsed.plugins)) return parsed.plugins;
  if (parsed.result !== undefined) return pluginEntries(parsed.result);
  return [];
}

/** The `local.codemie` entry of `list --json` output, or null when it is not installed. */
export function parseInstalled(parsed: unknown): InstalledPlugin | null {
  const entry = pluginEntries(parsed).find(
    (e) => isRecord(e) && [e.pluginKey, e.key, e.id].includes(PLUGIN_KEY),
  );
  if (!isRecord(entry)) return null;
  const source = isRecord(entry.source) ? entry.source : {};
  const installed: InstalledPlugin = {};
  const reference = str(source.reference);
  const contentHash = str(source.contentHash);
  if (reference) installed.reference = reference;
  if (contentHash) installed.contentHash = contentHash;
  return installed;
}

/** `contentHash` from `inspect --json` output, or undefined when absent. */
function parseBundledHash(parsed: unknown): string | undefined {
  if (!isRecord(parsed)) return undefined;
  const result = isRecord(parsed.result) ? parsed.result : parsed;
  return str(result.contentHash);
}

type Fetched = { ok: true; value: unknown } | { ok: false; detail: string };

async function fetchJson(runner: OrcaRunner, args: string[]): Promise<Fetched> {
  const label = `orca ${args.join(' ')}`;
  try {
    const { code, stdout, stderr } = await runner(args);
    if (code !== 0) return { ok: false, detail: `${label} exited with code ${code}\n${stderr || stdout}`.trim() };
    try {
      return { ok: true, value: JSON.parse(stdout) };
    } catch {
      return { ok: false, detail: `${label} printed output that is not JSON` };
    }
  } catch (error) {
    return { ok: false, detail: `${label} failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Read Orca's state (read-only: `plugin list --json`, `plugin inspect <dir> --json`) and decide. */
export async function assess(
  runner: OrcaRunner | null,
  bundledDir: string = BUNDLED_PLUGIN_DIR,
  resolver?: (p: string) => Promise<string>,
): Promise<Assessment> {
  if (!runner) return { status: 'orca-missing' };
  const list = await fetchJson(runner, ['plugin', 'list', '--json']);
  if (!list.ok) return { status: 'failing', detail: list.detail };
  const inspect = await fetchJson(runner, ['plugin', 'inspect', bundledDir, '--json']);
  if (!inspect.ok) return { status: 'failing', detail: inspect.detail };
  const installed = parseInstalled(list.value);
  const bundledHash = parseBundledHash(inspect.value);
  const info = isRecord(inspect.value) ? inspect.value.result ?? inspect.value : undefined;
  const needsApproval = isRecord(info) && isRecord(info.plugin) && info.plugin.pluginKey === PLUGIN_KEY
    && info.plugin.needsApproval === true;
  return { status: 'ok', installed, bundledHash, needsApproval, decision: await decide(installed, bundledHash, bundledDir, resolver) };
}
