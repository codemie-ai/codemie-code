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
import { isDaemonAlive, isOlderDaemon, readState } from './daemon-manager.js';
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
const FILES_LEFT_TEXT = "stopped; its held data is removed on the proxy's next pass or expires within 24 hours";
const NOT_STOPPED_TEXT = `not stopped yet: run \`${REVOKE_COMMAND}\` again before granting consent`;

/**
 * A live daemon started by an older CLI: it does not know a stored "no" and may still send. False with no daemon
 * alive, one of this CLI's version, or a state that cannot be read.
 */
async function olderDaemonAlive(): Promise<boolean> {
  try {
    const state = await readState();
    return state !== null && (await isDaemonAlive(state)) && (await isOlderDaemon(state));
  } catch {
    return false;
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
 * `stopped`: every held session the "no" covers is stopped and its held data deleted; `files_left`: all are stopped,
 * the data of some is still there; `not_stopped`: some session may still be released by a later yes.
 */
export type RefusalReport = 'stopped' | 'files_left' | 'not_stopped';

/**
 * Applies a just-stored "no" for `key` to what is already held, before it returns and whatever daemon runs: the held
 * governed background sessions the answer covers are stopped, then deleted (`refuseProject`). It prints one line per
 * session that is not both, and one for a walk that did not run to its end. An older daemon keeps running without
 * knowing the answer, so the line that says how to replace it is printed. Never throws.
 */
async function applyRefusal(key: AnswerKey): Promise<RefusalReport> {
  let results: RefusalResult[] | undefined;
  try {
    const segment = await refusalSegment(key);
    const { refuseProject } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/consent-refusal.js');
    results = await refuseProject({ owner_hash: key.owner_hash, api_identity: key.api_identity }, key.project, segment ? { segment } : {});
  } catch (error) {
    logger.debug('[proxy] The held sessions of the refused project were not walked',
      ...sanitizeLogArgs({ error: error instanceof Error ? error.message : String(error) }));
  }
  const left = (results ?? []).filter((r) => r.outcome !== 'deleted');
  for (const r of left) {
    console.log(chalk.yellow(`  ${sanitizeDisplayText(r.sessionId)}: ${r.outcome === 'files_left' ? FILES_LEFT_TEXT : NOT_STOPPED_TEXT}`));
  }
  if (!results) console.log(chalk.yellow(`  Held sessions of this project: ${NOT_STOPPED_TEXT}`));
  if (await olderDaemonAlive()) {
    console.log(chalk.yellow(`  ${renderHint({
      reason: 'The running proxy daemon was started by an older CLI and does not know this answer: it may still send until it is replaced',
      command: 'codemie proxy restart',
    })}`));
  }
  if (!results || left.some((r) => r.outcome === 'not_stopped')) return 'not_stopped';
  return left.length > 0 ? 'files_left' : 'stopped';
}

/** Stores the "no" for `key`, then stops and deletes what it refuses. Throws only when the answer cannot be written. */
export async function refuseConsent(key: AnswerKey): Promise<RefusalReport> {
  await writeAnswer(key, 'no');
  return applyRefusal(key);
}

/**
 * Records `answer` for `key` (the destination connect saved). Runs once Claude Code settings are written. A "no" is the
 * decline of the consent question: the step itself stops and deletes what it refuses before it returns
 * (`refuseConsent`), and fails when a held session could not be stopped. A failure is reported in the returned result
 * rather than thrown; one to write the answer names the command that records it afterwards.
 */
export async function recordConnectConsent(key: AnswerKey, answer: 'yes' | 'no'): Promise<TargetResult> {
  try {
    if (answer === 'yes') {
      await writeAnswer(key, 'yes');
      console.log(chalk.green('✓ Analytics from personal Claude subscriptions will be sent for this project, in every folder (applies to new sessions only).'));
      console.log(chalk.dim(`  Sessions already held for lack of consent: ${RESEND_COMMAND}`));
    } else {
      const report = await refuseConsent(key);
      printStoredNoLine();
      if (report === 'not_stopped') return { label: WORK_CONSENT_LABEL, ok: false, error: 'held sessions were not stopped' };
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
