/**
 * Group `graph`: `get <path>`, a GET-only escape hatch whose answer is printed raw (the one AC9 exception). The path
 * rule (single leading "/", no "..", no host, no encoded separators) lives in the request-target builder.
 */

import type { Command } from 'commander';
import { createTokenProvider, type LoginDeps } from '../auth/login.js';
import { getMsgraphEnv, type MsgraphEnv } from '../env.js';
import { invalidInput } from '../errors.js';
import { createGraphClient, type TokenSource } from '../graph/send.js';
import { parseGraphGetPath } from '../graph/target.js';
import { processSink, runAction, writeJson, type OutputSink } from '../output.js';

/** What a test replaces; production passes none. */
export interface GraphGroupDeps {
  env?: MsgraphEnv;
  sink?: OutputSink;
  fetch?: typeof fetch;
  tokens?: TokenSource;
  login?: LoginDeps;
}

export function registerGraphGroup(parent: Command, deps: GraphGroupDeps = {}): void {
  const sink = deps.sink ?? processSink;
  const graph = parent.command('graph').description('Raw Graph access (read only)');

  graph
    .command('get <path>')
    .description('GET a Graph path such as /me/messages?$top=3 and print the raw JSON')
    .option('--select <fields>', 'Add $select')
    .option('--top <n>', 'Add $top')
    .action(async (path: string, raw: { select?: string; top?: string }) =>
      runAction(false, async () => {
        const env = deps.env ?? getMsgraphEnv();
        const url = parseGraphGetPath(env, path);
        if (raw.select !== undefined) url.searchParams.set('$select', raw.select);
        if (raw.top !== undefined) {
          if (!/^\d+$/.test(raw.top.trim()) || Number.parseInt(raw.top, 10) < 1) throw invalidInput('--top must be a positive whole number.');
          url.searchParams.set('$top', String(Number.parseInt(raw.top, 10)));
        }
        const tokens = deps.tokens ?? createTokenProvider(env, { ...(deps.fetch ? { fetch: deps.fetch } : {}), ...deps.login });
        const client = createGraphClient(env, tokens, deps.fetch ? { fetch: deps.fetch } : {});
        writeJson(sink, await client.getJson<unknown>(url));
      }, sink)
    );
}
