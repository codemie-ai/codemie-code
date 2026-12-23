/**
 * Claude Code analytics (connected with `--claude-otlp`) steps of `codemie proxy connect`:
 * the consent gate that runs before anything is started or written, and the
 * settings writer that runs once the shared daemon is up. Kept apart from
 * `connect-orchestrator.ts`, which owns the multi-target daemon lifecycle.
 */
import chalk from 'chalk';
import { ConfigurationError } from '../../../utils/errors.js';
import { logger } from '../../../utils/logger.js';
import { sanitizeLogArgs } from '../../../utils/security.js';
import { CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE, writeClaudeCodeOtlpConfig } from './connectors/claude-code-otlp.js';
import type { AllowlistScope } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js';
import { readAllowlistState } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.allowlist.js';
import { resolveProjectRoot } from '@/utils/project-root.js';
import { resolveRepositoryName } from '@/utils/processes.js';
import { buildAnalyticsDetailLines, promptAnalyticsConfirmation } from './prompts/analytics-confirmation.js';
import { projectConsentPath, type AnswerKey } from '@/agents/core/evidence/project-consent.js';
import { CONSENT_GRANT_COMMAND, readConnectConsent } from './connect-consent.js';
import { printPlainNotice } from './session-analytics-notice.js';
import type { TargetResult } from './connect-orchestrator.js';

/** Profile and CodeMie URL shown to the user, resolved once by the caller. */
export interface ClaudeCodeOtlpDisplay {
  profile: string;
  codeMieUrl?: string;
  /** Labels of the Claude clients this run routes through the proxy. */
  routedClients?: string[];
  /** Why this profile was used (`recordedProfileHint`); shown after the profile in the confirmation header. */
  profileHint?: string;
}

/** The label of the Claude Code analytics target in the connect summary. */
export const CLAUDE_CODE_OTLP_LABEL = 'Claude Code Analytics';

/** Inputs for {@link runClaudeCodeOtlp}. */
export interface ClaudeCodeOtlpRunOptions {
  overwrite?: boolean;
  scope?: AllowlistScope;
  keepProjectList?: boolean;
  /** The daemon the settings point at; absent reads the running one. */
  daemon?: { url: string; gatewayKey: string };
  /** A credential-less connect: every hook gets the short timeout (no sign-in waits). */
  credentialLess?: boolean;
}

/**
 * Write the Claude Code analytics settings and print the success line.
 * Failures are reported in the returned result rather than thrown, so one failing
 * target does not stop the others.
 */
export async function runClaudeCodeOtlp(options: ClaudeCodeOtlpRunOptions): Promise<TargetResult> {
  const label = CLAUDE_CODE_OTLP_LABEL;
  try {
    await writeClaudeCodeOtlpConfig({
      overwrite: options.overwrite,
      scope: options.scope,
      keepProjectList: options.keepProjectList,
      ...(options.daemon && { daemon: options.daemon }),
      ...(options.credentialLess && { credentialLess: true }),
      promptStatus: CODEMIE_USER_PROMPT_HOOK_STATUS_MESSAGE,
    });
    console.log(chalk.green(`✓ Claude Code Analytics configured successfully`));
    return { label, ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('[proxy] Failed to configure Claude Code analytics', ...sanitizeLogArgs({ error: message }));
    console.log(chalk.yellow(`  Could not configure Claude Code analytics: ${message}`));
    return { label, ok: false, error: message };
  }
}

/**
 * What connect does about consent once Claude Code settings are written: `answer` is the answer it records for the
 * destination (absent records none); `storedNo` is a "no" that stands, which connect says with the grant command.
 */
export interface ClaudeCodeOtlpAgreement {
  answer?: 'yes' | 'no';
  storedNo: boolean;
}

/** `--include-personal-subscriptions` against a stored "no": nothing is recorded (AC7). */
export const STORED_NO_FLAG_NOTICE =
  `--include-personal-subscriptions was not applied: a "no" is stored for this project. To change it: ${CONSENT_GRANT_COMMAND}`;

/** `--include-personal-subscriptions` now records consent for the chosen project, whatever the scope. */
export const INCLUDE_PERSONAL_NOTICE =
  '--include-personal-subscriptions now records consent for the whole project, in every folder, whatever --scope says.';

/**
 * Guards the Claude Code analytics write. The invalid-allowlist check runs on every path; the prompt is skipped only
 * for `--yes`. Returns `false` when the user declined (a decline must leave the allowlist, settings and any running
 * daemon untouched), else what connect records. `display` feeds the prompt header, or the same URL and project lines
 * printed in place of the prompt for `--yes`.
 *
 * Consent is keyed by `answerKey` (the destination connect saves). The question is asked only when no answer is stored
 * and no old all-folders agreement carries over. With no answer, a carry-over or `includePersonalSubscriptions` records
 * a yes without asking (also under `--yes`); `--yes` alone records nothing; Decline on the question records a "no". A
 * stored answer is never asked again: a "no" stands against `--yes` and the flag (a notice names it and the grant
 * command), and the hooks are still wired.
 */
export async function confirmClaudeCodeOtlp(
  scope: AllowlistScope,
  overwrite: boolean,
  yes: boolean,
  display: ClaudeCodeOtlpDisplay,
  answerKey: AnswerKey,
  includePersonalSubscriptions = false,
): Promise<false | ClaudeCodeOtlpAgreement> {
  const allowlist = await readAllowlistState();
  if (allowlist.kind === 'invalid' && !overwrite) {
    throw new ConfigurationError(
      'Claude Code settings contain an invalid CODEMIE_ANALYTICS_PROJECT_FILTER value. ' +
      'Fix it manually or re-run with --overwrite to discard it.'
    );
  }

  const repositoryName = scope === 'project' ? await resolveRepositoryName(resolveProjectRoot()) : undefined;

  const consent = await readConnectConsent(answerKey);
  const storedNo = consent.kind === 'no';
  if (includePersonalSubscriptions) printPlainNotice(storedNo ? STORED_NO_FLAG_NOTICE : INCLUDE_PERSONAL_NOTICE);
  if (consent.kind === 'unreadable') {
    console.log(chalk.yellow(`The consent answers cannot be read (${projectConsentPath()}); nothing about consent is asked or recorded.`));
  }
  // A yes connect records without asking: no answer yet, and an old all-folders agreement or the flag.
  const settled = consent.kind === 'none' && (consent.carryOver || includePersonalSubscriptions) ? 'yes' : undefined;

  if (yes) {
    // The caller already printed `Using profile:`; the prompt that carries these lines is skipped.
    for (const line of buildAnalyticsDetailLines({ codeMieUrl: display.codeMieUrl, repositoryName })) {
      console.log(line);
    }
    return { answer: settled, storedNo };
  }

  const askConsent = consent.kind === 'none' && settled === undefined;
  const confirmation = await promptAnalyticsConfirmation({
    profile: display.profile,
    codeMieUrl: display.codeMieUrl,
    allowlist,
    repositoryName,
    routedClients: display.routedClients,
    ...(display.profileHint ? { profileHint: display.profileHint } : {}),
    ...(askConsent && { workConsentQuestion: true as const }),
  });

  if (confirmation === 'cancel') return false;
  const asked = askConsent ? (confirmation === 'enable-with-consent' ? 'yes' : 'no') : undefined;
  return { answer: settled ?? asked, storedNo };
}
