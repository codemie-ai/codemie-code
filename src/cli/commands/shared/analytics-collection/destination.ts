/**
 * Where one process's analytics go: the project they are stamped with, the environment they are delivered to and the
 * login that owns them. Resolved once per hook invocation and once per proxy, from the launch's own env (a session
 * proxy) or from the background daemon's profile; every site that today reads daemon state for these takes its part
 * from this value instead. It carries no credentials: the session proxy's intake address and per-launch key are a
 * separate value (`AnalyticsIntake`), handed only to the sender.
 */
import { createHash } from 'node:crypto';
import { apiIdentity } from '@/agents/core/evidence/api-identity.js';
import { ConfigLoader } from '@/utils/config.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { coldStartTarget } from '../../proxy/cold-start-target.js';
import { isDaemonAlive, readConnectionRecord, readState } from '../../proxy/daemon-manager.js';
import { readBackgroundChoice, readStoredDestination, type BackgroundChoice } from './stored-destination.js';

export interface AnalyticsDestination {
  project: string;
  /** Analytics API base of the launch profile. */
  environmentUrl: string;
  /** Login owner; no credentials. */
  owner: string;
  /**
   * `'none'` — a do-not-send destination — is what the off marker (`CODEMIE_SESSION_ANALYTICS_OFF=jwt`, set by a JWT
   * launch with no owner to report analytics as) resolves to: no post, no daemon read, no daemon start.
   */
  source: 'session-proxy' | 'background' | 'none';
}

/**
 * A session proxy's analytics intake: its local address and the per-launch key that opens it. A credential: it is
 * never part of an `AnalyticsDestination`, is handed only to the function that posts a hook batch, and is never logged.
 */
export interface AnalyticsIntake {
  url: string;
  key: string;
}

/** Whether `env` carries the off marker of a JWT launch with no owner: such a launch sends no analytics. */
function analyticsOff(env: NodeJS.ProcessEnv): boolean {
  return env['CODEMIE_SESSION_ANALYTICS_OFF']?.trim() === 'jwt';
}

/** The session proxy's intake of a launch that carries one; `null` under the off marker or when the URL or key is absent. */
export function intakeFromEnv(env: NodeJS.ProcessEnv): AnalyticsIntake | null {
  if (analyticsOff(env)) return null;
  const url = env['CODEMIE_SESSION_ANALYTICS_URL']?.trim();
  const key = env['CODEMIE_SESSION_ANALYTICS_KEY']?.trim();
  return url && key ? { url, key } : null;
}

/**
 * The destination of a launch that carries a session proxy: `null` when the intake URL or key is absent. The project,
 * the environment address and the owner come from the launch's own env and stay empty when it did not set them. The
 * environment is `CODEMIE_SESSION_ANALYTICS_ENV_URL` (set by the launcher), else `CODEMIE_SYNC_API_URL`.
 */
export function destinationFromEnv(env: NodeJS.ProcessEnv): AnalyticsDestination | null {
  // The marker wins over any intake the environment may also hold.
  if (analyticsOff(env)) {
    return { project: '', environmentUrl: '', owner: '', source: 'none' };
  }
  if (!intakeFromEnv(env)) return null;
  return {
    project: env['CODEMIE_PROJECT']?.trim() ?? '',
    // The launcher's recorded environment first (the login's API base on an SSO launch without a sync API URL).
    environmentUrl: env['CODEMIE_SESSION_ANALYTICS_ENV_URL']?.trim() || (env['CODEMIE_SYNC_API_URL']?.trim() ?? ''),
    owner: env['CODEMIE_SESSION_ANALYTICS_OWNER']?.trim() ?? '',
    source: 'session-proxy',
  };
}

/**
 * The background daemon's destination. The stored destination (`proxy connect`) answers by value, whatever the profile,
 * the daemon or the folder say now; an unreadable one is none (never the fallback below). With none stored and a
 * connection record (a home upgraded from before the stored destination), it is built as before from the profile
 * `coldStartTarget` names: its analytics project, the environment of its stored login and that login's owner (its
 * identity token's email, else the verified one: `resolveEmailFromCredentials`, as the stamp keys it). `null`
 * with neither (no working-directory fallback), when the record is the local folder, when there is no profile or the
 * lookup fails — a failed lookup is not an absent destination, so it is only logged.
 */
export async function backgroundDestination(): Promise<AnalyticsDestination | null> {
  try {
    if ((await readBackgroundChoice()).kind === 'local-folder') return null;
    const stored = await readStoredDestination();
    if (stored.kind === 'unreadable') return null;
    if (stored.kind === 'stored') {
      const { project, environmentUrl, owner } = stored.value;
      return { project, environmentUrl, owner, source: 'background' };
    }
    if (!(await readConnectionRecord())) return null;
    const target = await coldStartTarget();
    if (!target?.profile) return null;
    const { resolveHookCredentials } = await import('@/agents/core/hook-credentials.js');
    const { resolveEmailFromCredentials } = await import('@/agents/core/identity-resolver.js');
    const [project, credentials] = await Promise.all([
      ConfigLoader.analyticsProjectOf(target.profile),
      resolveHookCredentials({ recordedProfile: true }),
    ]);
    return {
      project: project ?? '',
      environmentUrl: credentials?.apiUrl ?? '',
      // The owner as the stamp and `proxy connect` name it: the identity token's email, else the verified one.
      owner: resolveEmailFromCredentials(credentials),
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

/** The environment as every side names it: its canonical API identity; an address that is not a URL, trimmed as it is. */
function canonicalEnvironment(environmentUrl: string): string {
  try {
    return apiIdentity(environmentUrl.trim());
  } catch {
    return environmentUrl.trim();
  }
}

/**
 * A filename-safe, deterministic spool folder name for one (environment, owner) pair: `dest-` and a hash of the
 * canonical pair (the environment's API identity, the trimmed lower-cased owner), so a session proxy and a daemon that
 * write the same environment or owner differently (a trailing slash, letter case) name the same segment. The name holds
 * no part of the owner's email or the host: the readable values live in the session's destination record (mode 0600).
 */
export function spoolSegment(d: Pick<AnalyticsDestination, 'environmentUrl' | 'owner'>): string {
  const pair = [canonicalEnvironment(d.environmentUrl), d.owner.trim().toLowerCase()];
  return `dest-${createHash('sha256').update(JSON.stringify(pair)).digest('hex').slice(0, 32)}`;
}

/**
 * Whether a held batch's binding is a destination segment as {@link spoolSegment} names it, not a login fingerprint:
 * fingerprints are hex and never start with `dest-`.
 */
export function isSpoolSegmentBinding(binding: string): boolean {
  return binding.startsWith('dest-');
}

/**
 * The binding of a background batch held with no destination at all (neither a connection record nor a stored
 * destination, or an unreadable stored destination): the segment of the empty pair. Once `proxy connect` saves a
 * destination, the daemon that owns it (a login usable for it) sends these batches there, to the destination's project
 * and subject to its consent answer (`owner-pending-replay.ts`); until then they are held, and they expire with the
 * owner-pending retention window (24 hours).
 */
export const NO_DESTINATION_HOLD = spoolSegment({ environmentUrl: '', owner: '' });

/** What makes the background proxy a CodeMie destination: a stored project, else the profile a daemon starts from. */
export type CodemieDestination =
  | { kind: 'project'; project: string; environmentUrl: string }
  | { kind: 'profile'; profile: string; targetUrl: string };

/**
 * The CodeMie destination of the background proxy, from three stores in order: a stored project record; a connection
 * record `readConnectionRecord` accepts (one with an empty profile is none), unless `choice` is the local folder; a
 * live daemon whose state holds an upstream. `null` for none. A profile's target URL is the daemon state's, `''`
 * when no state names one.
 */
export async function codemieDestination(choice: BackgroundChoice): Promise<CodemieDestination | null> {
  if (choice.kind === 'project') {
    return { kind: 'project', project: choice.value.project, environmentUrl: choice.value.environmentUrl };
  }
  const state = await readState();
  const record = choice.kind === 'local-folder' ? null : await readConnectionRecord();
  if (record) return { kind: 'profile', profile: record.profile, targetUrl: state?.targetUrl ?? '' };
  if (state?.targetUrl && state.mode !== 'local' && (await isDaemonAlive(state))) {
    return { kind: 'profile', profile: state.profile, targetUrl: state.targetUrl };
  }
  return null;
}
