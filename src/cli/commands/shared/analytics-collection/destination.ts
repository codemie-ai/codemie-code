/**
 * Where one process's analytics go: the project they are stamped with, the environment they are delivered to and the
 * login that owns them. Resolved once per hook invocation and once per proxy, from the launch's own env (a session
 * proxy) or from the background daemon's profile; every site that today reads daemon state for these takes its part
 * from this value instead. It carries no credentials: `intake.key` is the per-launch key of the session proxy's own
 * intake route and must never be logged.
 */
import { createHash } from 'node:crypto';
import { ConfigLoader } from '@/utils/config.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { coldStartTarget } from '../../proxy/cold-start-target.js';

export interface AnalyticsDestination {
  project: string;
  /** Analytics API base of the launch profile. */
  environmentUrl: string;
  /** Login owner; no credentials. */
  owner: string;
  /**
   * `'none'` — a do-not-send destination — is what the off marker (`CODEMIE_SESSION_ANALYTICS_OFF=jwt`, set by a JWT
   * launch) resolves to: no post, no daemon read, no daemon start.
   */
  source: 'session-proxy' | 'background' | 'none';
  /** The session proxy's intake: set for `source: 'session-proxy'` only. */
  intake?: { url: string; key: string };
}

/**
 * The destination of a launch that carries a session proxy: `null` when the intake URL or key is absent. The project,
 * the environment address and the owner come from the launch's own env and stay empty when it did not set them. The
 * environment is `CODEMIE_SESSION_ANALYTICS_ENV_URL` (set by the launcher), else `CODEMIE_SYNC_API_URL`.
 */
export function destinationFromEnv(env: NodeJS.ProcessEnv): AnalyticsDestination | null {
  // The marker wins over any intake the environment may also hold.
  if (env['CODEMIE_SESSION_ANALYTICS_OFF']?.trim() === 'jwt') {
    return { project: '', environmentUrl: '', owner: '', source: 'none' };
  }
  const url = env['CODEMIE_SESSION_ANALYTICS_URL']?.trim();
  const key = env['CODEMIE_SESSION_ANALYTICS_KEY']?.trim();
  if (!url || !key) return null;
  return {
    project: env['CODEMIE_PROJECT']?.trim() ?? '',
    // The launcher's recorded environment first (the login's API base on an SSO launch without a sync API URL).
    environmentUrl: env['CODEMIE_SESSION_ANALYTICS_ENV_URL']?.trim() || (env['CODEMIE_SYNC_API_URL']?.trim() ?? ''),
    owner: env['CODEMIE_SESSION_ANALYTICS_OWNER']?.trim() ?? '',
    source: 'session-proxy',
    intake: { url, key },
  };
}

/**
 * The background daemon's destination, built from the profile `coldStartTarget` names: its analytics project, the
 * environment of its stored login and that login's owner. `null` when there is no profile (the local mode, or a
 * machine with none) or the lookup fails — a failed lookup is not an absent destination, so it is only logged.
 */
export async function backgroundDestination(): Promise<AnalyticsDestination | null> {
  try {
    const target = await coldStartTarget();
    if (!target?.profile) return null;
    const { resolveHookCredentials } = await import('@/agents/core/hook-credentials.js');
    const [project, credentials] = await Promise.all([
      ConfigLoader.analyticsProjectOf(target.profile),
      resolveHookCredentials({ recordedProfile: true }),
    ]);
    return {
      project: project ?? '',
      environmentUrl: credentials?.apiUrl ?? '',
      owner: credentials?.email ?? '',
      source: 'background',
    };
  } catch (error) {
    logger.debug(
      '[analytics-destination] background destination unavailable',
      ...sanitizeLogArgs({ err: error instanceof Error ? error.name : 'error' })
    );
    return null;
  }
}

const READABLE_PART_MAX = 40;

function readable(value: string): string {
  return value.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, READABLE_PART_MAX);
}

/**
 * A filename-safe, deterministic spool folder name for one (environment, owner) pair: a sanitised readable prefix and
 * a hash of the exact pair, so two pairs never share a segment however alike their readable parts are. Never `.` or
 * `..`, never holds a path separator, at most 100 characters.
 */
export function spoolSegment(d: Pick<AnalyticsDestination, 'environmentUrl' | 'owner'>): string {
  const hash = createHash('sha256').update(JSON.stringify([d.environmentUrl, d.owner])).digest('hex').slice(0, 32);
  const prefix = [readable(d.owner), readable(d.environmentUrl.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ''))]
    .filter(Boolean)
    .join('_');
  return `${prefix || 'dest'}-${hash}`;
}
