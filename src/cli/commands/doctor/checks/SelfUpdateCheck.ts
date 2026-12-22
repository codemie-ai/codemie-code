/**
 * Self-update health check: a failed background update, and active-version commands
 * that have no PATH shim in the global package.
 */

import { readFile, access, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { readUpdateState, failureReason } from '@/utils/self-update/update-state.js';
import { readLockHolder, isLockLive } from '@/utils/self-update/update-lock.js';
import {
  readActiveVersion,
  pointerPath,
  versionPackageRoot,
  CODEMIE_PACKAGE_NAME,
  type ActiveVersion
} from '@/utils/self-update/active-version.js';
import { isElevatedProcess } from '@/utils/self-update/elevation.js';
import { isNpmGlobalInstall } from '@/utils/self-update/update-eligibility.js';
import { isCodemieConnectInstall } from '@/utils/cli-updater.js';
import { installIdentity, isInVersionsFolder } from '@/utils/install-identity.js';
import { isSamePath } from '@/utils/paths.js';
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
 * True when this process should have been handed off to the active version but runs the global copy:
 * the version folder is damaged. False when the hand-off had another reason to leave it (bin/handoff.js):
 * another or a newer global install, or a pointer written after this process started.
 */
async function activeVersionDidNotStart(active: ActiveVersion): Promise<boolean> {
  const { codeRoot, globalRoot, version } = installIdentity();
  if (isInVersionsFolder(codeRoot) || version !== active.installedOver) return false;
  try {
    if (!isSamePath(await realpath(active.globalDir), await realpath(globalRoot))) return false;
    return (await stat(pointerPath())).mtimeMs < performance.timeOrigin;
  } catch (error) {
    logger.debug('[doctor] cannot compare the active version with the running one:', error);
    return false;
  }
}

/**
 * Doctor check of CodeMie's own updates. Warns about the latest background update that failed or was
 * interrupted (target version and reason), and about commands the active version ships that have no
 * PATH shim in the global package (a newer release added them; a global reinstall creates them), and
 * about an active version that does not start, so that the global copy runs instead of it.
 * Mentions, without failing, why this CodeMie does not update itself: it is no global npm install (a
 * checkout, another package manager), or the process is elevated (a container that runs as root is healthy).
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

      const connect = await isCodemieConnectInstall();
      const elevated = isElevatedProcess();
      const active = await readActiveVersion();
      if (active && !connect && !elevated && (await activeVersionDidNotStart(active))) {
        details.push({
          status: 'warn',
          message: `Version ${active.version} is installed but does not start, so ${active.installedOver} runs instead`,
          hint: `Repair it with: codemie self-update (or ${REINSTALL_HINT})`
        });
      }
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

      if (!connect && !(await isNpmGlobalInstall())) {
        details.push({
          status: 'info',
          message: 'This CodeMie is not a global npm install, so it does not update itself',
          hint: 'Update it with the tool that installed it (pnpm, yarn, git), or switch to: ' + REINSTALL_HINT
        });
      } else if (!connect && elevated) {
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
