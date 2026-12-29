/**
 * Group `graph`: `get <path>`, a GET-only escape hatch whose answer is printed raw (the one AC9 exception). The path
 * rule (single leading "/", no "..", no host, no encoded separators) lives in the request-target builder.
 */

import type { Command } from 'commander';
import { getMsgraphEnv } from '../env.js';
import { invalidInput } from '../errors.js';
import { parseGraphGetPath } from '../graph/target.js';
import { processSink, runAction, writeJson } from '../output.js';
import { createRuntime, type GroupDeps } from '../runtime.js';

export type GraphGroupDeps = GroupDeps;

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
        // The path is checked before anything else, so a refused one never reaches sign-in or Graph (AC13).
        const url = parseGraphGetPath(deps.env ?? getMsgraphEnv(), path);
        if (raw.select !== undefined) url.searchParams.set('$select', raw.select);
        if (raw.top !== undefined) {
          if (!/^\d+$/.test(raw.top.trim()) || Number.parseInt(raw.top, 10) < 1) throw invalidInput('--top must be a positive whole number.');
          url.searchParams.set('$top', String(Number.parseInt(raw.top, 10)));
        }
        const rt = createRuntime(deps);
        writeJson(sink, await rt.client.getJson<unknown>(url));
      }, sink)
    );
}
