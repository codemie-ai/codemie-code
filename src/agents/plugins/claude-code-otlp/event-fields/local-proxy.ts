import { isDaemonAlive, readState } from '@/cli/commands/proxy/daemon-manager.js';
import { logger } from '@/utils/logger.js';
import type { LocalProxy } from '@/agents/core/evidence/routing.js';
import type { AnalyticsDestination } from '@/cli/commands/shared/analytics-collection/destination.js';
import { readsDaemonState } from '@/agents/core/destination-source.js';

/**
 * The running CodeMie proxy daemon's listener URL and upstream target, read from its state file only
 * when the daemon is alive. Any failure yields undefined, which leaves routing unproven (fail closed).
 * Never calls checkStatus (it deletes the state file) and never logs URLs or the gateway key.
 *
 * A session-proxy hook reads no daemon state: its local proxy is the launch's session proxy (the launcher exported that
 * proxy's base URL as `CODEMIE_SESSION_ANALYTICS_URL`; the destination carries no intake), with the upstream and profile the launcher exported. A do-not-send destination proves none.
 */
export async function resolveLocalProxy(destination?: AnalyticsDestination | null): Promise<LocalProxy | undefined> {
  if (!readsDaemonState(destination)) {
    const url = destination?.source === 'session-proxy' ? process.env['CODEMIE_SESSION_ANALYTICS_URL']?.trim() || undefined : undefined;
    return url
      ? {
          url,
          targetUrl: process.env['CODEMIE_TARGET_API_URL']?.trim() || undefined,
          profile: process.env['CODEMIE_PROFILE_NAME']?.trim() || undefined,
        }
      : undefined;
  }
  try {
    const state = await readState();
    if (!state || typeof state.url !== 'string') return undefined;
    if (!(await isDaemonAlive(state))) return undefined;
    return {
      url: state.url,
      targetUrl: typeof state.targetUrl === 'string' ? state.targetUrl : undefined,
      profile: typeof state.profile === 'string' ? state.profile : undefined,
    };
  } catch {
    logger.debug('[claude-code-otlp] local proxy state unavailable');
    return undefined;
  }
}
