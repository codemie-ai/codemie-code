/**
 * The one request-target builder. Every Graph request, paging continuation and nextLink is built or validated here:
 * a relative, already-encoded path and a query are concatenated onto the fixed base, the result is parsed, and its
 * origin and version prefix must still be the allowed ones, otherwise exit 1 `invalid_input` and no request.
 */

import type { MsgraphEnv } from '../env.js';
import { invalidInput } from '../errors.js';

export type ApiVersion = 'v1.0' | 'beta';
export type QueryValue = string | number | boolean | undefined;
export type Query = Readonly<Record<string, QueryValue>>;

const REAL_GRAPH_ORIGIN = 'https://graph.microsoft.com';

/**
 * Percent-encode one path segment (an id or a name a user typed). An empty or dot-only value is refused: the URL
 * parser treats `.`, `..` and their `%2e` forms as dot segments and would climb out of the intended resource.
 */
export function encodeSegment(value: string | number): string {
  const text = String(value);
  if (text === '' || /^\.+$/.test(text)) throw invalidInput(`"${text}" is not a valid id or name.`);
  return encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** A value inside an OData string literal (`'…'`): single quotes are doubled. */
export function odataString(value: string): string {
  return value.replace(/'/g, "''");
}

/** Tagged template: every interpolated value becomes one encoded segment, the literal parts stay as written. */
export function graphPath(strings: TemplateStringsArray, ...values: Array<string | number>): string {
  return strings.reduce((acc, part, i) => acc + part + (i < values.length ? encodeSegment(values[i]) : ''), '');
}

function versionBase(env: MsgraphEnv, version: ApiVersion): string {
  return version === 'beta' ? env.graphBeta : env.graphV1;
}

function appendQuery(url: URL, query: Query | undefined): void {
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) url.searchParams.append(key, String(value));
  }
}

/** Parse the built URL and require the allowed origin and the version prefix. */
function checked(env: MsgraphEnv, version: ApiVersion, candidate: string): URL {
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw invalidInput('The Graph path is not valid.');
  }
  const prefix = `/${version}/`;
  if (url.origin !== env.graphOrigin || !url.pathname.startsWith(prefix) || url.username || url.password) {
    throw invalidInput('The path would leave the Graph API; refusing to send the request.');
  }
  return url;
}

/**
 * Build the target of a request. `path` is relative, starts with one `/`, is already percent-encoded (use
 * {@link graphPath}) and carries no query; the query goes in `query`.
 */
export function buildTarget(env: MsgraphEnv, path: string, query?: Query, version: ApiVersion = 'v1.0'): URL {
  if (!path.startsWith('/') || path.startsWith('//') || /[?#\\]/.test(path)) {
    throw invalidInput('The Graph path must start with a single "/" and carry no query, fragment or backslash.');
  }
  const url = checked(env, version, `${versionBase(env, version)}${path}`);
  appendQuery(url, query);
  return url;
}

/** `graph get <path>`: the stricter user-facing rule on top of the builder (AC13, AC24). */
export function parseGraphGetPath(env: MsgraphEnv, raw: string): URL {
  const queryAt = raw.indexOf('?');
  const path = queryAt === -1 ? raw : raw.slice(0, queryAt);
  const queryText = queryAt === -1 ? '' : raw.slice(queryAt + 1);
  const refuse = (why: string): never => {
    throw invalidInput(`Refusing the path: ${why}.`, 'Use a path such as /me/messages?$top=3');
  };
  if (!path.startsWith('/')) refuse('it must start with "/"');
  if (path.startsWith('//')) refuse('it must not start with "//"');
  if (path.includes('\\')) refuse('it must not contain a backslash');
  if (/%2e|%2f|%5c/i.test(path)) refuse('it must not contain %2e, %2f or %5c');
  if (path.split('/').some((segment) => segment === '..' || segment === '.') || path.includes('..')) refuse('it must not contain ".."');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f#]/.test(raw)) refuse('it contains a control character or fragment');
  const url = buildTarget(env, path);
  for (const [key, value] of new URLSearchParams(queryText)) url.searchParams.append(key, value);
  return url;
}

/**
 * A Graph-returned `@odata.nextLink`: Graph's origin (rewritten to the fake origin under the switch) is accepted,
 * any other host is refused and never followed. Returns the link on the allowed origin.
 */
export function validateNextLink(env: MsgraphEnv, link: string): URL {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    throw invalidInput('Graph returned a continuation link that is not a URL.');
  }
  if ((url.origin !== REAL_GRAPH_ORIGIN && url.origin !== env.graphOrigin) || url.username || url.password) {
    throw invalidInput('Graph returned a continuation link to another host; not following it.');
  }
  const version: ApiVersion = url.pathname.startsWith('/beta/') ? 'beta' : 'v1.0';
  return checked(env, version, `${env.graphOrigin}${url.pathname}${url.search}`);
}

/** The version, relative path (still encoded) and query text of a validated Graph URL; the inverse of the builder. */
export function splitTarget(url: URL): { version: ApiVersion; path: string; query: string } {
  const version: ApiVersion = url.pathname.startsWith('/beta/') ? 'beta' : 'v1.0';
  return { version, path: url.pathname.slice(version.length + 1), query: url.search.replace(/^\?/, '') };
}
