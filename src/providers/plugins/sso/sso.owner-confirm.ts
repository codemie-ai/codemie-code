/**
 * Confirmation of a login before it is stored.
 *
 * Every sign-in passes the API-address check. The API address comes from the backend's config.js.
 * When it is not the address the user signed in to, the user confirms it before any request carries
 * the login there, and without a terminal to ask the sign-in is refused.
 *
 * A pasted login also gets the account question. A pasted token is not bound to the login attempt
 * that printed the URL, so it may belong to another account (for example one an attacker handed
 * over), and the user must see which account it signs in as before anything is stored. A browser
 * login does not: its token comes back from the user's own browser, so only the address is checked.
 * The checks are client-side safeguards, not a binding: they rely on the user reading them.
 */

import { StringDecoder } from 'node:string_decoder';
import chalk from 'chalk';
import { fetchCodeMieUserInfo } from '../../core/codemie-auth-helpers.js';
import { normalizeOwnerEmail, withVerifiedOwner } from '../../core/credential-owner.js';
import { resolveSSOAuthForUrl } from './auth/index.js';
import { ConfigurationError } from '../../../utils/errors.js';
import { logger } from '../../../utils/logger.js';
import { hasInteractiveTerminal, isNonInteractiveEnvironment, NO_TTY_MESSAGE } from '../../../utils/interactive.js';
import { ABORT_MESSAGE } from './sso.paste-prompt.js';
import type { ParsedSSOToken } from './sso.token-parser.js';

export const NOT_CONFIRMED_MESSAGE = 'Login not confirmed. No credentials were stored.';

const OWNER_LOOKUP_TIMEOUT_MS = 5_000;
/** Keys that answer a yes/no question. Enter and n decline, which is the default. */
const YES_KEYS: ReadonlySet<string> = new Set(['y', 'Y']);
const NO_KEYS: ReadonlySet<string> = new Set(['n', 'N', '\r', '\n']);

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
 * Ask a yes/no question on the terminal, defaulting to No, reading the key directly instead of through
 * inquirer. inquirer ends the process on Ctrl+C before any rejection reaches the caller, so the cancel
 * message never printed and the console mode was left changed. Here Ctrl+C rejects with ABORT_MESSAGE,
 * the terminal mode is restored, and the caller's normal exit path runs.
 *
 * @throws ConfigurationError with NO_TTY_MESSAGE without a terminal, and with ABORT_MESSAGE on Ctrl+C,
 *   Ctrl+D, closed input or an aborted signal.
 */
async function askYesNo(message: string, signal?: AbortSignal): Promise<boolean> {
  if (!hasInteractiveTerminal()) throw new ConfigurationError(NO_TTY_MESSAGE);
  if (signal?.aborted) throw new ConfigurationError(ABORT_MESSAGE);
  const stdin = process.stdin;
  const wasStarted = stdin.readableFlowing === true;
  const wasRaw = stdin.isRaw ?? false;
  stdin.setRawMode(true);
  const decoder = new StringDecoder('utf8');

  return new Promise<boolean>((resolve, reject) => {
    const finish = (done: () => void): void => {
      signal?.removeEventListener('abort', onAbort);
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('close', onEnd);
      stdin.off('error', onEnd);
      try {
        stdin.setRawMode(wasRaw);
      } catch {
        // terminal already gone
      }
      // Pause only when this question started the stream; a caller already reading keeps it flowing
      if (!wasStarted) stdin.pause();
      process.stdout.write('\n');
      done();
    };

    const onAbort = (): void => finish(() => reject(new ConfigurationError(ABORT_MESSAGE)));

    // Input that closes before an answer is a cancel, not a decline
    const onEnd = (): void => finish(() => reject(new ConfigurationError(ABORT_MESSAGE)));

    const onData = (chunk: Buffer | string): void => {
      const text = typeof chunk === 'string' ? chunk : decoder.write(chunk);
      // Arrow keys and Alt+key arrive as escape sequences, which are not an answer
      if (text.includes('\u001b')) return;
      for (const key of text) {
        if (key === '\u0003' || key === '\u0004') {
          return finish(() => reject(new ConfigurationError(ABORT_MESSAGE)));
        }
        if (YES_KEYS.has(key)) return finish(() => resolve(true));
        if (NO_KEYS.has(key)) return finish(() => resolve(false));
      }
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('close', onEnd);
    stdin.on('error', onEnd);
    stdin.resume();
    process.stdout.write(`? ${message} (y/N) `);
  });
}

/**
 * The API-address check every sign-in passes before anything is sent or stored. The address is the
 * backend's answer from config.js, not the user's choice, so an address other than the one the user
 * signed in to is confirmed before any request carries the login there. Without a terminal such an
 * address is refused. An address that does not parse is never treated as the signed-in one.
 *
 * @param beforeQuestion called right before the question is printed, so a caller's spinner can stop.
 * @returns true when the login may go on; false when the user declined the question.
 * @throws ConfigurationError with ABORT_MESSAGE when the prompt is cancelled (Ctrl+C) or the signal aborts,
 *   and, without a terminal, when the backend names another API address.
 */
export async function confirmLoginAddress(
  parsed: ParsedSSOToken,
  codeMieUrl: string,
  signal?: AbortSignal,
  beforeQuestion?: () => void
): Promise<boolean> {
  if (isSignedInAddress(parsed, codeMieUrl)) return true;
  if (isNonInteractiveEnvironment()) throw new ConfigurationError(unattendedAddressMessage(parsed.apiUrl));
  if (signal?.aborted) throw new ConfigurationError(ABORT_MESSAGE);
  beforeQuestion?.();
  const signedIn = originOf(codeMieUrl);

  console.log(chalk.yellow('\nThe backend names a different API address for this login:'));
  console.log(`  Signed in at:  ${chalk.cyan(signedIn || codeMieUrl)}`);
  console.log(`  Login sent to: ${chalk.yellow(parsed.apiUrl)}`);
  console.log(chalk.dim(
    '  Nothing has been sent to that address yet. Answer No unless you know it belongs to CodeMie.'
  ));

  return askYesNo(`Send this login to ${parsed.apiUrl}?`, signal);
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
 * Confirm a pasted login before it is stored: the API-address check, then the account the token signs
 * in as. Without a terminal only the address check runs, and the account is not asked.
 *
 * @param beforeQuestion called right before each question is printed, so a caller's spinner can stop.
 * @returns true when the login may be stored; false when the user declined a question.
 * @throws ConfigurationError with ABORT_MESSAGE when a prompt is cancelled (Ctrl+C) or the signal aborts,
 *   and, without a terminal, when the backend names another API address.
 */
export async function confirmPastedLogin(
  parsed: ParsedSSOToken,
  codeMieUrl: string,
  signal?: AbortSignal,
  beforeQuestion?: () => void
): Promise<boolean> {
  if (!(await confirmLoginAddress(parsed, codeMieUrl, signal, beforeQuestion))) return false;
  if (isNonInteractiveEnvironment()) return true;
  const email = await lookUpOwnerEmail(parsed);
  const replacement = await describeReplacement(codeMieUrl, email);
  if (signal?.aborted) throw new ConfigurationError(ABORT_MESSAGE);
  beforeQuestion?.();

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

  const replaces = replacement.kind === 'other-account' || replacement.kind === 'unknown-account';
  return askYesNo(replaces ? 'Replace the stored login with this one?' : 'Store this login?', signal);
}
