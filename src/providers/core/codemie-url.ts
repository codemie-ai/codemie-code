/**
 * The CodeMie default URL and the API-base rule, apart from codemie-auth-helpers.ts (which pulls in the prompt library
 * and the HTTP stack): the provider templates need only these, and the templates load on every hook.
 */

export const DEFAULT_CODEMIE_BASE_URL = 'https://codemie.lab.epam.com';

export function ensureApiBase(rawUrl: string): string {
  let base = rawUrl.replace(/\/$/, '');
  if (!/\/code-assistant-api(\/|$)/i.test(base)) {
    // Local dev backends (localhost / 127.0.0.1) serve directly at /v1/...
    // without the nginx-stripped /code-assistant-api prefix.
    const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(base);
    if (!isLocal) {
      base = `${base}/code-assistant-api`;
    }
  }
  return base;
}
