/**
 * Account confirmation for the headless (paste-back) SSO login.
 *
 * A pasted token is not bound to the login attempt that printed the URL, so it may belong to
 * another account (for example one an attacker handed over). Before anything is stored, the
 * account the token signs in as and the API it will be sent to are shown, and the user must
 * confirm. The check is a client-side safeguard, not a binding: it relies on the user reading it.
 */

import chalk from 'chalk';
import inquirer from 'inquirer';
import { fetchCodeMieUserInfo } from '../../core/codemie-auth-helpers.js';
import { normalizeOwnerEmail, withVerifiedOwner } from '../../core/credential-owner.js';
import { resolveSSOAuthForUrl } from './auth/index.js';
import { ConfigurationError } from '../../../utils/errors.js';
import { logger } from '../../../utils/logger.js';
import { ABORT_MESSAGE } from './sso.paste-prompt.js';
import type { ParsedSSOToken } from './sso.token-parser.js';

export const NOT_CONFIRMED_MESSAGE = 'Login not confirmed. No credentials were stored.';

const OWNER_LOOKUP_TIMEOUT_MS = 5_000;

/** The host of a URL, or '' when it does not parse. */
function hostOf(url: string): string {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * The email the backend reports for the pasted credential, or undefined when it cannot be
 * established. Never throws and never follows a redirect, so the credential stays on its own origin.
 */
async function lookUpOwnerEmail(parsed: ParsedSSOToken): Promise<string | undefined> {
  const material = parsed.cookies ?? parsed.jwt;
  if (!material) return undefined;
  try {
    const info = await fetchCodeMieUserInfo(parsed.apiUrl, material, {
      timeout: OWNER_LOOKUP_TIMEOUT_MS,
      maxRetries: 0,
      followRedirects: false,
      emailOnly: true,
    });
    return normalizeOwnerEmail(info.email) || undefined;
  } catch (error) {
    logger.debug(`[sso-owner-confirm] owner lookup failed: ${error instanceof Error ? error.name : 'error'}`);
    return undefined;
  }
}

/** What a new login does to the session already stored for this URL. */
type Replacement =
  | { kind: 'none' }
  | { kind: 'same-account' }
  | { kind: 'other-account'; current: string }
  | { kind: 'unknown-account' };

/**
 * Compare the new login with the one stored for this URL. Never throws: a lookup that fails
 * counts as an unknown account, which is still reported as a replacement.
 */
async function describeReplacement(codeMieUrl: string, newEmail: string | undefined): Promise<Replacement> {
  try {
    const stored = await resolveSSOAuthForUrl(codeMieUrl, { allowGlobalFallback: false });
    if (!stored) return { kind: 'none' };
    const current = normalizeOwnerEmail((await withVerifiedOwner(stored)).email);
    if (!current || !newEmail) return { kind: 'unknown-account' };
    return current.toLowerCase() === newEmail.toLowerCase()
      ? { kind: 'same-account' }
      : { kind: 'other-account', current };
  } catch (error) {
    logger.debug(`[sso-owner-confirm] stored login lookup failed: ${error instanceof Error ? error.name : 'error'}`);
    return { kind: 'unknown-account' };
  }
}

/**
 * Show the account and API URL for a pasted login and ask the user to confirm.
 *
 * @returns true when the user confirmed; false when they declined.
 * @throws ConfigurationError with ABORT_MESSAGE when the prompt is cancelled (Ctrl+C) or the signal aborts.
 */
export async function confirmPastedLogin(
  parsed: ParsedSSOToken,
  codeMieUrl: string,
  signal?: AbortSignal
): Promise<boolean> {
  const email = await lookUpOwnerEmail(parsed);
  const replacement = await describeReplacement(codeMieUrl, email);
  if (signal?.aborted) throw new ConfigurationError(ABORT_MESSAGE);

  console.log(chalk.white('\nThis login signs in as:'));
  console.log(`  Account:  ${email ? chalk.cyan(email) : chalk.yellow('could not be verified')}`);
  console.log(`  API URL:  ${chalk.cyan(parsed.apiUrl)}`);
  if (!email) {
    console.log(chalk.yellow(
      '  The account could not be read from the backend. Continue only if you started this login yourself.'
    ));
  }
  const typedHost = hostOf(codeMieUrl);
  const apiHost = hostOf(parsed.apiUrl);
  if (typedHost && apiHost && typedHost !== apiHost) {
    console.log(chalk.yellow(
      `  The API host (${apiHost}) differs from the address you signed in to (${typedHost}).`
    ));
  }
  if (replacement.kind === 'other-account') {
    console.log(chalk.yellow(`  This REPLACES the stored login of ${replacement.current}.`));
  } else if (replacement.kind === 'unknown-account') {
    console.log(chalk.yellow('  This replaces a stored login whose account could not be compared.'));
  } else if (replacement.kind === 'same-account') {
    console.log(chalk.dim('  This refreshes the stored login of the same account.'));
  }
  console.log(chalk.dim(
    '  If someone else gave you this address or token, answer No: it would sign you in as their account.'
  ));

  try {
    const { confirmed } = await inquirer.prompt<{ confirmed: boolean }>([
      { type: 'confirm', name: 'confirmed', message: replacement.kind === 'other-account' || replacement.kind === 'unknown-account'
          ? 'Replace the stored login with this one?'
          : 'Store this login?',
        default: false },
    ]);
    return confirmed;
  } catch (error) {
    if (error instanceof Error && (error.name === 'ExitPromptError' || error.name === 'AbortPromptError')) {
      throw new ConfigurationError(ABORT_MESSAGE);
    }
    throw error;
  }
}
