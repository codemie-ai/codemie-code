/**
 * CLI Version Gate Check
 *
 * The CodeMie gateway rejects CLIs below its supported floor with HTTP 426 on every API call
 * (the version-gate proxy plugin keeps that 426 visible and names the install-type-aware fix;
 * see version-gate.plugin.ts). Doctor must say the same thing up front: a below-floor runtime
 * is a hard failure, not a warning — on 2026-12-11 every doctor check reported healthy while
 * every agent call 426'd.
 *
 * The floor comes only from the cache the proxy plugin writes on the first 426
 * (utils/version-gate-cache.ts). There is no embedded fallback on purpose: any CLI that ships
 * this check was released at or after the floor that existed when the check was added, so a
 * baked-in constant could never fail the comparison — only a floor cached from a real 426 can
 * be above the running version. An unknown or unreadable floor never fails doctor (it reports
 * info and passes), so a machine that has never met the gate is not punished for it.
 *
 * SOLID: single responsibility = the floor comparison; the guidance branches are the proxy
 *        plugin's (same marker, same two sentences).
 * KISS: no network of its own; the cache is the only floor source.
 */

import type { HealthCheck, HealthCheckDetail, HealthCheckResult } from '../types.js';
import {
  getCurrentCliVersion,
  isCodemieConnectInstall,
} from '../../../../utils/cli-updater.js';
import { readVersionGateCache } from '../../../../utils/version-gate-cache.js';
import { compareVersions, isValidSemanticVersion } from '../../../../utils/version-utils.js';
import { logger } from '../../../../utils/logger.js';

const CONNECT_HINT =
  'Update the runtime from the CodeMie Connect app (menu bar → updates), or reinstall CodeMie Connect.';
const STANDALONE_HINT = 'Update with: npm install -g @codemieai/code  — or: codemie self-update';

export class CliVersionGateCheck implements HealthCheck {
  name = 'CLI Version Gate';

  async run(): Promise<HealthCheckResult> {
    try {
      const current = await getCurrentCliVersion();
      if (!current || !isValidSemanticVersion(current)) {
        return {
          name: this.name,
          success: true,
          details: [{ status: 'info', message: 'CLI version unreadable; gate check skipped' }],
        };
      }

      const cache = await readVersionGateCache();
      const cached = cache?.requiredVersion;
      if (typeof cached !== 'string' || !isValidSemanticVersion(cached)) {
        // No floor cached from a real 426, so there is nothing honest to compare against.
        // Do not guess (an embedded constant could never fail anyway): report and pass.
        return {
          name: this.name,
          success: true,
          details: [{ status: 'info', message: 'Gateway floor not cached yet; gate check skipped' }],
        };
      }
      const required = cached;

      if (compareVersions(current, required) >= 0) {
        return {
          name: this.name,
          success: true,
          details: [
            { status: 'ok', message: `CLI ${current} meets the gateway floor (≥ ${required})` },
          ],
        };
      }

      const connectManaged = await isCodemieConnectInstall();
      const detail: HealthCheckDetail = {
        status: 'error',
        message: `Gateway requires CLI ≥ ${required}; this runtime is ${current} — API calls will fail with HTTP 426`,
        hint: connectManaged ? CONNECT_HINT : STANDALONE_HINT,
      };
      return { name: this.name, success: false, details: [detail] };
    } catch (error) {
      // A check that cannot run must not punish the machine: report and pass.
      logger.debug('[cli-version-gate-check] failed:', error);
      return {
        name: this.name,
        success: true,
        details: [{ status: 'info', message: 'Gate check could not run; skipped' }],
      };
    }
  }
}