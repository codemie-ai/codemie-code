/**
 * Account confirmation for the headless (paste-back) SSO login.
 *
 * A pasted token is not bound to the login attempt that printed the URL, so it may belong to
 * another account (for example one an attacker handed over). The API address comes from the
 * backend's config.js. When it is not the address the user signed in to, the user confirms it
 * before any request carries the login there. Then the account the token signs in as is shown,
 * and the user must confirm before anything is stored. The checks are client-side safeguards,
 * not a binding: they rely on the user reading them.
 */

import chalk from 'chalk';
import inquirer from 'inquirer';
import { fetchCodeMieUserInfo } from '../../core/codemie-auth-helpers.js';
import { normalizeOwnerEmail, withVerifiedOwner } from '../../core/credential-owner.js';
import { resolveSSOAuthForUrl } from './auth/index.js';
import { ConfigurationError } from '../../../utils/errors.js';
import { logger } from '../../../utils/logger.js';
import { isNonInteractiveEnvironment } from '../../../utils/interactive.js';
import { ABORT_MESSAGE } from './sso.paste-prompt.js';
import type { ParsedSSOToken } from './sso.token-parser.js';

export const NOT_CONFIRMED_MESSAGE = 'Login not confirmed. No credentials were stored.';

const OWNER_LOOKUP_TIMEOUT_MS = 5_000;

/** The origin (scheme, host, port) of a URL, or '' when it does not parse or has no origin. */
function originOf(url: string): string {
  try {
    const { origin } = new URL(url);
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
}

/** True when the login's API address has the origin the user signed in to. A signed-in address that does not parse matches nothing. */
function isSignedInAddress(parsed: ParsedSSOToken, codeMieUrl: string): boolean {
  const signedIn = originOf(codeMieUrl);
  return signedIn !== '' && signedIn === originOf(parsed.apiUrl);
}

/** Refusal for a sign-in that has no terminal to ask: the address is not the one the user signed in to. */
function unattendedAddressMessage(apiUrl: string): string {
  return `The backend names a different API address for this login (${apiUrl}). Sign in from a terminal to confirm it.`;
}

/**
 * Ask before the pasted login is sent to an API address other than the one the user signed in to.
 * That address is the backend's answer from config.js, not the user's choice, so it is confirmed
 * before lookUpOwnerEmail or any other request carries the login to it. An address that does not
 * parse is never treated as the signed-in one.
 *
 * @returns true when the address is the signed-in one or the user confirmed it; false when declined.
 * @throws ConfigurationError with ABORT_MESSAGE when the prompt is cancelled (Ctrl+C) or the signal aborts.
 */
async function confirmApiAddress(
  parsed: ParsedSSOToken,
  codeMieUrl: string,
  signal?: AbortSignal
): Promise<boolean> {
  if (isSignedInAddress(parsed, codeMieUrl)) return true;
  if (signal?.aborted) throw new ConfigurationError(ABORT_MESSAGE);
  const signedIn = originOf(codeMieUrl);

  console.log(chalk.yellow('\nThe backend names a different API address for this login:'));
  console.log(`  Signed in at:  ${chalk.cyan(signedIn || codeMieUrl)}`);
  console.log(`  Login sent to: ${chalk.yellow(parsed.apiUrl)}`);
  console.log(chalk.dim(
    '  Nothing has been sent to that address yet. Answer No unless you know it belongs to CodeMie.'
  ));

  try {
    const { confirmed } = await inquirer.prompt<{ confirmed: boolean }>([
      { type: 'confirm', name: 'confirmed', message: `Send this login to ${parsed.apiUrl}?`, default: false },
    ]);
    return confirmed;
  } catch (error) {
    if (error instanceof Error && (error.name === 'ExitPromptError' || error.name === 'AbortPromptError')) {
      throw new ConfigurationError(ABORT_MESSAGE);
    }
    throw error;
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
 * Confirm a login before it is stored, whether it was pasted or came from the browser callback.
 * With a terminal: first the API address when it is not the one the user signed in to, then the
 * account the token signs in as. Without one (a background sign-in nobody can answer): only the
 * signed-in address is accepted, and the account is not asked.
 *
 * @returns true when the login may be stored; false when the user declined a prompt.
 * @throws ConfigurationError with ABORT_MESSAGE when a prompt is cancelled (Ctrl+C) or the signal aborts,
 *   and, without a terminal, when the backend names another API address.
 */
export async function confirmPastedLogin(
  parsed: ParsedSSOToken,
  codeMieUrl: string,
  signal?: AbortSignal
): Promise<boolean> {
  if (isNonInteractiveEnvironment()) {
    if (isSignedInAddress(parsed, codeMieUrl)) return true;
    throw new ConfigurationError(unattendedAddressMessage(parsed.apiUrl));
  }
  if (!(await confirmApiAddress(parsed, codeMieUrl, signal))) return false;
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
