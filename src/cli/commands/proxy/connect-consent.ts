/**
 * The consent step of `codemie proxy connect --claude-otlp`: one answer, yes or no, per project + environment + login
 * owner of the background destination connect saves, valid in every folder (`evidence/project-consent.ts`). Connect
 * reads the stored answer and the old all-folders agreement it carries over, and records the answer once Claude Code
 * settings are written. `work-consent.json` is never written here. Kept apart from `connect-orchestrator.ts`, which
 * owns the multi-target daemon lifecycle.
 */
import chalk from 'chalk';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { renderHint } from '@/utils/hint.js';
import { sanitizeDisplayText } from '@/utils/project-binding.js';
import { readAnswer, writeAnswer, type AnswerKey } from '@/agents/core/evidence/project-consent.js';
import { listConsents } from '@/agents/core/evidence/consent-store.js';
import { apiIdentity, ownerHash } from '@/agents/core/evidence/api-identity.js';
import type { RefusalResult } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/consent-refusal.js';
import { backgroundDestination, spoolSegment } from '../shared/analytics-collection/destination.js';
import { RESEND_COMMAND } from './analytics-targets.js';
import { ToolExecutionError, createErrorContext } from '@/utils/errors.js';
import { isDaemonAlive, lacksConsentProtocol, readState, stopDaemon, type DaemonState } from './daemon-manager.js';
import { isProfileDaemon } from './daemon-mode.js';
import { DAEMON_LOCK_COMMAND_BUDGET_MS, withDaemonLock } from './daemon-lock.js';
import type { TargetResult } from './connect-orchestrator.js';

/** The label of the consent step in the connect summary. */
export const WORK_CONSENT_LABEL = 'Personal subscription analytics';

/** The one command that turns a stored "no" (or no answer) into a yes for the chosen project. */
export const CONSENT_GRANT_COMMAND = 'codemie proxy analytics consent grant';

const REVOKE_COMMAND = 'codemie proxy analytics consent revoke';

/**
 * What connect finds for the destination: a stored answer, none (with whether an old all-folders agreement of the same
 * owner and environment carries over as a yes), or an answers record that cannot be read.
 */
export type ConnectConsentState =
  | { kind: 'yes' }
  | { kind: 'no' }
  | { kind: 'none'; carryOver: boolean }
  | { kind: 'unreadable' };

/**
 * The consent state of `key`. An answer always wins; with none, an all-folders entry in `work-consent.json` for the
 * key's owner and environment is a carry-over (a folder-only entry never is). An unreadable `work-consent.json` carries
 * nothing over.
 */
export async function readConnectConsent(key: AnswerKey): Promise<ConnectConsentState> {
  const answer = await readAnswer(key);
  if (answer === 'unreadable') return { kind: 'unreadable' };
  if (answer !== 'none') return { kind: answer.answer };
  const listed = await listConsents({ owner_hash: key.owner_hash, api_identity: key.api_identity });
  return { kind: 'none', carryOver: listed.kind === 'ok' && listed.entries.some((e) => e.all_folders === true) };
}

/** The line connect prints while a "no" stands for the chosen project: these sessions are not reported, and how to change it. */
export function printStoredNoLine(): void {
  console.log(`  ${renderHint({ reason: 'Analytics from personal Claude subscriptions are not reported for this project', command: CONSENT_GRANT_COMMAND })}`);
}

/** What a stored "no" did to a session it stopped but could not delete, and to one it could not stop. */
const FILES_LEFT_TEXT = `stopped, nothing of it is sent; its held data is still on disk: run \`${REVOKE_COMMAND}\` again to delete it`;
const NOT_STOPPED_TEXT = `not stopped yet: run \`${REVOKE_COMMAND}\` again before granting consent`;

/**
 * The state of a live daemon that cannot enforce a stored "no": its consent protocol is missing or below this CLI's
 * (`lacksConsentProtocol`), whatever its version. It may still send. Null with no daemon alive, one that enforces the
 * answer (an earlier version at the current protocol included: it is not interrupted), a local daemon (it holds no
 * consent protocol and sends nothing), or a state that cannot be read.
 */
async function olderDaemonState(): Promise<DaemonState | null> {
  try {
    const state = await readState();
    return state !== null && isProfileDaemon(state) && (await isDaemonAlive(state)) && lacksConsentProtocol(state) ? state : null;
  } catch {
    return null;
  }
}

/**
 * Stops a daemon that cannot enforce a stored "no". It is killed outright, not sent SIGTERM: on SIGTERM an older
 * daemon runs a final spool flush that checks sessions only against `work-consent.json`, and an all-folders entry a
 * plain `consent revoke` keeps would let it send sessions of the refused project before they are deleted here. Its
 * other shutdown work is picked up by the daemon started after the refusal. Throws when its process is still alive
 * afterwards (`stopDaemon` answers false): the withdrawal is not enforced while it runs.
 */
async function stopIncompatibleDaemon(): Promise<void> {
  if (!(await stopDaemon({ graceful: false }))) {
    throw new ToolExecutionError('proxy-daemon', 'the running proxy daemon could not be stopped, so the withdrawal is not enforced yet');
  }
}

/**
 * Starts the current daemon from the state of the one stopped for a refusal. A state without a target to start from
 * leaves the daemon stopped and says how to start it; a start that fails throws.
 */
async function restartAfterRefusal(state: DaemonState): Promise<void> {
  const { isRestartableState, startFromState } = await import('./otlp-cold-start.js');
  if (!isRestartableState(state)) {
    console.log(chalk.yellow(`  ${renderHint({
      reason: 'The proxy daemon could not enforce this answer and was stopped',
      command: 'codemie proxy start',
    })}`));
    return;
  }
  try {
    await startFromState(state, state.port);
  } catch (error) {
    // The error thrown below carries only the message: the original type, stack and context go to the log here.
    logger.error('[proxy] The proxy daemon did not start again after a consent refusal', ...sanitizeLogArgs(createErrorContext(error)));
    const message = error instanceof Error ? error.message : String(error);
    throw new ToolExecutionError('proxy-daemon', `the proxy daemon did not start again after the refusal was applied: ${message}; run codemie proxy start`);
  }
}

/**
 * The segment of the background destination when it is `key`'s environment and owner: its sessions without a
 * destination record and its held batches are background ones. Undefined when the destination names another
 * environment or owner, or neither (the spool root only). Throws when the destination cannot be read or compared: its
 * segment may hold sessions the answer covers.
 */
async function refusalSegment(key: AnswerKey): Promise<string | undefined> {
  const destination = await backgroundDestination();
  if (!destination) throw new Error('The background destination cannot be read');
  if (!destination.environmentUrl.trim() || !destination.owner.trim()) return undefined;
  const same = apiIdentity(destination.environmentUrl) === key.api_identity && ownerHash(destination.owner) === key.owner_hash;
  return same ? spoolSegment(destination) : undefined;
}

/**
 * A session id as a printed line names it. One the sanitizing would change is not shown: two such ids could print as
 * one name.
 */
const sessionSubject = (sessionId: string): string =>
  sanitizeDisplayText(sessionId) === sessionId ? sessionId : 'A held session with an unprintable id';

/**
 * Applies a just-stored "no" for `key` to what is already held, before it returns and whatever daemon runs: the held
 * governed background sessions the answer covers are stopped, then deleted (`refuseProject`). It prints one line per
 * session that is not both, and one for a walk that did not run to its end. A daemon that cannot enforce the answer
 * and is still running (one that came up after `refuseConsent` checked) does not know it, so the line that says how to
 * replace it is printed. Answers whether every such session is stopped: after a false a later yes may still release
 * one. Never throws.
 */
async function applyRefusal(key: AnswerKey): Promise<boolean> {
  let results: RefusalResult[] | undefined;
  try {
    const segment = await refusalSegment(key);
    const { refuseProject } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/consent-refusal.js');
    results = await refuseProject({ owner_hash: key.owner_hash, api_identity: key.api_identity }, key.project, segment ? { segment } : {});
  } catch (error) {
    logger.debug('[proxy] The held sessions of the refused project were not walked',
      ...sanitizeLogArgs({ error: error instanceof Error ? error.message : String(error) }));
  }
  const left = (results ?? []).filter((result) => result.outcome !== 'deleted');
  for (const result of left) {
    console.log(chalk.yellow(`  ${sessionSubject(result.sessionId)}: ${result.outcome === 'files_left' ? FILES_LEFT_TEXT : NOT_STOPPED_TEXT}`));
  }
  if (!results) console.log(chalk.yellow(`  Held sessions of this project: ${NOT_STOPPED_TEXT}`));
  if (await olderDaemonState()) {
    console.log(chalk.yellow(`  ${renderHint({
      reason: 'The running proxy daemon was started by an older CLI and does not know this answer: it may still send until it is replaced',
      command: 'codemie proxy restart',
    })}`));
  }
  return results !== undefined && left.every((result) => result.outcome !== 'not_stopped');
}

/**
 * Stores the "no" for `key`, then stops and deletes what it refuses. A live daemon that cannot enforce the answer
 * (`olderDaemonState`) is killed under the daemon lock before the answer is stored, so no "no" is recorded while a
 * daemon that ignores it can still send; the held sessions are then refused here and the current daemon is started
 * from the old one's state before this returns. Answers whether every held session the "no" covers is stopped: after
 * a false a later yes may still release one. Throws when the answer cannot be written, and on the replacement path when
 * the daemon lock times out or the daemon cannot be stopped (nothing stored then) or started again.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function refuseConsent(key: AnswerKey): Promise<boolean> {
  if (!(await olderDaemonState())) {
    await writeAnswer(key, 'no');
    return applyRefusal(key);
  }
  return withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
    const older = await olderDaemonState();
    if (older) await stopIncompatibleDaemon();
    await writeAnswer(key, 'no');
    const stopped = await applyRefusal(key);
    if (older) await restartAfterRefusal(older);
    return stopped;
  });
}

/** Whether `answer` is what the answers record holds for `key`; false when it cannot be read. */
async function storedAnswerIs(key: AnswerKey, answer: 'yes' | 'no'): Promise<boolean> {
  try {
    const stored = await readAnswer(key);
    return stored !== 'unreadable' && stored !== 'none' && stored.answer === answer;
  } catch {
    return false;
  }
}

/**
 * Records `answer` for `key` (the destination connect saved). Runs once Claude Code settings are written. A "no" is the
 * decline of the consent question: the step itself stops and deletes what it refuses before it returns
 * (`refuseConsent`), and fails when a held session could not be stopped: the line that names the grant command is
 * then left out, since a grant could release that session. A daemon that cannot enforce the "no" is replaced before
 * the answer is stored; a replacement that fails is a failed result. A failure is reported in the returned result
 * rather than thrown; one to write the answer names the command that records it afterwards, and one after the "no" is
 * stored (the replaced daemon did not start again) says the answer was recorded.
 */
export async function recordConnectConsent(key: AnswerKey, answer: 'yes' | 'no'): Promise<TargetResult> {
  try {
    if (answer === 'yes') {
      await writeAnswer(key, 'yes');
      console.log(chalk.green('✓ Analytics from personal Claude subscriptions will be sent for this project, in every folder.'));
      console.log(chalk.dim(`  Sessions already held for lack of consent: ${RESEND_COMMAND}`));
    } else {
      if (!(await refuseConsent(key))) return { label: WORK_CONSENT_LABEL, ok: false, error: 'held sessions were not stopped' };
      printStoredNoLine();
    }
    return { label: WORK_CONSENT_LABEL, ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (answer === 'no' && (await storedAnswerIs(key, 'no'))) {
      // Stored and applied, but the daemon replaced for it did not start again: the error names what to run.
      logger.warn('[proxy] The consent refusal was recorded but its follow-up failed', ...sanitizeLogArgs({ error: message }));
      console.log(chalk.yellow(`  The answer about analytics from personal Claude subscriptions was recorded. ${message}`));
      return { label: WORK_CONSENT_LABEL, ok: false, error: message };
    }
    logger.warn('[proxy] Failed to record the consent answer', ...sanitizeLogArgs({ error: message }));
    console.log(chalk.yellow(`  Could not record the answer about analytics from personal Claude subscriptions: ${message}`));
    console.log(`  ${renderHint({ reason: 'the answer was not recorded', command: answer === 'yes' ? CONSENT_GRANT_COMMAND : REVOKE_COMMAND })}`);
    return { label: WORK_CONSENT_LABEL, ok: false, error: message };
  }
}
