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
import { isDaemonAlive, isOlderDaemon, readState } from './daemon-manager.js';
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

/**
 * How a live daemon treats a stored "no": `applies` for one of this CLI's version serving a backend (its next tick stops
 * and deletes what the answer refuses); `local` for the local mode's (it has no such step); `older` for one started by
 * an older CLI (it does not know the answer); `none` with no daemon alive.
 */
async function daemonRefusalStep(): Promise<'applies' | 'local' | 'older' | 'none'> {
  const state = await readState();
  if (state === null || !(await isDaemonAlive(state))) return 'none';
  if (state.mode === 'local') return 'local';
  return (await isOlderDaemon(state)) ? 'older' : 'applies';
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
 * Applies a just-stored "no" for `key` to what is already held. A live daemon that applies the answer itself (this
 * CLI's version, serving a backend) is left to do it on its next tick. Otherwise — no daemon, one started by an older
 * CLI, or the local mode's — the held governed background sessions the answer covers are stopped and deleted here,
 * under the daemon lock (so no daemon starts meanwhile) and each under its session lock. An older daemon keeps running
 * without knowing the answer, so the line that says how to replace it is printed. Best effort: a failure is logged,
 * and the next tick of a daemon of this CLI applies the answer.
 */
export async function applyRefusalWithoutDaemon(key: AnswerKey): Promise<void> {
  try {
    if ((await daemonRefusalStep()) === 'applies') return;
    const segment = await refusalSegment(key);
    await withDaemonLock(DAEMON_LOCK_COMMAND_BUDGET_MS, async () => {
      const step = await daemonRefusalStep();
      if (step === 'applies') return;
      const { applyRefusals } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/consent-refusal.js');
      await applyRefusals({ owner_hash: key.owner_hash, api_identity: key.api_identity }, segment ? { segment } : {});
      if (step === 'older') {
        console.log(chalk.yellow(`  ${renderHint({
          reason: 'The running proxy daemon was started by an older CLI and does not know this answer: it may still send until it is replaced',
          command: 'codemie proxy restart',
        })}`));
      }
    });
  } catch (error) {
    logger.debug('[proxy] Held sessions of the refused project were not deleted now; the daemon does it on its next tick',
      ...sanitizeLogArgs({ error: error instanceof Error ? error.message : String(error) }));
  }
}

/**
 * Records `answer` for `key` (the destination connect saved). Runs once Claude Code settings are written. A "no" is the
 * decline of the consent question: what it refuses is stopped and deleted (`applyRefusalWithoutDaemon`).
 * A failure is reported in the returned result rather than thrown, with the command that records the answer afterwards.
 */
export async function recordConnectConsent(key: AnswerKey, answer: 'yes' | 'no'): Promise<TargetResult> {
  try {
    await writeAnswer(key, answer);
    if (answer === 'yes') {
      console.log(chalk.green('✓ Analytics from personal Claude subscriptions will be sent for this project, in every folder (applies to new sessions only).'));
      console.log(chalk.dim(`  Sessions already held for lack of consent: ${RESEND_COMMAND}`));
    } else {
      printStoredNoLine();
      await applyRefusalWithoutDaemon(key);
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
