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
import { RESEND_COMMAND } from './analytics-targets.js';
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
 * Records `answer` for `key` (the destination connect saved). Runs once Claude Code settings are written. A "no" is the
 * decline of the consent question; the deletion of what it refuses is wired here, on the "no" path, by the refusal step.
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
