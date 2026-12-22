/**
 * Self-update health check: a failed background update, and active-version commands
 * that have no PATH shim in the global package.
 */

import { readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { readUpdateState, failureReason } from '@/utils/self-update/update-state.js';
import { readLockHolder, isLockLive } from '@/utils/self-update/update-lock.js';
import { readActiveVersion, versionPackageRoot, CODEMIE_PACKAGE_NAME } from '@/utils/self-update/active-version.js';
import { isElevatedProcess } from '@/utils/self-update/elevation.js';
import { isNpmGlobalInstall } from '@/utils/self-update/update-eligibility.js';
import { isCodemieConnectInstall } from '@/utils/cli-updater.js';
import { installIdentity } from '@/utils/install-identity.js';
import { logger } from '@/utils/logger.js';
import { HealthCheck, HealthCheckDetail, HealthCheckResult } from '../types.js';

const REINSTALL_HINT = `npm install -g ${CODEMIE_PACKAGE_NAME}`;

/** The `bin` map of a package.json, as `{ name: relative file }`. Null when the file cannot be read. */
async function readBinMap(packageRoot: string): Promise<Record<string, string> | null> {
  try {
    const pkg = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf-8')) as { bin?: unknown };
    if (typeof pkg.bin !== 'object' || pkg.bin === null) return {};
    const map: Record<string, string> = {};
    for (const [name, file] of Object.entries(pkg.bin)) {
      if (typeof file === 'string') map[name] = file;
    }
    return map;
  } catch (error) {
    logger.debug(`[doctor] cannot read ${packageRoot}/package.json: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/** Bin names of the active version that the global package does not map to an existing file. */
async function missingShims(activeVersion: string, globalRoot: string): Promise<string[]> {
  const activeBins = await readBinMap(versionPackageRoot(activeVersion));
  const globalBins = await readBinMap(globalRoot);
  if (activeBins === null || globalBins === null) return [];

  const missing: string[] = [];
  for (const name of Object.keys(activeBins)) {
    const mapped = globalBins[name];
    if (mapped === undefined || !(await exists(path.join(globalRoot, mapped)))) {
      missing.push(name);
    }
  }
  return missing;
}

/**
 * Doctor check of CodeMie's own updates. Warns about the latest background update that failed or was
 * interrupted (target version and reason), and about commands the active version ships that have no
 * PATH shim in the global package (a newer release added them; a global reinstall creates them).
 * Mentions, without failing, that an elevated process does not update CodeMie: a container that runs
 * as root is healthy.
 */
export class SelfUpdateCheck implements HealthCheck {
  name = 'Self-update';

  async run(): Promise<HealthCheckResult> {
    const details: HealthCheckDetail[] = [];

    try {
      const state = await readUpdateState();
      const holder = state ? await readLockHolder() : null;
      const reason = failureReason(state, holder !== null && isLockLive(holder));
      if (state && reason) {
        details.push({
          status: 'warn',
          message: `Background update to ${state.target} failed: ${reason}`,
          hint: `Retry with: codemie update (or ${REINSTALL_HINT})`
        });
      }

      const active = await readActiveVersion();
      if (active) {
        const missing = await missingShims(active.version, installIdentity().globalRoot);
        if (missing.length > 0) {
          details.push({
            status: 'warn',
            message: `Version ${active.version} ships commands with no PATH shim: ${missing.join(', ')}`,
            hint: REINSTALL_HINT
          });
        }
      }

      if (isElevatedProcess() && !(await isCodemieConnectInstall()) && (await isNpmGlobalInstall())) {
        details.push({
          status: 'info',
          message: 'CodeMie does not update itself in an elevated process (root or Administrator)',
          hint: `Run CodeMie without elevation, or update by hand with: ${REINSTALL_HINT}`
        });
      }
    } catch (error) {
      details.push({
        status: 'error',
        message: `Self-update check failed: ${error instanceof Error ? error.message : String(error)}`
      });
    }

    if (details.length === 0) {
      details.push({ status: 'ok', message: 'No failed update, every command has a PATH shim' });
    }

    return { name: this.name, success: details.every((d) => d.status !== 'warn' && d.status !== 'error'), details };
  }
}
