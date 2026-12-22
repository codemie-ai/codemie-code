/** Orca registration and one-time installation offer, scoped to CODEMIE_HOME. */
import { mkdir, readFile, rm, writeFile } from 'fs/promises';
import { installIdentity, isInVersionsFolder } from '@/utils/install-identity.js';
import { getCodemieHome, getCodemiePath } from '@/utils/paths.js';
import { writeJsonFileAtomic } from '@/utils/atomic-write.js';
import { PACKAGE_ROOT } from './bundled.js';

export const PLUGIN_KEY = 'local.codemie';

const MARKER_FILE = 'orca-plugin.json';
const OFFER_FILE = 'orca-plugin-offered.json';
const DECLINED_FILE = 'orca-plugin-declined.json';

/**
 * Records where this package is installed; the plugin's cli.mjs reads `packageRoot` from it. A version
 * folder is recorded as the global package it belongs to: a later update prunes the folder, and
 * cli.mjs finds the active version from the global package.
 */
export async function writePackageRootMarker(packageRoot: string = PACKAGE_ROOT): Promise<void> {
  await writeJsonFileAtomic(getCodemiePath(MARKER_FILE), {
    packageRoot: isInVersionsFolder(packageRoot) ? installIdentity().globalRoot : packageRoot,
  });
}

// Older releases stored a declined bundle hash. Any such refusal is permanent,
// including one under the plugin's previous name.
export async function claimInstallOffer(): Promise<boolean> {
  try {
    const legacy = JSON.parse(await readFile(getCodemiePath(DECLINED_FILE), 'utf8'));
    if (legacy?.[PLUGIN_KEY] || legacy?.['local.codemie-budget']) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  }
  await mkdir(getCodemieHome(), { recursive: true, mode: 0o700 });
  try {
    // Reserve before asking so two terminals cannot both present the prompt.
    await writeFile(getCodemiePath(OFFER_FILE), '{}\n', { flag: 'wx', mode: 0o600 });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

// Only the process that claimed the offer may release it, and only when
// Orca failed before presenting its access request.
export async function releaseInstallOffer(): Promise<void> {
  await rm(getCodemiePath(OFFER_FILE), { force: true });
}

// npm normally runs postinstall without a terminal. Only the CLI that queued
// the work may finish it, even when several global installations share a home.
const pendingFile = () => getCodemiePath('orca-plugin-pending.json');

/** Queues the sync for the package at `packageRoot`: only the CLI running from there resumes it. */
export async function queuePluginSync(packageRoot: string = PACKAGE_ROOT): Promise<void> {
  await writeJsonFileAtomic(pendingFile(), { packageRoot });
}

export async function pluginSyncPending(): Promise<boolean> {
  try {
    return JSON.parse(await readFile(pendingFile(), 'utf8')).packageRoot === PACKAGE_ROOT;
  } catch {
    return false;
  }
}

export async function finishPluginSync(): Promise<void> {
  if (await pluginSyncPending()) await rm(pendingFile(), { force: true });
}
