/**
 * Version Gate Cache
 *
 * The CodeMie gateway rejects CLIs below its supported floor with HTTP 426 and a detail that
 * names the required version. The version-gate proxy plugin (version-gate.plugin.ts) caches that
 * requirement here on the first 426, so `codemie doctor` (CliVersionGateCheck) can flag a
 * below-floor runtime offline — without a server endpoint and without waiting for another 426.
 *
 * KISS: one small JSON file in the CodeMie home; best-effort in both directions (a cache that
 * cannot be written or read never changes proxy behaviour; doctor reports the floor as unknown
 * and passes rather than guessing one).
 */

import fs from 'fs/promises';
import { getCodemiePath } from './paths.js';

/** Which install the 426 was seen on; mirrors the guidance branches of version-gate.plugin.ts. */
export type VersionGateInstall = 'connect-managed' | 'standalone';

export interface VersionGateCache {
  /** The gateway's minimum supported CLI version as named in the 426 detail, when it names one. */
  requiredVersion?: string;
  install: VersionGateInstall;
  /** ISO timestamp of the 426 that wrote this record. */
  seenAt: string;
}

const CACHE_FILE = '.version-gate.json';

/**
 * Persist the gateway's version requirement. Throws on failure; callers that must never fail
 * (the proxy plugin) wrap this in their own catch.
 */
export async function writeVersionGateCache(input: {
  requiredVersion?: string;
  install: VersionGateInstall;
}): Promise<void> {
  const record: VersionGateCache = { ...input, seenAt: new Date().toISOString() };
  await fs.writeFile(getCodemiePath(CACHE_FILE), JSON.stringify(record, null, 2), 'utf-8');
}

/**
 * Read the cached requirement. Returns null when the cache is missing, unreadable, malformed, or
 * does not carry a usable shape — never throws.
 */
export async function readVersionGateCache(): Promise<VersionGateCache | null> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(getCodemiePath(CACHE_FILE), 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const record = parsed as Partial<VersionGateCache>;
    if (record.install !== 'connect-managed' && record.install !== 'standalone') return null;
    if (record.requiredVersion !== undefined && typeof record.requiredVersion !== 'string') {
      return null;
    }
    return record as VersionGateCache;
  } catch {
    return null;
  }
}