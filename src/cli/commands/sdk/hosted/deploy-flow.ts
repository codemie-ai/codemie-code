import { createHash, randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { Readable } from 'node:stream';
import {
  ApiError,
  InvalidRequestError,
  NotManagerError,
  RevisionConflictError,
  UnsupportedArtifactError,
  UploadTooLargeError,
  ValidationTimeoutError,
  type HostedApplicationCreateRequest,
  type HostedApplicationService,
  type HostedApplicationUploadReceipt,
  type HostedApplicationValidationOutcome,
  type HostedApplicationValidationReport,
  type HostedApplicationVersionStart,
} from 'codemie-sdk';
import { isGenericNetworkFailure } from '@/cli/commands/sdk/utils/cli-utils.js';
import { CodeMieError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { describeHostedRefusal } from './errors.js';

const CMD = 'codemie sdk hosted-apps';
/** How long a cancel may take before deploy stops waiting and prints the cancel command. */
const CANCEL_WAIT_MS = 10_000;
/** A cancel refused with a revision conflict is not tried again this close to the end of that window. */
const CANCEL_RETRY_MARGIN_MS = 1_000;
/** The pauses before each new try of a cancel refused with a revision conflict; the last one repeats. */
const CANCEL_BACKOFF_MS = [250, 500, 1_000];
/** Longest wait for a transfer torn down by a signal to settle before the first cancel. */
const TRANSFER_SETTLE_MS = 2_000;
const BUSY_CODE = 'VALIDATION_CONCURRENCY_LIMIT';
/** At most this many report pages of warnings are read for an accepted version. */
const WARNING_PAGES = 5;
/** Refusals the SDK raises before sending anything: they carry no status, yet are no network failure. */
const LOCAL_REFUSALS = [UnsupportedArtifactError, UploadTooLargeError, InvalidRequestError, NotManagerError];
/** Node's codes for a request that got no answer; any other code (EACCES, ENOENT...) is a local failure. */
const TRANSPORT_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN']);

/** What the upload steps need from deploy; injected so tests drive them with a fake service and timers. */
export interface DeployDeps {
  hosted: HostedApplicationService;
  /** Called with each id as soon as it exists. */
  emit(ids: { app_id?: string; version_id?: string }): void;
  /** One progress or failure line for the user. */
  log(line: string): void;
  sleep(ms: number): Promise<void>;
  /** Extra context for describing a refusal on an existing app (whether the caller created it); absent in tests. */
  refusalContext?(appId: string, error: unknown): Promise<{ appId?: string; callerCreatedApp?: boolean }>;
}

export interface UploadRequest {
  app: { id: string } | { create: HostedApplicationCreateRequest };
  artifact: Buffer;
  filename: string;
  routing: 'static' | 'spa_history';
  siteRootHint?: string;
  entryHint?: string;
  timeoutSec: number;
  pollSec: number;
  /** The input as the user typed it, for the "deploy again" hint; `<path>` when absent. */
  inputPath?: string;
}

export type UploadOutcome =
  | { status: 'queued'; appId: string; versionId: string; deadline: number }
  | {
      /** `timeout`: `timeoutSec` ran out before the upload was complete. */
      status: 'failed' | 'interrupted' | 'timeout';
      appId?: string;
      versionId?: string;
      error?: unknown;
      /** The line logged for the failure, with the refusal context applied. */
      failureText?: string;
      canceled: boolean;
    };

export interface SettleRequest {
  appId: string;
  versionId: string;
  timeoutSec: number;
  /**
   * When the whole deploy wait ends (epoch ms): the wait gets what is left of it. Absent (the `--version`
   * path), the wait gets the full `timeoutSec`.
   */
  deadline?: number;
  /** Make the version live once it is accepted. */
  activate: boolean;
  /** With `entry`: configure a version that awaits a site root and entry choice before waiting. */
  siteRoot?: string;
  entry?: string;
  /** Routing of that configuration: single-page when true, static when false; unset, the version's own. */
  spa?: boolean;
}

interface SettleIds {
  appId: string;
  versionId: string;
}

export type SettleOutcome =
  | (SettleIds & { status: 'accepted'; activated: boolean; warnings: string[] })
  | (SettleIds & { status: 'failed' | 'rejected'; reasons: string[] })
  | (SettleIds & { status: 'awaiting_configuration'; roots: string[]; entries: string[] })
  | (SettleIds & { status: 'canceled' | 'timeout' | 'interrupted' });

/** Port of the SDK's `artifactKindOf` (`hosted_application.ts`). */
function artifactKindOf(filename: string): 'html' | 'zip' {
  const extension = extname(filename).toLowerCase();
  if (extension === '.html' || extension === '.htm') return 'html';
  if (extension === '.zip') return 'zip';
  throw new UnsupportedArtifactError(
    `Unsupported artifact "${filename}": only .html, .htm and .zip files can be hosted`,
  );
}

function platformCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * A failure that got no HTTP answer: the SDK's response-less shape, or a plain error with no status that
 * carries one of Node's transport codes.
 */
function isNetworkFailure(error: unknown): boolean {
  if (error instanceof ApiError) {
    const status = error.statusCode;
    if (status !== undefined) return isGenericNetworkFailure(error, status);
    return platformCode(error) === undefined && !LOCAL_REFUSALS.some((type) => error instanceof type);
  }
  if (!(error instanceof Error)) return false;
  const { status, statusCode, response } = error as Error & { status?: unknown; statusCode?: unknown; response?: unknown };
  const code = platformCode(error);
  return status === undefined && statusCode === undefined && response === undefined && code !== undefined && TRANSPORT_CODES.has(code);
}

/** One plain line for a failure; never the idempotency key. */
export function describeFailure(
  error: unknown,
  appId?: string,
  ctx: { callerCreatedApp?: boolean } = {},
): string {
  const refusal = describeHostedRefusal(error, { appId, ...ctx });
  if (refusal !== null) return refusal;
  const message = error instanceof Error ? error.message : String(error);
  return isNetworkFailure(error) ? `Network error: ${message}` : message;
}

/**
 * Describe a failure on an app. The upload-limit refusal names the app's creator when the caller is not
 * it: an app this deploy created has the caller as creator; for an existing one `deps.refusalContext`
 * looks it up (a failed lookup leaves the generic wording).
 */
export async function describeDeployFailure(
  deps: DeployDeps,
  error: unknown,
  appId: string | undefined,
  createdHere: boolean,
): Promise<string> {
  if (appId === undefined || (error as { code?: unknown } | null)?.code !== 'UPLOAD_CONCURRENCY_LIMIT') {
    return describeFailure(error, appId);
  }
  if (createdHere) return describeFailure(error, appId, { callerCreatedApp: true });
  try {
    const ctx = await deps.refusalContext?.(appId, error);
    return describeFailure(error, ctx?.appId ?? appId, { callerCreatedApp: ctx?.callerCreatedApp });
  } catch {
    return describeFailure(error, appId);
  }
}

/** The line for an app that was created but has no version: deploy the same input to it. */
export function redeployHint(appId: string, inputPath?: string): string {
  const shown = inputPath === undefined ? '<path>' : /\s/.test(inputPath) ? JSON.stringify(inputPath) : inputPath;
  return `App ${appId} was created but has no version yet. Deploy to it with: ${CMD} deploy ${shown} --app ${appId}`;
}

/** Resolves when `signal` aborts; `dispose` drops the listener. */
function whenAborted(signal: AbortSignal): { promise: Promise<void>; dispose(): void } {
  let onAbort: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    onAbort = () => resolve();
  });
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  return { promise, dispose: () => signal.removeEventListener('abort', onAbort) };
}

/** Sleep `ms`, cut short by `signal`; throws when the signal aborted. */
async function pause(deps: DeployDeps, ms: number, signal: AbortSignal): Promise<void> {
  const aborted = whenAborted(signal);
  try {
    await Promise.race([deps.sleep(ms), aborted.promise]);
  } finally {
    aborted.dispose();
  }
  signal.throwIfAborted();
}

/** The upload's signal: see {@link uploadSignal}. */
interface UploadSignal {
  signal: AbortSignal;
  /** Whether the timer, not a user signal, aborted it. */
  timedOut(): boolean;
  /** Stop the timer; the signal then aborts only on a user signal. */
  stopTimer(): void;
  /** Stop the timer and drop the listener on the user signal. */
  dispose(): void;
}

/** One signal for the upload: it aborts on `outer` (a user signal) or once `ms` have passed. */
function uploadSignal(outer: AbortSignal, ms: number): UploadSignal {
  const controller = new AbortController();
  let expired = false;
  const timer = setTimeout(() => {
    if (controller.signal.aborted) return;
    expired = true;
    controller.abort(new Error(`The upload did not finish within ${ms / 1000} s`));
  }, ms);
  // The upload's own requests keep the process alive; this timer alone must not.
  timer.unref?.();
  const onAbort = (): void => controller.abort(outer.reason);
  if (outer.aborted) onAbort();
  else outer.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    timedOut: () => expired,
    stopTimer: () => clearTimeout(timer),
    dispose: () => {
      clearTimeout(timer);
      outer.removeEventListener('abort', onAbort);
    },
  };
}

/**
 * Await a create, start or complete request, cut short by `signal`, so neither the deadline nor a user
 * signal waits on a stalled request. The SDK cannot stop the request itself, so after an abort it gets up
 * to 2 s to settle: a value that comes in goes to `onLate` (a started version is then still canceled), and
 * one that never comes leaves the outcome unknown, so `unknown` is logged to say what to check. The
 * signal's reason is thrown either way.
 */
async function awaitStep<T>(
  deps: DeployDeps,
  step: Promise<T>,
  signal: AbortSignal,
  late: { onLate?: (value: T) => void; unknown?: string } = {},
): Promise<T> {
  // A rejection after an abort is not a second failure.
  step.catch(() => undefined);
  const aborted = whenAborted(signal);
  try {
    const first = await Promise.race([step.then((value) => ({ value })), aborted.promise.then(() => null)]);
    if (first) return first.value;
  } finally {
    aborted.dispose();
  }
  const settled = await Promise.race([
    step.then(
      (value) => ({ value }),
      () => ({ failed: true }),
    ),
    deps.sleep(TRANSFER_SETTLE_MS).then(() => null),
  ]);
  if (settled && 'value' in settled) late.onLate?.(settled.value);
  else if (settled === null && late.unknown) deps.log(late.unknown);
  throw signal.reason;
}

/** Run a create, start or complete step; a network failure replays it once, with the same options (and key). */
async function withReplay<T>(step: () => Promise<T>, what: string): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (!isNetworkFailure(error)) throw error;
    logger.debug('Hosted deploy step replayed after a network failure', ...sanitizeLogArgs({ step: what }));
    return step();
  }
}

/**
 * Send the artifact; an abort destroys the body and wins over the transfer's own rejection, and leaves
 * the still-settling request in `progress.transferring` for the cancel to wait on.
 */
async function transfer(
  deps: DeployDeps,
  appId: string,
  started: HostedApplicationVersionStart,
  artifact: Buffer,
  signal: AbortSignal,
  progress: UploadProgress,
): Promise<HostedApplicationUploadReceipt> {
  const body = Readable.from([artifact]);
  const sending = deps.hosted.uploadArtifact(appId, started.version_id, body, {
    upload_etag: started.upload_etag,
    generation: started.generation,
  });
  // The transfer's own rejection after an abort is the torn-down body, not a second failure.
  sending.catch(() => undefined);
  const aborted = whenAborted(signal);
  try {
    const sent = await Promise.race([sending.then((receipt) => ({ receipt })), aborted.promise.then(() => null)]);
    if (sent === null) {
      body.destroy();
      progress.transferring = sending.then(
        () => undefined,
        () => undefined,
      );
      throw signal.reason;
    }
    return sent.receipt;
  } finally {
    aborted.dispose();
  }
}

/**
 * Complete the upload; the "wait for a running check" refusal keeps the version and retries every poll
 * until `deadline`, the end of the deploy's one --timeout, which then also bounds the validation wait.
 */
async function complete(
  deps: DeployDeps,
  req: UploadRequest,
  appId: string,
  started: HostedApplicationVersionStart,
  sha256: string,
  versionEtag: string,
  signal: AbortSignal,
  deadline: number,
): Promise<void> {
  let announced = false;
  for (;;) {
    const options = { if_match: versionEtag, idempotency_key: randomUUID() };
    try {
      await withReplay(
        () =>
          deps.hosted.completeVersion(
            appId,
            started.version_id,
            { upload_id: started.upload_id, sha256, generation: started.generation },
            options,
          ),
        'complete',
      );
      return;
    } catch (error) {
      if (platformCode(error) !== BUSY_CODE) throw error;
      if (!announced) {
        announced = true;
        deps.log(
          `Too many checks are running. Version ${started.version_id} is kept; trying again every ${req.pollSec} s until the ${req.timeoutSec} s timeout.`,
        );
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        deps.log(`No check finished within ${req.timeoutSec} s.`);
        throw error;
      }
      await pause(deps, Math.min(req.pollSec * 1000, left), signal);
    }
  }
}

/**
 * Cancel with the version's current etag: no `if_match` is passed, so the SDK reads the version right
 * before each cancel, as the cancel command does. A transfer torn down by a signal can still move the
 * revision on the platform after that read, so the cancel first waits (at most 2 s) for that transfer
 * to settle, and a revision conflict is tried again after 250 ms, 500 ms, then every 1 s. Any other
 * refusal, or a conflict with no time left before `deadline`, is thrown.
 */
async function cancelCurrent(
  deps: DeployDeps,
  appId: string,
  versionId: string,
  deadline: number,
  transferring: Promise<void> | undefined,
): Promise<void> {
  if (transferring) {
    await Promise.race([transferring, deps.sleep(Math.max(0, Math.min(TRANSFER_SETTLE_MS, deadline - Date.now())))]);
  }
  for (let attempt = 0; ; attempt++) {
    try {
      await deps.hosted.cancelVersion(appId, versionId);
      return;
    } catch (error) {
      const pauseMs = CANCEL_BACKOFF_MS[Math.min(attempt, CANCEL_BACKOFF_MS.length - 1)];
      if (!(error instanceof RevisionConflictError) || Date.now() + pauseMs > deadline) throw error;
      logger.debug('Hosted deploy cancel refused with a revision conflict; trying again', ...sanitizeLogArgs({ versionId, pauseMs }));
      await deps.sleep(pauseMs);
    }
  }
}

/** Cancel the version, waiting at most 10 s; on failure print what to run instead. Returns whether it canceled. */
async function cancel(
  deps: DeployDeps,
  appId: string,
  versionId: string,
  failure: string | undefined,
  transferring?: Promise<void>,
): Promise<boolean> {
  // Tries stop a little before the window ends, so a refusal is reported rather than cut short as a hang.
  const deadline = Date.now() + CANCEL_WAIT_MS - CANCEL_RETRY_MARGIN_MS;
  const canceling = cancelCurrent(deps, appId, versionId, deadline, transferring).then(() => 'canceled' as const);
  canceling.catch(() => undefined);
  try {
    const result = await Promise.race([canceling, deps.sleep(CANCEL_WAIT_MS).then(() => 'hung' as const)]);
    if (result === 'canceled') {
      deps.log(`Canceled version ${versionId}.`);
      return true;
    }
    deps.log(`The cancel of version ${versionId} got no answer within ${CANCEL_WAIT_MS / 1000} s.`);
  } catch (error) {
    const reason = await describeDeployFailure(deps, error, appId, false);
    deps.log(reason === failure ? `Could not cancel version ${versionId}.` : `Could not cancel version ${versionId}: ${reason}`);
  }
  deps.log(`Version ${versionId} may still be open. Cancel it with: ${CMD} cancel ${appId} ${versionId}`);
  return false;
}

/** What an upload has created so far; a failure after start cancels `versionId`. */
interface UploadProgress {
  appId?: string;
  versionId?: string;
  /** A transfer torn down by a signal, settling (never rejecting) once its request ends. */
  transferring?: Promise<void>;
}

/**
 * Start a version of `appId`; a network failure replays it once with the same idempotency key and If-Match.
 * The platform ties a key to the If-Match it came with, so the app's etag is read once here: a replay that
 * read it again would carry the newer revision of a start that went through, and be refused as a conflict.
 */
async function startVersion(
  deps: DeployDeps,
  req: UploadRequest,
  appId: string,
  sha256: string,
): Promise<HostedApplicationVersionStart> {
  const app = await withReplay(() => deps.hosted.getApplication(appId), 'read app');
  // Only a manager gets the etag, as the SDK's own read would find.
  if (!app.etag) throw new NotManagerError('Only a manager of the application can change it');
  const startRequest = {
    filename: req.filename,
    artifact_kind: artifactKindOf(req.filename),
    byte_size: req.artifact.length,
    sha256,
    routing_mode: req.routing,
    site_root_hint: req.siteRootHint,
    entrypoint_hint: req.entryHint,
  };
  const startOptions = { idempotency_key: randomUUID(), if_match: app.etag };
  return withReplay(() => deps.hosted.startVersion(appId, startRequest, startOptions), 'start');
}

/** Create the app; a network failure replays the create once with the same idempotency key, so no second app is made. */
async function createApp(deps: DeployDeps, create: HostedApplicationCreateRequest): Promise<string> {
  const options = { idempotency_key: randomUUID() };
  return (await withReplay(() => deps.hosted.createApplication(create, options), 'create')).id;
}

/**
 * Create the app when asked, then start, transfer and complete a version, recording each id in `progress`.
 * The upload timer bounds create, start and the transfer; complete keeps its own deadline loop, so a
 * retry that lands at the deadline still completes and the version is kept for the checks. A user signal
 * cuts every step short, complete included (see {@link awaitStep}).
 */
async function sendVersion(
  deps: DeployDeps,
  req: UploadRequest,
  progress: UploadProgress,
  upload: UploadSignal,
  deadline: number,
): Promise<Extract<UploadOutcome, { status: 'queued' }>> {
  const { signal } = upload;
  signal.throwIfAborted();
  let appId: string;
  if ('create' in req.app) {
    const announce = (id: string): void => {
      progress.appId = id;
      deps.emit({ app_id: id });
    };
    appId = await awaitStep(deps, createApp(deps, req.app.create), signal, {
      onLate: announce,
      unknown: `The create got no answer before the deploy stopped, so an app may have been made. Check with: ${CMD} list --scope mine`,
    });
    announce(appId);
  } else {
    appId = req.app.id;
    progress.appId = appId;
  }
  signal.throwIfAborted();

  const sha256 = createHash('sha256').update(req.artifact).digest('hex');
  const begin = (version: HostedApplicationVersionStart): void => {
    progress.versionId = version.version_id;
    deps.emit({ version_id: version.version_id });
  };
  const started = await awaitStep(deps, startVersion(deps, req, appId, sha256), signal, {
    onLate: begin,
    unknown: `The start got no answer before the deploy stopped, so a version may have been started. Check with: ${CMD} uploads --app ${appId}`,
  });
  begin(started);
  signal.throwIfAborted();

  const receipt = await transfer(deps, appId, started, req.artifact, signal, progress);
  upload.stopTimer();
  const versionEtag = receipt.version_etag || started.version_etag;
  signal.throwIfAborted();

  // The timer is stopped, so here only a user signal cuts complete short; the version is then canceled.
  await awaitStep(deps, complete(deps, req, appId, started, sha256, versionEtag, signal, deadline), signal);
  signal.throwIfAborted();
  return { status: 'queued', appId, versionId: started.version_id, deadline };
}

/** Why an upload stopped: a failure (with its logged line), a user signal, or the end of `timeoutSec`. */
type UploadStop = { status: 'failed'; error: unknown; text: string } | { status: 'interrupted' | 'timeout' };

/** Log why the upload stopped and return it. */
async function logUploadStop(
  deps: DeployDeps,
  error: unknown,
  appId: string | undefined,
  creating: boolean,
  upload: UploadSignal,
  timeoutSec: number,
): Promise<UploadStop> {
  if (upload.signal.aborted) {
    if (upload.timedOut()) {
      deps.log(`The upload did not finish within ${timeoutSec} s.`);
      return { status: 'timeout' };
    }
    deps.log('Interrupted.');
    return { status: 'interrupted' };
  }
  const text = await describeDeployFailure(deps, error, appId, creating);
  logger.debug(
    'Hosted deploy upload failed',
    ...sanitizeLogArgs({ name: error instanceof Error ? error.constructor.name : typeof error, code: platformCode(error) }),
  );
  deps.log(text);
  return { status: 'failed', error, text };
}

/**
 * Create the app when asked, then start, transfer and complete a version, as the SDK's `uploadVersion`
 * does, emitting each id as soon as it exists. A failure or an abort after start cancels the version.
 * A network failure at create, start or complete replays that step once with the same idempotency key;
 * the "wait for a running check" refusal at complete is retried every `pollSec`. `timeoutSec` bounds the
 * whole deploy from here: a create, start or transfer still running when it ends is stopped like a
 * signal stops it (the started version is canceled), the "running check" retries of complete stop at it,
 * and the returned `deadline` gives the checks what is left. No key is ever logged.
 */
export async function runUpload(deps: DeployDeps, req: UploadRequest, signal: AbortSignal): Promise<UploadOutcome> {
  const creating = 'create' in req.app;
  const progress: UploadProgress = { appId: 'id' in req.app ? req.app.id : undefined };
  const deadline = Date.now() + req.timeoutSec * 1000;
  const upload = uploadSignal(signal, req.timeoutSec * 1000);
  let stop: UploadStop;
  try {
    return await sendVersion(deps, req, progress, upload, deadline);
  } catch (error) {
    stop = await logUploadStop(deps, error, progress.appId, creating, upload, req.timeoutSec);
  } finally {
    upload.dispose();
  }

  const { appId, versionId, transferring } = progress;
  const failureText = stop.status === 'failed' ? stop.text : undefined;
  const canceled =
    appId !== undefined && versionId !== undefined && (await cancel(deps, appId, versionId, failureText, transferring));
  if (creating && appId !== undefined && versionId === undefined) {
    deps.log(redeployHint(appId, req.inputPath));
  }
  return {
    status: stop.status,
    appId,
    versionId,
    error: stop.status === 'failed' ? stop.error : undefined,
    failureText,
    canceled,
  };
}

/** One report item as a plain line: `message (code)`, or whichever of the two it has. */
function itemLine(item: unknown): string {
  if (typeof item === 'string') return item;
  const { message, code } = (item ?? {}) as { message?: unknown; code?: unknown };
  const text = typeof message === 'string' ? message : undefined;
  const name = typeof code === 'string' ? code : undefined;
  return text && name ? `${text} (${name})` : (text ?? name ?? JSON.stringify(item));
}

/** The report's errors as plain lines: `message (code)`, the bare error code when there are none. */
function reasonsOf(report: HostedApplicationValidationReport | undefined): string[] {
  const reasons = (report?.errors ?? []).map(itemLine);
  if (reasons.length === 0 && report?.error_code) reasons.push(report.error_code);
  return reasons;
}

/**
 * The warnings the checks recorded for an accepted version (a missing local file, a load from another
 * site, a restricted capability), page by page from `report` or a fresh read. Best effort: a failed read
 * gives none, so it never stops the deploy.
 */
async function acceptedWarnings(
  deps: DeployDeps,
  req: SettleRequest,
  report: HostedApplicationValidationReport | undefined,
): Promise<string[]> {
  try {
    let page = report ?? (await deps.hosted.getVersionValidation(req.appId, req.versionId));
    const items: unknown[] = [...page.warnings];
    for (let read = 1; typeof page.next_offset === 'number' && read < WARNING_PAGES; read++) {
      page = await deps.hosted.getVersionValidation(req.appId, req.versionId, { offset: page.next_offset });
      items.push(...page.warnings);
    }
    return items.map(itemLine);
  } catch (error) {
    logger.debug(
      'Hosted deploy could not read the warnings of an accepted version',
      ...sanitizeLogArgs({ name: error instanceof Error ? error.constructor.name : typeof error }),
    );
    return [];
  }
}

/**
 * The outcome of a version whose checks are over: an accepted one is activated when asked. Null for a
 * state that can still change (queued, being checked, awaiting configuration).
 */
async function finalOutcome(
  deps: DeployDeps,
  req: SettleRequest,
  state: string,
  report: HostedApplicationValidationReport | undefined,
  signal: AbortSignal,
): Promise<SettleOutcome | null> {
  const ids: SettleIds = { appId: req.appId, versionId: req.versionId };
  if (state === 'accepted') {
    // Read before activating, so the warnings are known whether or not the version goes live.
    const warnings = await acceptedWarnings(deps, req, report);
    if (!req.activate) return { ...ids, status: 'accepted', activated: false, warnings };
    if (signal.aborted) return { ...ids, status: 'interrupted' };
    await deps.hosted.activate(req.appId, { version_id: req.versionId });
    return { ...ids, status: 'accepted', activated: true, warnings };
  }
  if (state === 'failed' || state === 'rejected') {
    return { ...ids, status: state, reasons: reasonsOf(report) };
  }
  if (state === 'canceled') return { ...ids, status: 'canceled' };
  return null;
}

/** The routing the version was uploaded with, which a configuration keeps unless told otherwise. */
async function requestedRouting(deps: DeployDeps, req: SettleRequest): Promise<'static' | 'spa_history'> {
  const version = await deps.hosted.getVersion(req.appId, req.versionId);
  return version.requested_configuration?.routing_mode === 'spa_history' ? 'spa_history' : 'static';
}

/**
 * Choose the site root and entry page of a version that awaits that choice, from its validation report;
 * returns null once configured. A version whose checks are already over is not configured: its outcome
 * is returned as the wait would report it.
 */
async function configure(
  deps: DeployDeps,
  req: SettleRequest,
  siteRoot: string,
  entry: string,
  signal: AbortSignal,
): Promise<SettleOutcome | null> {
  const report = await deps.hosted.getVersionValidation(req.appId, req.versionId);
  const digest = report.candidate_manifest_digest;
  const revision = report.configuration_revision;
  if (report.state !== 'awaiting_configuration' || !digest || revision === null || revision === undefined) {
    if (report.state === 'accepted') deps.log(`Version ${req.versionId} is already accepted; nothing was configured.`);
    const settled = await finalOutcome(deps, req, report.state, report, signal);
    if (settled) return settled;
    throw new CodeMieError(
      `Version ${req.versionId} is ${report.state}, not waiting for a site root and entry choice; nothing was configured.`,
    );
  }
  await deps.hosted.configureVersion(req.appId, req.versionId, {
    site_root: siteRoot,
    entrypoint_path: entry,
    routing_mode: req.spa === undefined ? await requestedRouting(deps, req) : req.spa ? 'spa_history' : 'static',
    candidate_manifest_digest: digest,
    configuration_revision: revision,
  });
  deps.log(`Configured version ${req.versionId}: site root ${siteRoot || '. (top level)'}, entry ${entry}.`);
  return null;
}

/** Wait for validation; null when `signal` aborts first (the SDK wait takes no signal, so it is raced). */
async function waitOrAbort(
  deps: DeployDeps,
  req: SettleRequest,
  waitSec: number,
  signal: AbortSignal,
): Promise<HostedApplicationValidationOutcome | null> {
  const waiting = deps.hosted.waitForValidation(req.appId, req.versionId, { timeout: waitSec });
  // After an abort the wait is left behind; its later rejection is not a failure.
  waiting.catch(() => undefined);
  const aborted = whenAborted(signal);
  try {
    return await Promise.race([waiting, aborted.promise.then(() => null)]);
  } finally {
    aborted.dispose();
  }
}

/**
 * The ending of a deploy: configure the version when a site root and entry are given (a version whose
 * checks are already over is reported as it settled, never configured again), wait for its
 * validation within `timeoutSec` (or what is left of `deadline`), and activate it when it is accepted and `activate` is set. A signal
 * leaves the version as it is (no cancel, no activation). A timeout is an outcome; every other error of
 * the service propagates.
 */
export async function settleVersion(deps: DeployDeps, req: SettleRequest, signal: AbortSignal): Promise<SettleOutcome> {
  const ids: SettleIds = { appId: req.appId, versionId: req.versionId };
  if (signal.aborted) return { ...ids, status: 'interrupted' };
  if (req.siteRoot !== undefined && req.entry !== undefined) {
    const settled = await configure(deps, req, req.siteRoot, req.entry, signal);
    if (settled) return settled;
    if (signal.aborted) return { ...ids, status: 'interrupted' };
  }

  // The wait gets what is left of the one deploy deadline; whole seconds, rounded up.
  const waitSec = req.deadline === undefined ? req.timeoutSec : Math.ceil((req.deadline - Date.now()) / 1000);
  if (waitSec <= 0) {
    deps.log(`No time left to wait for the checks of version ${req.versionId}.`);
    return { ...ids, status: 'timeout' };
  }
  deps.log(`Waiting up to ${waitSec} s for the checks of version ${req.versionId}...`);
  let settled: HostedApplicationValidationOutcome | null;
  try {
    settled = await waitOrAbort(deps, req, waitSec, signal);
  } catch (error) {
    if (error instanceof ValidationTimeoutError) return { ...ids, status: 'timeout' };
    throw error;
  }
  if (settled === null) return { ...ids, status: 'interrupted' };

  const { version, report } = settled;
  const state = version.validation_state;
  const outcome = await finalOutcome(deps, req, state, report, signal);
  if (outcome) return outcome;
  if (state === 'awaiting_configuration') {
    return { ...ids, status: state, roots: report?.roots ?? [], entries: report?.entries ?? [] };
  }
  throw new CodeMieError(`Version ${req.versionId} is ${state}; deploy waits only for a version that is queued or being checked.`);
}
