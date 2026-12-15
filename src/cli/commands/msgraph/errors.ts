/**
 * Typed errors of the `codemie msgraph` family. Every failure a command reports is a {@link MsgraphError}: a named
 * code, the exit code that code maps to, an optional hint and, for a Graph answer, its HTTP status, so later modules
 * never match on message wording.
 */

import { CodeMieError } from '@/utils/errors.js';

export type MsgraphErrorCode =
  | 'not_signed_in'
  | 'scope_not_granted'
  | 'write_refused'
  | 'invalid_input'
  | 'conflict'
  | 'graph_error';

/** 0 ok (a dry run included) · 1 Graph or input error · 2 not signed in or scope not granted · 3 write refused. */
export const MSGRAPH_EXIT_CODES: Readonly<Record<MsgraphErrorCode, 1 | 2 | 3>> = Object.freeze({
  invalid_input: 1,
  conflict: 1,
  graph_error: 1,
  not_signed_in: 2,
  scope_not_granted: 2,
  write_refused: 3,
});

export const SIGN_IN_HINT = 'codemie msgraph auth login';
export const ADMIN_CONSENT_HINT = 'A tenant admin must consent to this scope; signing in again does not help.';

export interface MsgraphErrorOptions {
  hint?: string;
  /** A write whose result is not known (timeout, reset, 5xx): never re-sent. */
  outcomeUnknown?: boolean;
  /** The HTTP status Graph answered with, when the error is a Graph answer. */
  status?: number;
  cause?: unknown;
}

export class MsgraphError extends CodeMieError {
  readonly code: MsgraphErrorCode;
  readonly exitCode: 1 | 2 | 3;
  readonly hint?: string;
  readonly outcomeUnknown: boolean;
  readonly status?: number;

  constructor(code: MsgraphErrorCode, message: string, options: MsgraphErrorOptions = {}) {
    super(message);
    this.name = 'MsgraphError';
    this.code = code;
    this.exitCode = MSGRAPH_EXIT_CODES[code];
    this.hint = options.hint;
    this.outcomeUnknown = options.outcomeUnknown ?? false;
    this.status = options.status;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

export function notSignedIn(message: string, hint: string = SIGN_IN_HINT): MsgraphError {
  return new MsgraphError('not_signed_in', message, { hint });
}

export function invalidInput(message: string, hint?: string): MsgraphError {
  return new MsgraphError('invalid_input', message, { hint });
}

/** The HTTP status of a Graph answer an error carries; undefined for any other failure. */
export function graphStatus(error: unknown): number | undefined {
  return error instanceof MsgraphError ? error.status : undefined;
}

/** One stderr line for an error: `<message>` plus ` (<hint>)` when there is one. */
export function formatErrorLine(error: MsgraphError): string {
  return error.hint ? `${error.message} (${error.hint})` : error.message;
}
