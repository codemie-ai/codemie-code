/**
 * Opt-in: the factory-floor plugin's session counts, read from `SDLC_ANALYTICS_FLOOR`.
 *
 * The floor (codemie-public-skills `ai-packages/factory-floor`) keeps them in that variable of the
 * Claude Code process, as it keeps its ticket pin in `SDLC_ANALYTICS_STORY_ID`; a hook inherits it.
 * Shape (`v: 1`): `counts` by kind of work and outcome (`hold`, `ask`, `skip`, `error`), `cli` (each
 * MR/PR CLI's state on origin's host) and `found` (tickets the floor found, by source: `billed`,
 * `replaced`). The counts are cumulative for one start of the floor and start empty at session start,
 * resume and `/clear`; `start` (a short random token the floor draws each time) names that start, so the
 * latest event of each start carries its totals and a resumed session's counts are not read as already sent.
 *
 * The floor's own `repo` string is never forwarded: a launcher could put a local checkout path in it
 * (user name, folders). Every event already names its repository through the common `repo_remote`
 * (`resolveRepoFields`, origin's `owner/name`), the same identity the floor writes.
 *
 * The value comes from another program, so only that shape crosses: keys must be short lowercase
 * words, counts non-negative integers, a CLI state one of the floor's words; anything else is
 * dropped. An absent, oversized, unparsable or other-version value adds no field.
 */

export interface FloorFields {
  floor?: FloorSnapshot;
}

export interface FloorSnapshot {
  v: 1;
  /** The floor's token for this start of its counts; absent from a floor that writes none. */
  start?: string;
  counts: Record<string, Record<string, number>>;
  cli: Record<string, string>;
  found: Record<string, Record<string, number>>;
}

export const FLOOR_ENV_VAR = 'SDLC_ANALYTICS_FLOOR';

/**
 * The event fields only this reader and the floor decision records may set. A hook's own input never carries
 * them: `stripFloorFields` drops them on arrival, so prompt reduction, which keeps these names, only ever sees
 * values that passed this reader's shape checks.
 */
export const FLOOR_EVENT_FIELDS: readonly string[] = ['floor', 'floor_kind', 'floor_outcome', 'floor_start', 'floor_seq', 'floor_cli'];

/** `input` without the floor event fields; the same object when it has none. */
export function stripFloorFields<T extends object>(input: T): T {
  if (!FLOOR_EVENT_FIELDS.some((key) => Object.prototype.hasOwnProperty.call(input, key))) {
    return input;
  }
  const kept: Record<string, unknown> = { ...(input as Record<string, unknown>) };
  for (const key of FLOOR_EVENT_FIELDS) {
    delete kept[key];
  }
  return kept as T;
}

/** Larger than any value the floor writes; a bigger one is not the floor's. */
const MAX_RAW_LENGTH = 4096;
const MAX_KEYS = 20;
const KEY_RE = /^[a-z][a-z0-9-]{0,19}$/;
const START_RE = /^[a-z0-9]{1,32}$/;
const OUTCOMES = new Set(['hold', 'ask', 'skip', 'error']);
const FOUND_COUNTS = new Set(['billed', 'replaced']);
const CLI_STATES = new Set(['signed-in', 'signed-out', 'missing', 'timeout', 'no-remote']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** The entries of `value` whose key passes `KEY_RE`, at most `MAX_KEYS`. */
function keyedEntries(value: unknown): [string, unknown][] {
  if (!isRecord(value)) {
    return [];
  }
  return Object.entries(value).filter(([key]) => KEY_RE.test(key)).slice(0, MAX_KEYS);
}

/** `{ <key>: { <name in names>: count } }`, keeping only the counts that are non-negative integers. */
function countTable(value: unknown, names: ReadonlySet<string>): Record<string, Record<string, number>> {
  const table: Record<string, Record<string, number>> = {};
  for (const [key, row] of keyedEntries(value)) {
    if (!isRecord(row)) {
      continue;
    }
    const kept: Record<string, number> = {};
    for (const [name, count] of Object.entries(row)) {
      if (names.has(name) && isCount(count)) {
        kept[name] = count;
      }
    }
    if (Object.keys(kept).length > 0) {
      table[key] = kept;
    }
  }
  return table;
}

function cliTable(value: unknown): Record<string, string> {
  const table: Record<string, string> = {};
  for (const [key, state] of keyedEntries(value)) {
    if (typeof state === 'string' && CLI_STATES.has(state)) {
      table[key] = state;
    }
  }
  return table;
}

/** Never throws. `{}` when the variable is unset or is not a floor value this reader knows. */
export function resolveFloorFields(env: NodeJS.ProcessEnv = process.env): FloorFields {
  const raw = env[FLOOR_ENV_VAR];
  if (!raw || raw.length > MAX_RAW_LENGTH) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!isRecord(parsed) || parsed['v'] !== 1) {
    return {};
  }
  const start = parsed['start'];
  return {
    floor: {
      v: 1,
      ...(typeof start === 'string' && START_RE.test(start) ? { start } : {}),
      counts: countTable(parsed['counts'], OUTCOMES),
      cli: cliTable(parsed['cli']),
      found: countTable(parsed['found'], FOUND_COUNTS),
    },
  };
}
