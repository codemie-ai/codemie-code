/**
 * Analytics reduction core (EPMCDME-17748).
 *
 * Daemon-safe leaf module: allowlist-based reduction of analytics records. Anything not on a
 * keep-list is replaced by an unbracketed `REDACTED:<KIND>` placeholder, so a field added in
 * the future is redacted by default.
 */
import { logger } from '@/utils/logger.js';
import { TICKET_RE, extractTicketMentions, findMrRefs, findTicketRefs } from './ticket-parser.js';
import { autoPromptMarker, resolveCommandFields } from './prompt-grammar.js';
import type { ConfirmedNames } from './confirmed-names.js';

export interface KeepList {
  readonly keep: ReadonlySet<string>;
  /** Kept string fields the model writes (a name taken from tool input): sent only when identifier-like or confirmed by the producer, else replaced. */
  readonly identifier?: ReadonlySet<string>;
  readonly nested?: Readonly<Record<string, KeepList>>;
}

const FAILED = 'REDACTED:FAILED';
const MAX_BRANCH_TICKETS = 20;

/** `gitBranch` / `error_messages` -> `REDACTED:GIT-BRANCH` / `REDACTED:ERROR-MESSAGES`. */
export const placeholder = (kind: string): string =>
  `REDACTED:${kind
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[_\s]+/g, '-')
    .toUpperCase()}`;

/** Generic long-lived branch names: they identify no client or project, so they are sent as they are. */
export const SHARED_BRANCH_NAMES: ReadonlySet<string> = new Set([
  'main', 'master', 'develop', 'dev', 'qa', 'test', 'testing', 'perf', 'stage', 'staging', 'prod'
]);

/**
 * A shared branch name exactly (case-insensitive, no prefix like `feature/`), else the ticket keys found in the
 * branch name (as written, de-duplicated, space-joined), else `REDACTED:BRANCH`.
 */
function reduceBranchUnsafe(branch: string | undefined): string | undefined {
  if (branch === undefined || branch === '') {
    return branch;
  }
  if (SHARED_BRANCH_NAMES.has(branch.trim().toLowerCase())) {
    return branch;
  }
  const accepted = new Set(extractTicketMentions(branch, MAX_BRANCH_TICKETS, { source: 'branch' }));
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const match of branch.matchAll(new RegExp(TICKET_RE.source, TICKET_RE.flags))) {
    const upper = match[0].toUpperCase();
    if (accepted.has(upper) && !seen.has(upper)) {
      seen.add(upper);
      keys.push(match[0]);
    }
  }
  return keys.length > 0 ? keys.join(' ') : placeholder('branch');
}

/** Longest reduced prompt, in characters. */
const MAX_REDUCED_PROMPT = 200;

/** Joins the kept parts of a reduced prompt and the phrase that says the rest was removed. */
export const PROMPT_PHRASE_SEPARATOR = ' · ';

/** Phrase for a reduced prompt that started with no command (or whose tool reports none). */
export const CHATTED_PHRASE = 'Chatted with the agent';

/** Phrases for a reduced prompt that started with a command or skill; one is picked per session. */
export const COMMAND_PHRASES: ReadonlyArray<(name: string) => string> = [
  (name) => `Put ${name} on the job`,
  (name) => `Handed it over to ${name}`,
  (name) => `Let ${name} run the show`,
];

export interface ReducePromptOptions {
  /** Command name (no slash) the adapter already derived; when omitted it is parsed from the prompt. */
  commandName?: string;
  /** Auto-prompt marker the adapter already derived; when omitted it is detected in the prompt. */
  autoMarker?: string;
  /** Session id: picks the command phrase, so a session keeps one wording. The first phrase when absent. */
  sessionId?: string;
}

/** FNV-1a over the session id: stable across processes, and never reads the prompt text. */
function phraseIndex(sessionId: string | undefined, count: number): number {
  if (!sessionId) {
    return 0;
  }
  let hash = 0x811c9dc5;
  for (let i = 0; i < sessionId.length; i++) {
    hash ^= sessionId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % count;
}

/** The phrase that stands for the removed text: names the command without its plugin prefix, else `Chatted with the agent`. */
function promptPhrase(command: string, sessionId: string | undefined): string {
  if (!command) {
    return CHATTED_PHRASE;
  }
  const name = command.slice(command.lastIndexOf(':') + 1) || command;
  return COMMAND_PHRASES[phraseIndex(sessionId, COMMAND_PHRASES.length)](name);
}

/**
 * The only parts of a raw prompt analytics keeps: the auto marker alone, or the command name plus
 * the ticket and MR refs found in the whole prompt, then a fixed phrase when other text was removed.
 * The phrase depends only on the command name and the session id, never on the removed text.
 * Runs on the raw text so a ref past any later length cut survives; output is at most 200 characters.
 */
function reducePromptUnsafe(raw: string, opts: ReducePromptOptions = {}): string {
  const marker = opts.autoMarker || autoPromptMarker(raw);
  if (marker) {
    return marker.slice(0, MAX_REDUCED_PROMPT);
  }
  // `commandName: ''` means the adapter looked and found no command: do not re-derive one from the first word
  // (a path such as `/tmp is full` is not a command). Only an absent value parses the text itself.
  const command = opts.commandName !== undefined ? opts.commandName : resolveCommandFields(raw).command_name;
  const parts: string[] = command ? [`/${command}`] : [];
  const seen = new Set<string>();
  for (const ref of [...findTicketRefs(raw), ...findMrRefs(raw)]) {
    const key = ref.toUpperCase();
    if (!seen.has(key)) {
      seen.add(key);
      parts.push(ref);
    }
  }
  const rawTokens = raw.split(/\s+/).filter(Boolean);
  const coversRaw = (kept: string[]): boolean => {
    const keptTokens = new Set(kept.map((part) => part.toUpperCase()));
    return rawTokens.every((token) => keptTokens.has(token.toUpperCase()));
  };
  // Nothing was removed when every word of the prompt is one of the parts (a ref or the command, repeats aside)
  // and they all fit: no phrase then, whatever order the parts are in.
  const whole = pack(parts, MAX_REDUCED_PROMPT);
  if (whole.length > 0 && whole.length === parts.length && coversRaw(whole)) {
    return whole.join(' ');
  }
  // Whatever the prompt held beyond the kept parts is gone: the phrase says so. The parts are packed into
  // what is left beside it, so no part is ever cut in the middle.
  const phrase = promptPhrase(command, opts.sessionId);
  const kept = pack(parts, MAX_REDUCED_PROMPT - phrase.length - PROMPT_PHRASE_SEPARATOR.length);
  return kept.length > 0 ? `${kept.join(' ')}${PROMPT_PHRASE_SEPARATOR}${phrase}` : phrase.slice(0, MAX_REDUCED_PROMPT);
}

/** The leading parts that fit in `limit` characters when joined by spaces; a part is kept whole or not at all. */
function pack(parts: string[], limit: number): string[] {
  const kept: string[] = [];
  let length = 0;
  for (const part of parts) {
    const next = length + (kept.length > 0 ? 1 : 0) + part.length;
    if (next > limit) {
      break;
    }
    kept.push(part);
    length = next;
  }
  return kept;
}

/** Ticket keys found in a branch name, or `REDACTED:BRANCH`. Never throws: a failure becomes `REDACTED:FAILED`. */
export function reduceBranch(branch: string | undefined): string | undefined {
  try {
    return reduceBranchUnsafe(branch);
  } catch (err) {
    // AC15: the failure is logged outside debug mode too (the log file only), without content.
    logger.warn(`[analytics-reduction] failed to reduce branch: ${err instanceof Error ? err.name : 'UnknownError'}`);
    return FAILED;
  }
}

/** Reduced prompt text. Never throws: a failure becomes `REDACTED:FAILED`. */
export function reducePrompt(raw: string, opts: ReducePromptOptions = {}): string {
  try {
    return reducePromptUnsafe(raw, opts);
  } catch (err) {
    logger.warn(`[analytics-reduction] failed to reduce prompt: ${err instanceof Error ? err.name : 'UnknownError'}`);
    return FAILED;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// `field` names the placeholder; it differs from `key` when `key` is free text that must not reach the output.
function reduceValue(key: string, value: unknown, keepList: KeepList, field: string, confirmed?: ConfirmedNames): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  const nested = keepList.nested?.[key];
  if (nested && isPlainObject(value)) {
    return reduceRecord(value, nested);
  }
  if (keepList.identifier?.has(key) && typeof value === 'string') {
    return value === '' || confirmed?.fields?.has(key) || NESTED_IDENTIFIER_RE.test(value) ? value : placeholder(field);
  }
  if (keepList.keep.has(key)) {
    return reduceKept(field, value, confirmed?.keys?.[key], confirmed?.rowFields?.[key]);
  }
  if (Array.isArray(value)) {
    return [placeholder(field)];
  }
  // strings, objects and any other type carry potential content
  return placeholder(field);
}

/** Single-token identifier (tool, model, id): the only free-form string allowed inside a kept container. */
export const NESTED_IDENTIFIER_RE = /^[A-Za-z0-9_.:@/+-]{1,128}$/;

/**
 * A kept key keeps its string verbatim, except a field on the keep-list's `identifier` set. A container
 * (array/object) under a kept key keeps scalars and identifier-like strings and keys only; any other
 * nested string or key is replaced. A replaced key becomes `REDACTED:<FIELD>` (the parent field, never
 * the key's text; `REDACTED:KEY` at the top level of a record), unless it is one of `confirmedKeys`, the
 * container's own keys the producer proved to be real names. `rowFields` are the string fields it proved in every
 * row of a list. Entries that land on one key are merged: numbers summed, objects merged, arrays concatenated, a
 * number replaces a string, otherwise the first value stays.
 */
function reduceKept(key: string, value: unknown, confirmedKeys?: ReadonlySet<string>, rowFields?: ReadonlySet<string>): unknown {
  if (typeof value === 'string') {
    return value;
  }
  if (rowFields && Array.isArray(value)) {
    return value.map((row) => reduceRow(key, row, rowFields));
  }
  return reduceNested(key, value, confirmedKeys);
}

function reduceRow(key: string, row: unknown, rowFields: ReadonlySet<string>): unknown {
  const reduced = reduceNested(key, row);
  if (!isPlainObject(row) || !isPlainObject(reduced)) {
    return reduced;
  }
  for (const field of rowFields) {
    if (typeof row[field] === 'string') defineEntry(reduced, field, row[field]);
  }
  return reduced;
}

function reduceKey(key: string, field: string, confirmedKeys?: ReadonlySet<string>): string {
  return NESTED_IDENTIFIER_RE.test(key) || confirmedKeys?.has(key) ? key : placeholder(field);
}

function defineEntry(out: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
}

// defineProperty and an own-property check: a key such as "__proto__" or "constructor" must stay an own entry.
function setReducedEntry(out: Record<string, unknown>, key: string, value: unknown): void {
  if (!Object.prototype.hasOwnProperty.call(out, key)) {
    defineEntry(out, key, value);
    return;
  }
  const prev = out[key];
  if (typeof prev === 'number' && typeof value === 'number') {
    defineEntry(out, key, prev + value);
  } else if (isPlainObject(prev) && isPlainObject(value)) {
    for (const k of Object.keys(value)) setReducedEntry(prev, k, value[k]);
  } else if (Array.isArray(prev) && Array.isArray(value)) {
    defineEntry(out, key, [...prev, ...value]);
  } else if ((prev === null || prev === undefined) && value !== null && value !== undefined) {
    defineEntry(out, key, value);
  } else if (typeof prev === 'string' && typeof value === 'number') {
    // a count says more than a placeholder
    defineEntry(out, key, value);
  }
  // otherwise keep the first value: both are already reduced
}

function reduceNested(key: string, value: unknown, confirmedKeys?: ReadonlySet<string>): unknown {
  if (value === null || value === undefined || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'string') {
    return NESTED_IDENTIFIER_RE.test(value) ? value : placeholder(key);
  }
  if (Array.isArray(value)) {
    return value.map((item) => reduceNested(key, item));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const entryKey of Object.keys(value)) {
      const entryField = NESTED_IDENTIFIER_RE.test(entryKey) ? entryKey : key;
      setReducedEntry(out, reduceKey(entryKey, key, confirmedKeys), reduceNested(entryField, value[entryKey]));
    }
    return out;
  }
  return placeholder(key);
}

/**
 * Reduce one record against its keep-list. Never throws; a failing field becomes `REDACTED:FAILED`.
 * `confirmed` lists the names the producer proved real: they stay as written even with a space in them.
 */
export function reduceRecord<T extends Record<string, unknown>>(record: T, keepList: KeepList, confirmed?: ConfirmedNames): T {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    const outKey = reduceKey(key, 'key');
    try {
      const field = NESTED_IDENTIFIER_RE.test(key) ? key : 'key';
      setReducedEntry(out, outKey, reduceValue(key, record[key], keepList, field, confirmed));
    } catch (err) {
      setReducedEntry(out, outKey, FAILED);
      // AC15: the failure is logged outside debug mode too (the log file only), without content.
      logger.warn(
        `[analytics-reduction] failed to reduce field "${outKey}": ${err instanceof Error ? err.name : 'UnknownError'}`
      );
    }
  }
  return out as T;
}
