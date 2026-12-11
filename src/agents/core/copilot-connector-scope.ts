/**
 * Per-connector project scope for the Copilot Chat and Copilot CLI OTLP adapters.
 *
 * Unlike Claude's allowlist (`claude-code-otlp.allowlist.ts`), where an absent setting means
 * "track every project" (that connector has existed and defaulted on for a while), a Copilot
 * connector that has never been connected, or whose config is corrupt or unreadable, must do
 * NO work at all — no hook forwarding, no SSO check, nothing. "Absent/disabled/corrupt" are
 * therefore all collapsed to "not tracked" here; only an explicit `enabled: true` record ever
 * turns collection on. Both connectors share one CodeMie-owned config file, keyed by connector
 * id, so `codemie proxy connect`/`disconnect` and `status` have one place to read.
 */

import { readFile, writeFile, mkdir, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { logger } from '@/utils/logger.js';
import { ConfigurationError } from '@/utils/errors.js';
import { getCodemiePath } from '@/utils/paths.js';
import { withPidLock } from '@/utils/pid-lock.js';
import { addProjectPath, canonicalizePath, isPathInside, type ConnectorScopeRead } from './project-allowlist.js';

const CONFIG_VERSION = 1;

export type CopilotConnectorScope =
  | { enabled: false }
  | { enabled: true; scope: 'user' }
  | { enabled: true; scope: 'project'; paths: string[] };

const DISABLED: CopilotConnectorScope = { enabled: false };

interface CopilotConnectorsFile {
  version: number;
  connectors: Record<string, CopilotConnectorScope>;
}

export function getCopilotConnectorsConfigPath(): string {
  return getCodemiePath('copilot-connectors.json');
}

function isValidScope(value: unknown): value is CopilotConnectorScope {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const v = value as Record<string, unknown>;
  if (v.enabled === false) {
    return true;
  }
  if (v.enabled !== true) {
    return false;
  }
  if (v.scope === 'user') {
    return true;
  }
  if (v.scope === 'project') {
    return Array.isArray(v.paths) && v.paths.every((p) => typeof p === 'string' && p.length > 0);
  }
  return false;
}

/**
 * Reads one connector's scope record. Never throws.
 *
 * - File absent, or connector key absent -> disabled (no work).
 * - File present but unparsable, wrong shape, or the specific connector's record is malformed
 *   -> `'corrupt'`. The caller must treat this the same as disabled for collection purposes
 *   (fail closed), but may surface it as a distinct diagnostic (`codemie proxy status`).
 */
export async function readCopilotConnectorScope(
  connectorId: string
): Promise<{ kind: 'ok'; value: CopilotConnectorScope } | { kind: 'corrupt' }> {
  let raw: string;
  try {
    raw = await readFile(getCopilotConnectorsConfigPath(), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { kind: 'ok', value: DISABLED };
    }
    logger.debug('[copilot-connector-scope] Failed to read config, treating as corrupt');
    return { kind: 'corrupt' };
  }

  if (raw.trim().length === 0) {
    return { kind: 'ok', value: DISABLED };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'corrupt' };
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { kind: 'corrupt' };
  }
  const file = parsed as Partial<CopilotConnectorsFile>;
  if (typeof file.version !== 'number' || typeof file.connectors !== 'object' || file.connectors === null) {
    return { kind: 'corrupt' };
  }

  const record = (file.connectors as Record<string, unknown>)[connectorId];
  if (record === undefined) {
    return { kind: 'ok', value: DISABLED };
  }
  if (!isValidScope(record)) {
    return { kind: 'corrupt' };
  }
  return { kind: 'ok', value: record };
}

/** The scope a write that keeps the project list stores: an enabled project-scope record as it is, else scope `user`. */
export async function readKeptCopilotConnectorScope(connectorId: string): Promise<CopilotConnectorScope> {
  const existing = await readCopilotConnectorScope(connectorId);
  return existing.kind === 'ok' && existing.value.enabled && existing.value.scope === 'project'
    ? existing.value
    : { enabled: true, scope: 'user' };
}

/**
 * The connector config a write merges into: an absent or blank file is an empty one. Throws a `ConfigurationError` when
 * an existing file cannot be read or is corrupt, so another connector's record is never silently dropped. Only reads.
 */
export async function readCopilotConnectorsFile(): Promise<CopilotConnectorsFile> {
  const path = getCopilotConnectorsConfigPath();
  let file: CopilotConnectorsFile = { version: CONFIG_VERSION, connectors: {} };
  let raw: string | undefined;
  try {
    raw = await readFile(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new ConfigurationError(`Cannot read Copilot connector config, it was not changed: ${path}`);
    }
  }

  if (raw !== undefined && raw.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const candidate = parsed as Partial<CopilotConnectorsFile> | undefined;
    if (
      typeof candidate !== 'object' ||
      candidate === null ||
      Array.isArray(candidate) ||
      typeof candidate.connectors !== 'object' ||
      candidate.connectors === null
    ) {
      throw new ConfigurationError(
        `Copilot connector config is corrupt and was not changed: ${path}. Fix or delete it, then retry.`
      );
    }
    file = { version: CONFIG_VERSION, connectors: { ...candidate.connectors } };
  }
  return file;
}

/**
 * Merge-writes one connector's scope record; other connectors' records are preserved. Refuses to overwrite an existing
 * file that is unreadable or corrupt (`readCopilotConnectorsFile`). The write is atomic (temp file + rename) so a
 * concurrent hook never reads a truncated file.
 */
export async function writeCopilotConnectorScope(connectorId: string, scope: CopilotConnectorScope): Promise<void> {
  const path = getCopilotConnectorsConfigPath();
  const file = await readCopilotConnectorsFile();
  file.connectors[connectorId] = scope;
  await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(tempPath, JSON.stringify(file, null, 2), 'utf-8');
    await rename(tempPath, path);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

/**
 * One connector's tracking scope for `proxy analytics` and `proxy doctor`. A connector that is not
 * connected reads as `user` with no paths (the scope `connect` defaults to); a corrupt record is
 * `invalid`. Never throws.
 */
export async function readCopilotConnectorScopeForAnalytics(connectorId: string): Promise<ConnectorScopeRead> {
  const read = await readCopilotConnectorScope(connectorId);
  if (read.kind === 'corrupt') {
    return { invalid: `Copilot connector config cannot be read: ${getCopilotConnectorsConfigPath()}` };
  }
  if (read.value.enabled && read.value.scope === 'project') {
    return { scope: 'project', paths: read.value.paths };
  }
  return { scope: 'user', paths: [] };
}

/**
 * Adds `projectPath` to a connected project-scope connector's own list; other connectors' records are
 * preserved. Refuses a connector that is not in project scope. A no-op when already listed.
 */
export async function addCopilotConnectorProject(connectorId: string, projectPath: string): Promise<void> {
  const configPath = getCopilotConnectorsConfigPath();
  // Serialized across CodeMie processes: two concurrent adds must not lose either project.
  await withPidLock(
    `${configPath}.lock`,
    async () => {
      const read = await readCopilotConnectorScope(connectorId);
      if (read.kind === 'corrupt') {
        throw new ConfigurationError(`Copilot connector config is corrupt and was not changed: ${configPath}`);
      }
      if (!read.value.enabled || read.value.scope !== 'project') {
        throw new ConfigurationError(`${connectorId} does not track a project list, so nothing was added.`);
      }
      const paths = await addProjectPath(read.value.paths, projectPath);
      if (paths.length === read.value.paths.length) return;
      await writeCopilotConnectorScope(connectorId, { enabled: true, scope: 'project', paths });
    },
    () => new ConfigurationError(`${configPath} is being changed by another CodeMie process and was not changed. Retry in a moment.`)
  );
}

/**
 * Allowlist gate for a Copilot adapter's `isTracked()`. `'corrupt'` and `enabled: false` both
 * resolve to not-tracked (fail closed); `cwd` must be a non-empty string for `'project'` scope.
 */
export async function isCopilotProjectTracked(
  cwd: string | undefined,
  scope: { kind: 'ok'; value: CopilotConnectorScope } | { kind: 'corrupt' }
): Promise<boolean> {
  if (scope.kind === 'corrupt' || !scope.value.enabled) {
    return false;
  }
  if (scope.value.scope === 'user') {
    return true;
  }
  if (!cwd) {
    return false;
  }
  const canonicalCwd = await canonicalizePath(cwd);
  for (const entry of scope.value.paths) {
    if (isPathInside(canonicalCwd, await canonicalizePath(entry))) {
      return true;
    }
  }
  return false;
}
