/**
 * CLI Version Gate Check
 *
 * The CodeMie gateway rejects CLIs below its supported floor with HTTP 426 on every API call
 * (the version-gate proxy plugin keeps that 426 visible and names the install-type-aware fix;
 * see version-gate.plugin.ts). Doctor must say the same thing up front: a below-floor runtime
 * is a hard failure, not a warning — on 2026-12-11 every doctor check reported healthy while
 * every agent call 426'd.
 *
 * The floor comes from the cache the proxy plugin writes on the first 426
 * (utils/version-gate-cache.ts), falling back to the embedded constant below; an unknown or
 * unreadable floor never fails doctor (it reports info and passes), so a machine that has
 * never met the gate is not punished for it.
 *
 * SOLID: single responsibility = the floor comparison; the guidance branches are the proxy
 *        plugin's (same marker, same two sentences).
 * KISS: no network of its own; the cache and the constant are the only sources.
 */

import type { HealthCheck, HealthCheckDetail, HealthCheckResult } from '../types.js';
import {
  getCurrentCliVersion,
  isCodemieConnectInstall,
} from '../../../../utils/cli-updater.js';
import { readVersionGateCache } from '../../../../utils/version-gate-cache.js';
import { compareVersions, isValidSemanticVersion } from '../../../../utils/version-utils.js';
import { logger } from '../../../../utils/logger.js';

/**
 * The gateway's minimum supported CLI version, embedded as the offline fallback.
 *
 * RELEASE CHECKLIST: keep this in step with the gateway's current floor — when the floor is
 * raised, bump this constant in the release that needs it. The cache written by the
 * version-gate proxy plugin supersedes it on machines that have seen a 426.
 */
export const EMBEDDED_MINIMUM_CLI = '0.17.2';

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
      const required =
        typeof cached === 'string' && isValidSemanticVersion(cached)
          ? cached
          : EMBEDDED_MINIMUM_CLI;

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