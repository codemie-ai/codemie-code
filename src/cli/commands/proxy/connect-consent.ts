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
import { readAnswer, writeAnswer, type AnswerKey } from '@/agents/core/evidence/project-consent.js';
import { listConsents } from '@/agents/core/evidence/consent-store.js';
import { apiIdentity, ownerHash } from '@/agents/core/evidence/api-identity.js';
import { backgroundDestination, spoolSegment } from '../shared/analytics-collection/destination.js';
import { RESEND_COMMAND } from './analytics-targets.js';
import { ToolExecutionError } from '@/utils/errors.js';
import { isDaemonAlive, isOlderDaemon, readState, stopDaemon, type DaemonState } from './daemon-manager.js';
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

/** How a live daemon treats a stored "no", with the state of the daemon it was judged from. */
type RefusalStep = { step: 'applies' } | { step: 'older'; state: DaemonState } | { step: 'none' };

/**
 * How a live daemon treats a stored "no": `applies` for one that enforces this CLI's consent answers (its next tick
 * stops and deletes what the answer refuses); `older` for one that cannot (an older CLI's, or one of the same version
 * without the consent protocol marker: `isOlderDaemon`); `none` with no daemon alive.
 */
async function daemonRefusalStep(): Promise<RefusalStep> {
  const state = await readState();
  if (state === null || !(await isDaemonAlive(state))) return { step: 'none' };
  return (await isOlderDaemon(state)) ? { step: 'older', state } : { step: 'applies' };
}

/**
 * Stops a daemon that cannot enforce a stored "no". It is killed outright, not sent SIGTERM: on SIGTERM an older
 * daemon runs a final spool flush that checks sessions only against `work-consent.json`, and an all-folders entry a
 * plain `consent revoke` keeps would let it send sessions of the refused project before they are deleted here. Its
 * other shutdown work is picked up by the daemon started after the refusal. Throws when a daemon is still alive
 * afterwards: the withdrawal is not enforced while it runs.
 */
async function stopIncompatibleDaemon(): Promise<void> {
  await stopDaemon({ graceful: false });
  const after = await readState();
  if (after !== null && (await isDaemonAlive(after))) {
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
    const message = error instanceof Error ? error.message : String(error);
    throw new ToolExecutionError('proxy-daemon', `the refusal was applied but the proxy daemon did not start again: ${message}; run codemie proxy start`);
  }
}

/**
 * The segment of the background destination when it is `key`'s environment and owner: its sessions without a
 * destination record and its held batches are background ones. Undefined otherwise (the spool root only).
 */
async function refusalSegment(key: AnswerKey): Promise<string | undefined> {
  const destination = await backgroundDestination();
  if (!destination?.environmentUrl.trim() || !destination.owner.trim()) return undefined;
  try {
    const same = apiIdentity(destination.environmentUrl) === key.api_identity && ownerHash(destination.owner) === key.owner_hash;
    return same ? spoolSegment(destination) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Stores the "no" for `key` and applies it to what is already held. A live daemon that enforces the answer itself is
 * left to do it on its next tick. With no daemon alive, the answer is stored, then the held governed background
 * sessions it covers are stopped and deleted here, under the daemon lock (so no daemon starts meanwhile) and each under
 * its session lock — best effort: a failure is logged, and the next tick of a daemon of this CLI applies the answer.
 * A live daemon that cannot enforce the answer (`isOlderDaemon`) is killed under the daemon lock before the answer is
 * stored, so no "no" is recorded while a daemon that ignores it can still send; then the held sessions are deleted here
 * and the current daemon is started from the old one's state before this returns. On that path nothing is swallowed: a
 * daemon lock that times out or a daemon that cannot be stopped throws with no answer stored, and a daemon that cannot
 * be started again throws after it, so no withdrawal is confirmed while it is not enforced.
 */
export async function storeRefusal(key: AnswerKey): Promise<void> {
  const first = await daemonRefusalStep();
  if (first.step !== 'older') await writeAnswer(key, 'no');
  if (first.step === 'applies') return;
  const run = async (): Promise<void> => {
    const segment = await refusalSegment(key);
    await withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
      const current = await daemonRefusalStep();
      if (current.step === 'older') await stopIncompatibleDaemon();
      if (first.step === 'older') await writeAnswer(key, 'no');
      if (current.step === 'applies') return;
      const { applyRefusals } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/consent-refusal.js');
      await applyRefusals({ owner_hash: key.owner_hash, api_identity: key.api_identity }, segment ? { segment } : {});
      if (current.step === 'older') await restartAfterRefusal(current.state);
    });
  };
  if (first.step === 'older') {
    await run();
    return;
  }
  try {
    await run();
  } catch (error) {
    logger.debug('[proxy] Held sessions of the refused project were not deleted now; the daemon does it on its next tick',
      ...sanitizeLogArgs({ error: error instanceof Error ? error.message : String(error) }));
  }
}

/**
 * Records `answer` for `key` (the destination connect saved). Runs once Claude Code settings are written. A "no" is the
 * decline of the consent question, stored by `storeRefusal`: what it refuses is stopped and deleted, and a daemon that
 * cannot enforce it is replaced before the answer is stored; a replacement that fails is a failed result.
 * A failure is reported in the returned result rather than thrown, with the command that records the answer afterwards.
 */
export async function recordConnectConsent(key: AnswerKey, answer: 'yes' | 'no'): Promise<TargetResult> {
  try {
    if (answer === 'yes') {
      await writeAnswer(key, 'yes');
      console.log(chalk.green('✓ Analytics from personal Claude subscriptions will be sent for this project, in every folder (applies to new sessions only).'));
      console.log(chalk.dim(`  Sessions already held for lack of consent: ${RESEND_COMMAND}`));
    } else {
      await storeRefusal(key);
      printStoredNoLine();
    }
    return { label: WORK_CONSENT_LABEL, ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('[proxy] Failed to record the consent answer', ...sanitizeLogArgs({ error: message }));
    console.log(chalk.yellow(`  Could not record the answer about analytics from personal Claude subscriptions: ${message}`));
    console.log(`  ${renderHint({ reason: 'the answer was not recorded', command: answer === 'yes' ? CONSENT_GRANT_COMMAND : REVOKE_COMMAND })}`);
    return { label: WORK_CONSENT_LABEL, ok: false, error: message };
  }
}
