/**
 * Who a request through the SSO proxy acts for, as far as an expired session is concerned.
 *
 * A model call is someone waiting on an answer, so it may start a browser sign-in at once. Anything else
 * (model discovery, token counting, analytics, health checks) is background traffic: it starts a sign-in only
 * outside the backoff that follows an unanswered one.
 *
 * Imports nothing on purpose: hooks load the login-lock code this feeds and must stay light.
 */

export type SignInOrigin = 'user' | 'background';

/** Lower-case; set by the proxy watcher's deep check, stripped by the session-expiry plugin. */
export const HEALTH_CHECK_HEADER = 'x-codemie-health-check';

const MODEL_CALL_SUFFIXES = [
  '/messages',
  '/chat/completions',
  '/completions',
  '/responses',
  '/responses/compact',
  ':generateContent',
  ':streamGenerateContent',
  '/embeddings',
] as const;

/** 'user' for model-call paths (query and trailing slashes ignored), else 'background'. */
export function signInOriginOfPath(path: string): SignInOrigin {
  const queryStart = path.indexOf('?');
  const pathname = (queryStart === -1 ? path : path.slice(0, queryStart)).replace(/\/+$/, '');
  return MODEL_CALL_SUFFIXES.some((suffix) => pathname.endsWith(suffix)) ? 'user' : 'background';
}
