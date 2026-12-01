/**
 * The profile the proxy daemon runs on, or would be brought up on by the next hook cold start. One order for
 * every caller — the hook cold start (`ensureOtlpProxy`), the hook's credentials (`resolveHookCredentials`)
 * and the analytics-project resolver — so one stamp's login and project always come from the same profile.
 *
 * Kept free of the connect machinery: ordinary hooks import it.
 */
import { ConfigLoader } from '@/utils/config.js';
import { isDaemonAlive, readConnectionRecord, readState, type DaemonState } from './daemon-manager.js';

/** A daemon state a start can rebuild the daemon from: one that names its upstream. */
export type RestartableState = DaemonState & { targetUrl: string; provider: string };

export function isRestartableState(state: DaemonState): state is RestartableState {
  return Boolean(state.targetUrl && state.provider);
}

export type ColdStartTarget =
  | { kind: 'state'; profile: string; state: RestartableState | DaemonState }
  | { kind: 'record'; profile: string }
  | { kind: 'cwd'; profile: string | undefined };

/**
 * The target profile: a live daemon's state, else a dead daemon's state a start would relaunch from
 * (`isRestartableState`), else the connection record's profile, else the working directory's active profile.
 * `undefined` while a local-mode daemon's state is on disk (live, or left by a daemon that died): the local mode has
 * no profile. `proxy stop` removes the state, and then the record and the cwd profile decide, as on any machine
 * (`proxy status` prints no analytics project in the local mode either way: only the backend doctor plan has it).
 */
export async function coldStartTarget(cwd: string = process.cwd()): Promise<ColdStartTarget | undefined> {
  const state = await readState();
  const fromState = state ? await stateTarget(state) : 'none';
  return fromState !== 'none' ? fromState : afterState(cwd);
}

/**
 * The same order for the profile a start brings the daemon up on, on the state the hook cold start reads under the
 * daemon lock: only a state a start can relaunch from (`isRestartableState`, never the local mode's) decides it, so
 * a live state naming no upstream and a local-mode state fall to the record, then the cwd.
 */
export async function startTargetOf(state: DaemonState | null, cwd: string): Promise<ColdStartTarget> {
  if (state && state.mode !== 'local' && isRestartableState(state)) return { kind: 'state', profile: state.profile, state };
  return afterState(cwd);
}

/**
 * The steps after the state: the connection record's profile, else the working directory's active profile. Also the
 * whole order for a caller that has already read the state and found none.
 */
export async function afterState(cwd: string): Promise<Extract<ColdStartTarget, { kind: 'record' | 'cwd' }>> {
  const record = await readConnectionRecord();
  if (record) return { kind: 'record', profile: record.profile };
  return { kind: 'cwd', profile: (await ConfigLoader.getActiveProfileName(cwd)) ?? undefined };
}

/**
 * The state step of {@link coldStartTarget}: the state target, `undefined` for a local-mode state (live, or left by a
 * daemon that died), or `'none'` when the state decides nothing (a dead daemon a start cannot relaunch from).
 */
async function stateTarget(
  state: DaemonState
): Promise<Extract<ColdStartTarget, { kind: 'state' }> | undefined | 'none'> {
  if (state.mode === 'local') return undefined;
  if (isRestartableState(state) || (await isDaemonAlive(state))) return { kind: 'state', profile: state.profile, state };
  return 'none';
}
