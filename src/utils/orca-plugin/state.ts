/**
 * Orca plugin state under the CodeMie home: the package-root marker the plugin reads,
 * and the fingerprint of a bundled plugin version the user declined to install.
 */
import { readFile } from 'fs/promises';
import { getCodemiePath } from '@/utils/paths.js';
import { writeJsonFileAtomic } from '@/utils/atomic-write.js';
import { PACKAGE_ROOT } from './bundled.js';

export const PLUGIN_KEY = 'local.codemie-budget';

const MARKER_FILE = 'orca-plugin.json';
const DECLINED_FILE = 'orca-plugin-declined.json';

/** Records where this package is installed; the plugin's cli.mjs reads `packageRoot` from it. */
export async function writePackageRootMarker(packageRoot: string = PACKAGE_ROOT): Promise<void> {
  await writeJsonFileAtomic(getCodemiePath(MARKER_FILE), { packageRoot });
}

async function readDeclined(): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(getCodemiePath(DECLINED_FILE), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Fingerprint the user declined, or undefined when none is recorded or the file is unreadable. */
export async function readDeclinedFingerprint(): Promise<string | undefined> {
  const value = (await readDeclined())[PLUGIN_KEY];
  return typeof value === 'string' && value ? value : undefined;
}

export async function writeDeclinedFingerprint(fingerprint: string): Promise<void> {
  await writeJsonFileAtomic(getCodemiePath(DECLINED_FILE), { ...(await readDeclined()), [PLUGIN_KEY]: fingerprint });
}
