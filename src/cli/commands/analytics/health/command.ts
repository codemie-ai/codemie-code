/**
 * `codemie analytics health --json`: the versioned, secret-free health of this session's analytics (contract in
 * `./contract.ts`). Read-only; the inputs come from the inherited environment and the current folder, so a later
 * `--session` would be a CLI option only. Prints one result, flushes stdout and exits 0, whatever happened.
 */
import { Command } from 'commander';
import type { ResolvedCollection } from '../../shared/analytics-collection/resolve.js';
import { connectorForAgent, serializeHealth, type HealthResult } from './contract.js';
import type { HealthInput } from './compose.js';

/**
 * `HEALTH_DEADLINE_MS` (`./compose.ts`) plus a margin for the collection resolve and the serializer. Not imported:
 * the composer loads the proxy and delivery readers, which `codemie` should not load at start.
 */
export const COMMAND_DEADLINE_MS = 7000 + 500;

/** What the command keeps for itself after the composer's budget: the serializer and the write. */
const COMMAND_MARGIN_MS = 500;

export interface HealthCommandDeps {
  env: NodeJS.ProcessEnv;
  cwd(): string;
  /** The collection `resolveCollection()` resolves, with its mode (`collectionMode`). */
  resolve(): Promise<{ collection: Pick<ResolvedCollection, 'kind' | 'launch'>; mode: HealthResult['mode'] }>;
  /** Composes within `budgetMs`, what is left of the command's deadline once the collection is resolved. */
  compose(input: HealthInput, budgetMs?: number): Promise<HealthResult>;
  /** Writes `text` to stdout and resolves once it is flushed. */
  write(text: string): Promise<void>;
  exit(code: number): void;
  /** The whole command's deadline; the composer's default plus a margin when absent. */
  deadlineMs?: number;
}

function realDeps(): HealthCommandDeps {
  return {
    env: process.env,
    cwd: () => process.cwd(),
    async resolve() {
      const { collectionMode, resolveCollection } = await import('../../shared/analytics-collection/resolve.js');
      const collection = await resolveCollection();
      return { collection, mode: collectionMode(collection.kind, collection.launch) };
    },
    compose: async (input, budgetMs) => {
      const { composeHealth, defaultHealthDeps } = await import('./compose.js');
      return composeHealth(input, defaultHealthDeps, budgetMs);
    },
    write: (text) => new Promise<void>((resolve) => {
      process.stdout.write(text, () => resolve());
    }),
    exit: (code) => process.exit(code),
  };
}

const unknownResult = (scope: HealthResult['scope'], mode: HealthResult['mode'], reason = 'other'): HealthResult => ({
  schema: 1, scope, mode, state: 'collected', level: 'unknown', reason, signals: [],
});

/** Builds the inputs, composes, prints the serialized result and exits 0; any failure prints an `unknown` result. */
export async function runHealth(deps: HealthCommandDeps = realDeps()): Promise<void> {
  const sessionId = deps.env['CODEMIE_SESSION_ID']?.trim() || undefined;
  const connector = connectorForAgent(deps.env['CODEMIE_AGENT']);
  const scope = sessionId ? 'session' : 'machine';
  let mode: HealthResult['mode'] = 'none';
  let timer: NodeJS.Timeout | undefined;
  const deadlineMs = deps.deadlineMs ?? COMMAND_DEADLINE_MS;
  const started = Date.now();
  const expired = new Promise<HealthResult>((resolve) => {
    timer = setTimeout(() => resolve(unknownResult(scope, mode, 'timeout')), deadlineMs);
    timer.unref?.();
  });
  const work = (async (): Promise<HealthResult> => {
    const resolved = await deps.resolve();
    mode = resolved.mode;
    const { collection } = resolved;
    // The composer's deadline ends inside the command's: a slow resolve shortens it, never the other way round.
    const budgetMs = Math.max(1, deadlineMs - COMMAND_MARGIN_MS - (Date.now() - started));
    return deps.compose({ collection, env: deps.env, cwd: deps.cwd(), sessionId, connector }, budgetMs);
  })();
  let result: HealthResult;
  try {
    result = await Promise.race([work, expired]);
  } catch {
    result = unknownResult(scope, mode);
  } finally {
    clearTimeout(timer);
  }
  work.catch(() => undefined);
  let text: string;
  try {
    text = JSON.stringify(serializeHealth(result, connector), null, 2);
  } catch {
    text = JSON.stringify(unknownResult(scope, mode), null, 2);
  }
  await deps.write(`${text}\n`);
  deps.exit(0);
}

/** The `codemie analytics health` command, registered next to `analytics sync`. */
export function createHealthCommand(): Command {
  return new Command('health')
    .description(
      "Machine-readable health of this session's analytics (OTEL proxy and delivery, or local sync per target): one versioned JSON result, without secrets. Read-only; always exits 0 once it prints"
    )
    .option('--json', 'Print the result as JSON (the only output format)')
    .allowExcessArguments(false)
    .action(() => runHealth());
}
