/**
 * The composer of `codemie analytics health`: the session's collection state, then the signals of its mode, each graded
 * by the graders doctor and `sync status` use and raced against one overall deadline. Every reader is an injected
 * dependency; the result carries grades only (closed reasons, table fixes), never the text a reader returned.
 */
import type { AnalyticsHealthReply } from '@/providers/plugins/sso/proxy/plugins/types.js';
import { readDaemonStatus, type DaemonState } from '../../proxy/daemon-manager.js';
import { collectDeliveryHealth, type DeliveryHealth } from '../../proxy/delivery-health.js';
import { fetchProxyHealth, parseAnalyticsReply } from '../../proxy/health-check.js';
import { gradeDelivery, gradeLiveness, replyPid, type LivenessContact } from '../../proxy/doctor/graders.js';
import type { AnalyticsConnectorId } from '../../proxy/analytics-targets.js';
import { collectionMode, type ResolvedCollection } from '../../shared/analytics-collection/resolve.js';
import { gradeJob } from '../sync/grade.js';
import { createRealStatusDeps, gradeTargetOf, keptPresence, parseLastRun, type StatusDeps } from '../sync/status.js';
import { resolveSchedulerName } from '../sync/scheduler/index.js';
import { QUERY_TIMEOUT_MS } from '../sync/scheduler/exec.js';
import type { TargetId } from '../sync/run-sync.js';
import { sessionCollectionState, type SessionCollectionState, type SessionStateInput } from './session.js';
import { fixFor, worstLevel, type Grade, type HealthResult, type SignalName, type SignalResult } from './contract.js';

/** The overall deadline: above the 1.5 s shallow check plus the 5 s owner probe. */
export const HEALTH_DEADLINE_MS = 7000;

export interface HealthInput {
  collection: Pick<ResolvedCollection, 'kind' | 'launch'>;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** `CODEMIE_SESSION_ID`; absent = machine scope. */
  sessionId?: string;
  connector?: AnalyticsConnectorId;
}

/** A `/health` answer: its status and, for a 2xx, its parsed body. */
export interface ProbeReply {
  status: number;
  body?: unknown;
}

export interface HealthDeps {
  sessionState(input: SessionStateInput): Promise<SessionCollectionState>;
  readDaemon(): Promise<{ running: boolean; state: DaemonState | null }>;
  /** The shallow `/health` read; rejects when nothing answers. */
  probeHealth(port: number, host?: string): Promise<ProbeReply>;
  deliveryHealth(state: DaemonState, reply?: AnalyticsHealthReply): Promise<DeliveryHealth>;
  syncStatus(): StatusDeps;
}

export const defaultHealthDeps: HealthDeps = {
  sessionState: (input) => sessionCollectionState(input),
  readDaemon: () => readDaemonStatus(),
  async probeHealth(port, host) {
    const res = await fetchProxyHealth(port, host);
    return { status: res.status, body: res.ok ? await res.json().catch(() => undefined) : undefined };
  },
  deliveryHealth: (state, reply) => collectDeliveryHealth(state, reply),
  syncStatus: () => createRealStatusDeps(),
};

const TIMEOUT = Symbol('timeout');

interface Deadline {
  race<T>(work: Promise<T>): Promise<T | typeof TIMEOUT>;
  clear(): void;
}

/** One deadline for every read; its timer never keeps the process alive. */
function startDeadline(ms: number): Deadline {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<typeof TIMEOUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMEOUT), ms);
    timer.unref?.();
  });
  return {
    race: (work) => Promise.race([work, expired]),
    clear: () => clearTimeout(timer),
  };
}

function grade(level: Grade['level'], reason: string): Grade {
  const fix = fixFor(reason);
  return { level, reason, ...(fix ? { fix } : {}) };
}

const UNCHECKED: Grade = { level: 'unknown', reason: 'unchecked' };
const DOWN: Grade = gradeLiveness({ expectedPid: 0, watcherUnhealthy: false, outdated: false });

/** A signal from its grade, raced against the deadline: unfinished is `unknown`/`timeout`, a throw `unknown`/`other`. */
async function signal(name: SignalName, work: Promise<Grade>, deadline: Deadline, target?: TargetId): Promise<SignalResult> {
  let graded: Grade;
  try {
    const answer = await deadline.race(work);
    graded = answer === TIMEOUT ? grade('unknown', 'timeout') : answer;
  } catch {
    graded = grade('unknown', 'other');
  }
  return { signal: name, ...(target ? { target } : {}), ...graded };
}

interface Contact {
  proxy: Grade;
  /** Set when the proxy is verified and its delivery can be read. */
  delivery?: () => Promise<Grade>;
}

async function probe(deps: HealthDeps, port: number, host?: string): Promise<LivenessContact['reply']> {
  try {
    return await deps.probeHealth(port, host);
  } catch {
    return undefined;
  }
}

/** The background daemon: its state, its pid-checked `/health`, then its delivery from the shared spool. */
async function daemonContact(deps: HealthDeps): Promise<Contact> {
  let state: DaemonState | null;
  try {
    const status = await deps.readDaemon();
    state = status.running ? status.state : null;
  } catch {
    state = null;
  }
  if (!state) return { proxy: DOWN };
  const live = state;
  const reply = await probe(deps, live.port);
  const proxy = gradeLiveness({
    reply,
    expectedPid: live.pid,
    watcherUnhealthy: live.health === 'unhealthy' && Boolean(live.healthReason),
    outdated: !live.version,
  });
  if (proxy.level === 'error') return { proxy };
  return { proxy, delivery: async () => gradeDelivery(await deps.deliveryHealth(live, parseAnalyticsReply(reply?.body, live.pid))) };
}

/**
 * The launch's own session proxy, which runs in the launcher (`CODEMIE_WRAPPER_PID`). Its delivery is not graded: it
 * spools into its destination's segment, which the shared-spool reader does not walk, and it has no daemon state.
 */
async function sessionProxyContact(deps: HealthDeps, env: NodeJS.ProcessEnv): Promise<Contact> {
  let url: URL;
  try {
    url = new URL(env['CODEMIE_SESSION_ANALYTICS_URL']?.trim() ?? '');
  } catch {
    return { proxy: DOWN };
  }
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  const reply = await probe(deps, port, url.hostname);
  const wrapper = Number(env['CODEMIE_WRAPPER_PID']);
  const answered = replyPid(reply?.body);
  const expectedPid = Number.isInteger(wrapper) && wrapper > 0 ? wrapper : typeof answered === 'number' ? answered : -1;
  return { proxy: gradeLiveness({ reply, expectedPid, watcherUnhealthy: false, outdated: false }) };
}

function otelSignals(input: HealthInput, deps: HealthDeps, deadline: Deadline): Promise<SignalResult>[] {
  const contact = input.collection.launch === 'session-proxy' ? sessionProxyContact(deps, input.env) : daemonContact(deps);
  // Handled here: a rejection while the deadline wins is never unhandled.
  contact.catch(() => undefined);
  return [
    signal('proxy', contact.then((c) => c.proxy), deadline),
    signal('otel-delivery', contact.then((c) => (c.delivery ? c.delivery() : UNCHECKED)), deadline),
  ];
}

/** The OS job's grade, or null when it is enabled; asked as doctor's job row asks it, every OS call bounded. */
async function jobGrade(status: StatusDeps, settings: Awaited<ReturnType<StatusDeps['loadSettings']>>): Promise<Grade | null> {
  const job = status.schedulerFor(resolveSchedulerName(settings ?? {}, process.platform));
  const jobState = settings === null ? 'disabled' : await job.query(QUERY_TIMEOUT_MS);
  const presence = jobState === 'disabled'
    ? settings === null ? await keptPresence(status, await status.readSettingsRaw().catch(() => null)) : await job.exists(QUERY_TIMEOUT_MS)
    : 'unknown';
  return gradeJob({ settings, jobState, keptPresence: presence });
}

/** One `local-sync` signal per configured target, plus the job's when it is not enabled. */
async function localSignals(status: StatusDeps, deadline: Deadline): Promise<SignalResult[]> {
  const loaded = status.loadSettings();
  loaded.catch(() => undefined);
  let settings: Awaited<typeof loaded>;
  try {
    const answer = await deadline.race(loaded);
    if (answer === TIMEOUT) return [{ signal: 'local-sync', ...grade('unknown', 'timeout') }];
    settings = answer;
  } catch {
    return [{ signal: 'local-sync', ...grade('unknown', 'other') }];
  }
  const job = jobGrade(status, settings);
  job.catch(() => undefined);
  const log = status.readLog().catch(() => null);
  const targets: TargetId[] = [];
  if (settings?.webhookUrl !== undefined) targets.push('webhook');
  if (settings?.git !== undefined) targets.push('git');
  const [jobSignal, ...targetSignals] = await Promise.all([
    deadline.race(job).then(
      (answer) => (answer === TIMEOUT ? grade('unknown', 'timeout') : answer),
      () => grade('unknown', 'other')
    ),
    ...targets.map(async (target) => signal('local-sync', (async () => {
      const text = await log;
      return gradeTargetOf(status, settings!, text === null ? null : parseLastRun(text, target), status.now());
    })(), deadline, target)),
  ]);
  return [...targetSignals, ...(jobSignal ? [{ signal: 'local-sync' as const, ...jobSignal }] : [])];
}

/** A session state, and why it could not be read when it could not (`other`, or `timeout` at the deadline). */
type StateAnswer = SessionCollectionState & { unread?: 'other' | 'timeout' };

/**
 * The session state, raced too: unfinished or failed, the session is graded as collected at its own scope, and `unread`
 * says why, so the result is never `ok` on a state nobody read.
 */
async function stateOf(input: HealthInput, mode: HealthResult['mode'], deps: HealthDeps, deadline: Deadline): Promise<StateAnswer> {
  const scope = input.sessionId?.trim() ? 'session' : 'machine';
  if (mode === 'none') return { scope, state: 'not-collected', reason: 'collection_disabled' };
  const work = deps.sessionState({ mode, env: input.env, cwd: input.cwd, sessionId: input.sessionId, connector: input.connector });
  work.catch(() => undefined);
  let unread: StateAnswer['unread'] = 'other';
  try {
    const answer = await deadline.race(work);
    if (answer !== TIMEOUT) return answer;
    unread = 'timeout';
  } catch {
    // Falls through: the signals still answer.
  }
  return { scope, state: 'collected', reason: 'ok', unread };
}

/** The health of this session (or, without one, this machine and folder). Never rejects. */
export async function composeHealth(
  input: HealthInput,
  deps: HealthDeps = defaultHealthDeps,
  deadlineMs: number = HEALTH_DEADLINE_MS
): Promise<HealthResult> {
  const deadline = startDeadline(deadlineMs);
  try {
    const mode = collectionMode(input.collection.kind, input.collection.launch);
    const session = await stateOf(input, mode, deps, deadline);
    const base = { schema: 1 as const, scope: session.scope, mode, state: session.state };
    if (session.state === 'not-collected') {
      const connector = session.connector ? { connector: session.connector } : {};
      // Off on purpose is ok; a gate that could not decide (`other`) is a fault to look at.
      return { ...base, level: session.reason === 'other' ? 'warn' : 'ok', reason: session.reason, ...(session.fix ? { fix: session.fix } : {}), signals: [], ...connector };
    }
    const signals = mode === 'otel'
      ? await Promise.all(otelSignals(input, deps, deadline))
      : await localSignals(deps.syncStatus(), deadline);
    if (session.state === 'held') {
      const level = worstLevel(['warn', ...signals.map((s) => s.level)]);
      return { ...base, level, reason: session.reason, ...(session.fix ? { fix: session.fix } : {}), signals };
    }
    // A state nobody read is at least unknown: its reason stands unless a signal is worse.
    const level = worstLevel([...(session.unread ? ['unknown' as const] : []), ...signals.map((s) => s.level)]);
    const worst = level === 'ok' ? undefined : signals.find((s) => s.level === level);
    const reason = worst?.reason ?? session.unread ?? 'ok';
    return { ...base, level, reason, ...(worst?.fix ? { fix: worst.fix } : {}), signals };
  } finally {
    deadline.clear();
  }
}
