/**
 * The resolved environment of one `codemie msgraph` run. `resolveMsgraphEnv()` runs once, in the command's
 * preAction hook, and returns one frozen object; no other msgraph module reads `process.env`.
 */

import { MSGRAPH_HEADLESS_ENV, canPromptUser } from '@/utils/interactive.js';
import { invalidInput } from './errors.js';

export const DEFAULT_CLIENT_ID = '3d7688c6-f449-4d04-8b0d-57d94818e922';
export const DEFAULT_TENANT = 'common';

export const TEST_GRAPH_ENV = 'CODEMIE_MSGRAPH_TEST_GRAPH';
export const CLIENT_ID_ENV = 'CODEMIE_MSGRAPH_CLIENT_ID';
export const TENANT_ENV = 'CODEMIE_MSGRAPH_TENANT';
export const REQUEST_TIMEOUT_ENV = 'MSGRAPH_REQUEST_TIMEOUT_MS';
export const TOTAL_TIMEOUT_ENV = 'MSGRAPH_TOTAL_TIMEOUT_MS';
export const TRANSFER_TIMEOUT_ENV = 'MSGRAPH_TRANSFER_TIMEOUT_MS';

const REAL_GRAPH_ORIGIN = 'https://graph.microsoft.com';
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 100_000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 570_000;
const LOOPBACK_HOSTNAMES: readonly string[] = ['127.0.0.1', '[::1]', 'localhost'];
const IDENTIFIER = /^[A-Za-z0-9._-]+$/;

export interface MsgraphEnv {
  /** Scheme and host of every Graph request: the real Graph, or the validated fake origin. */
  readonly graphOrigin: string;
  /** `<origin>/v1.0` and `<origin>/beta`. */
  readonly graphV1: string;
  readonly graphBeta: string;
  /** Hosts (with port) a Graph request or a nextLink may point at. */
  readonly allowedHosts: readonly string[];
  /** False under the fake-Graph switch: no sign-in, no login.microsoftonline.com call. */
  readonly loginAllowed: boolean;
  readonly clientId: string;
  readonly tenant: string;
  /** `CODEMIE_MSGRAPH_HEADLESS` is non-empty and not `0` or `false`, or `CODEMIE_NO_PROMPTS=1`: `--yes` writes are refused. */
  readonly headless: boolean;
  /** A data command may open the browser to sign in. */
  readonly canPrompt: boolean;
  readonly requestTimeoutMs: number;
  readonly totalTimeoutMs: number;
  /** The command limit of a file transfer (download, upload), which keeps receiving data for longer than other commands. */
  readonly transferTimeoutMs: number;
}

type EnvSource = Readonly<Record<string, string | undefined>>;

/** The fake-Graph value must be a plain loopback http origin: no credentials, path, query or fragment. */
function parseFakeGraph(value: string): URL {
  const refuse = (why: string): never => {
    throw invalidInput(`${TEST_GRAPH_ENV} must be a plain loopback http origin such as http://127.0.0.1:8080 (${why})`);
  };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return refuse('not a URL');
  }
  if (url.protocol !== 'http:') return refuse('only http is allowed');
  if (!LOOPBACK_HOSTNAMES.includes(url.hostname)) return refuse('host must be exactly 127.0.0.1, [::1] or localhost');
  if (url.username || url.password) return refuse('credentials are not allowed');
  if (url.pathname !== '/' || url.search || url.hash || /[?#]/.test(value)) return refuse('no path, query or fragment');
  return url;
}

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function identifier(name: string, value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  if (!IDENTIFIER.test(value)) throw invalidInput(`${name} may contain only letters, digits, '.', '_' and '-'`);
  return value;
}

export function resolveMsgraphEnv(source: EnvSource = process.env, canPrompt: boolean = canPromptUser()): MsgraphEnv {
  const fakeValue = source[TEST_GRAPH_ENV];
  const fake = fakeValue ? parseFakeGraph(fakeValue) : undefined;
  const graphOrigin = fake ? fake.origin : REAL_GRAPH_ORIGIN;
  const headlessValue = source[MSGRAPH_HEADLESS_ENV];

  return Object.freeze({
    graphOrigin,
    graphV1: `${graphOrigin}/v1.0`,
    graphBeta: `${graphOrigin}/beta`,
    allowedHosts: Object.freeze([fake ? fake.host : new URL(REAL_GRAPH_ORIGIN).host]),
    loginAllowed: !fake,
    clientId: identifier(CLIENT_ID_ENV, source[CLIENT_ID_ENV], DEFAULT_CLIENT_ID),
    tenant: identifier(TENANT_ENV, source[TENANT_ENV], DEFAULT_TENANT),
    headless: (Boolean(headlessValue) && headlessValue !== '0' && headlessValue !== 'false') || source.CODEMIE_NO_PROMPTS === '1',
    canPrompt,
    requestTimeoutMs: positiveInt(source[REQUEST_TIMEOUT_ENV], DEFAULT_REQUEST_TIMEOUT_MS),
    totalTimeoutMs: positiveInt(source[TOTAL_TIMEOUT_ENV], DEFAULT_TOTAL_TIMEOUT_MS),
    transferTimeoutMs: positiveInt(source[TRANSFER_TIMEOUT_ENV], DEFAULT_TRANSFER_TIMEOUT_MS),
  });
}

let current: MsgraphEnv | undefined;

/** Resolve the environment and keep it for the rest of the run (called from the command's preAction hook). */
export function initMsgraphEnv(): MsgraphEnv {
  current = resolveMsgraphEnv();
  return current;
}

/** The environment resolved for this run; resolves it on first use when no preAction ran (library callers, tests). */
export function getMsgraphEnv(): MsgraphEnv {
  current ??= resolveMsgraphEnv();
  return current;
}

/** Drop the stored environment (tests only). */
export function resetMsgraphEnv(): void {
  current = undefined;
}
