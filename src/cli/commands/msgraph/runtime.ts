/**
 * The per-run wiring every data group shares: the resolved environment, one token provider and one Graph client.
 * A group takes {@link GroupDeps} so a test can replace any piece; production passes none. New groups (the sibling
 * story's drive, sharepoint, onenote, planner, todo) start from {@link createRuntime} and {@link authorise}.
 */

import { ensureScopes, type ScopeNeed } from './auth/scopes.js';
import { createTokenProvider, type LoginDeps } from './auth/login.js';
import { getMsgraphEnv, type MsgraphEnv } from './env.js';
import { createGraphClient, type GraphClient, type TokenSource } from './graph/send.js';
import type { OutputSink } from './output.js';

/** What a test replaces; production passes none. */
export interface GroupDeps {
  env?: MsgraphEnv;
  sink?: OutputSink;
  fetch?: typeof fetch;
  tokens?: TokenSource;
  login?: LoginDeps;
}

export interface Runtime {
  env: MsgraphEnv;
  tokens: TokenSource;
  client: GraphClient;
}

/** One environment, token provider and Graph client for this command run. */
export function createRuntime(deps: GroupDeps = {}): Runtime {
  const env = deps.env ?? getMsgraphEnv();
  const fetchDeps = deps.fetch ? { fetch: deps.fetch } : {};
  const tokens = deps.tokens ?? createTokenProvider(env, { ...fetchDeps, ...deps.login });
  return { env, tokens, client: createGraphClient(env, tokens, fetchDeps) };
}

/**
 * A valid token that carries every scope in `needs` (exit 2 `scope_not_granted` otherwise). Signs in or refreshes
 * first when needed, so a command that is not signed in fails here, before any Graph request.
 */
export async function authorise(rt: Runtime, needs: readonly ScopeNeed[]): Promise<string> {
  const token = await rt.tokens.getToken();
  ensureScopes(token, needs);
  return token;
}
