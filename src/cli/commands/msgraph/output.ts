/**
 * Output for every `codemie msgraph` command: the shaper registry, per-command declarations (caps and scopes), the
 * list helper and text renderer, the shared `--json/--fields/--limit/--all/--page` flags, the `--page` token, the
 * compact JSON writer and the error document. It deliberately does not use `sdk/utils` `outputJson`.
 */

import type { Command } from 'commander';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { stripControlChars } from './body.js';
import type { MsgraphEnv } from './env.js';
import { MsgraphError, formatErrorLine, invalidInput } from './errors.js';
import type { ScopeNeed } from './auth/scopes.js';
import { buildTarget, splitTarget, type ApiVersion } from './graph/target.js';

// Time helpers live in time.ts; re-exported because every shaper formats times.
export { fmtLocal, fmtZoned, toUtcIso } from './time.js';

export interface OutputSink {
  writeOut(text: string): void;
  writeErr(text: string): void;
}

/**
 * The terminal. Text from Graph (subjects, names, chat topics, transcripts) is written by other people, so control
 * characters are removed before anything reaches it: an escape sequence in a subject must not drive the terminal.
 * JSON keeps its data: JSON.stringify already escapes C0 controls, and only DEL and C1 controls (0x7f-0x9f, which
 * JSON.stringify leaves raw and which include the single-byte CSI) are dropped.
 */
export const processSink: OutputSink = {
  writeOut: (text) => void process.stdout.write(stripControlChars(text)),
  writeErr: (text) => void process.stderr.write(stripControlChars(text)),
};

export type Shaped = Record<string, unknown>;

/** One entity's stable JSON shape and its one-line text form. */
export interface Shaper {
  /** The valid top-level `--fields` names. */
  fields: readonly string[];
  /** Raw Graph item to the stable shape; no raw Graph fields may leak. */
  shape(raw: unknown): Shaped;
  /** One compact text line for a shaped item. */
  line(item: Shaped): string;
}

const shapers = new Map<string, Shaper>();

export function registerShaper(name: string, shaper: Shaper): void {
  shapers.set(name, shaper);
}

export function getShaper(name: string): Shaper {
  const shaper = shapers.get(name);
  if (!shaper) throw new Error(`No msgraph shaper registered as "${name}"`);
  return shaper;
}

/** What a command declares once: its default and hard item caps and the scopes it needs. */
export interface CommandDeclaration {
  /** Group and command, e.g. `mail list`; the page token is bound to it. */
  command: string;
  shaper: string;
  defaultLimit: number;
  /** The `--all` cap, also the ceiling of `--limit`. */
  hardCap: number;
  scopes: readonly ScopeNeed[];
}

const declarations = new Map<string, CommandDeclaration>();

export function declareCommand(declaration: CommandDeclaration): void {
  declarations.set(declaration.command, declaration);
}

export function getDeclaration(command: string): CommandDeclaration {
  const declaration = declarations.get(command);
  if (!declaration) throw new Error(`No msgraph command declared as "${command}"`);
  return declaration;
}

/** Shared flags of a list command, as parsed by commander. */
export interface RawListFlags {
  json?: boolean;
  fields?: string;
  limit?: string | number;
  all?: boolean;
  page?: string;
}

export interface ListFlags {
  json: boolean;
  fields?: string[];
  limit: number;
  all: boolean;
  page?: string;
}

/** Add `--json` and `--fields` (every data command). */
export function addOutputFlags(command: Command): Command {
  return command.option('--json', 'Print the stable JSON shape').option('--fields <a,b,c>', 'With --json, keep only these top-level fields');
}

/** Add the shared list flags: `--json --fields --limit --all --page` (no `--page` for a list that has no token, `page: false`). */
export function addListFlags(command: Command, options: { page?: boolean } = {}): Command {
  const flagged = addOutputFlags(command)
    .option('--limit <n>', 'Maximum number of items')
    .option('--all', 'Follow paging up to the command hard cap');
  return options.page === false ? flagged : flagged.option('--page <token>', 'Continue from the next token a cut-off result printed');
}

export function parseFields(shaperName: string, raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const valid = getShaper(shaperName).fields;
  const wanted = raw.split(',').map((f) => f.trim()).filter(Boolean);
  const unknown = wanted.filter((f) => !valid.includes(f));
  if (unknown.length > 0) {
    throw invalidInput(`Unknown field${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Valid fields: ${valid.join(', ')}`);
  }
  return wanted;
}

/** Resolve the shared flags against a command's declaration: limit clamped to the hard cap, fields validated. */
export function resolveListFlags(command: string, raw: RawListFlags): ListFlags {
  const declaration = getDeclaration(command);
  let limit = declaration.defaultLimit;
  if (raw.limit !== undefined) {
    const parsed = typeof raw.limit === 'number' ? raw.limit : /^\d+$/.test(raw.limit.trim()) ? Number.parseInt(raw.limit, 10) : Number.NaN;
    if (!Number.isInteger(parsed) || parsed < 1) throw invalidInput('--limit must be a positive whole number.');
    limit = parsed;
  }
  if (raw.all) limit = declaration.hardCap;
  return {
    json: raw.json === true,
    fields: parseFields(declaration.shaper, raw.fields),
    limit: Math.min(limit, declaration.hardCap),
    all: raw.all === true,
    page: raw.page,
  };
}

export function writeJson(sink: OutputSink, value: unknown): void {
  sink.writeOut(`${JSON.stringify(value)}\n`);
}

/** Keep only `fields` of a shaped item, in the order asked for; all of it when no `--fields` was given. */
export function pickFields(item: Shaped, fields: readonly string[] | undefined): Shaped {
  if (!fields) return item;
  return Object.fromEntries(fields.filter((f) => f in item).map((f) => [f, item[f]]));
}

export interface EmitListInput {
  command: string;
  /** Raw Graph items; shaped here. */
  items: readonly unknown[];
  flags: ListFlags;
  /** The known total, when Graph gave one. */
  total?: number;
  /** A `--page` token for the rest, when there is one. */
  nextToken?: string;
  /** More exist beyond these items even without a token. */
  more?: boolean;
  /** Replaces "use --limit / --page" in the footer, for a list the shared flags do not page. */
  hint?: string;
}

/**
 * `$top` for a list of `limit` items when Graph serves at most `max` per page: the even split of `limit` over the
 * fewest pages, so a page boundary falls on `limit` and the `--page` token resumes exactly after the last item shown.
 */
export function pageTop(limit: number, max: number): string {
  return String(Math.ceil(limit / Math.ceil(limit / max)));
}

/** Print a list: compact text with a footer when cut, or `{items, total?, next?}` with `--json`. */
export function emitList(input: EmitListInput, sink: OutputSink = processSink): void {
  const declaration = getDeclaration(input.command);
  const shaper = getShaper(declaration.shaper);
  const cutByLimit = input.items.length > input.flags.limit;
  const shown = input.items.slice(0, input.flags.limit).map((raw) => shaper.shape(raw));
  const cut = cutByLimit || input.more === true || input.nextToken !== undefined || (input.total !== undefined && input.total > shown.length);

  if (input.flags.json) {
    const doc: Record<string, unknown> = { items: shown.map((item) => pickFields(item, input.flags.fields)) };
    if (input.total !== undefined) doc.total = input.total;
    if (input.nextToken !== undefined) doc.next = input.nextToken;
    writeJson(sink, doc);
    return;
  }
  for (const item of shown) sink.writeOut(`${shaper.line(item)}\n`);
  if (cut) {
    sink.writeOut(`(${shown.length} of ${input.total ?? 'more'} — ${input.hint ?? 'use --limit / --page'})\n`);
    if (input.nextToken !== undefined) sink.writeOut(`next: ${input.nextToken}\n`);
  }
}

/** The `--page` token: only the issuing command, version, relative path and query; it never holds a host. */
export function encodePageToken(command: string, version: ApiVersion, path: string, query: string): string {
  return Buffer.from(JSON.stringify({ c: command, v: version, p: path, q: query })).toString('base64url');
}

/** The token for a validated nextLink of `command`. */
export function pageTokenFor(command: string, link: URL): string {
  const { version, path, query } = splitTarget(link);
  return encodePageToken(command, version, path, query);
}

export function decodePageToken(command: string, token: string): { version: ApiVersion; path: string; query: string } {
  const bad = (): never => {
    throw invalidInput('The --page token is not valid for this command.', 'Use the next token printed by the same command, unchanged.');
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  } catch {
    return bad();
  }
  const t = parsed as { c?: unknown; v?: unknown; p?: unknown; q?: unknown } | null;
  if (!t || typeof t !== 'object' || t.c !== command || (t.v !== 'v1.0' && t.v !== 'beta') || typeof t.p !== 'string' || typeof t.q !== 'string') {
    return bad();
  }
  return { version: t.v, path: t.p, query: t.q };
}

/** The first request of a list: `--page` rebuilt through the target builder, else the command's own first page. */
export function resolveListTarget(env: MsgraphEnv, command: string, token: string | undefined, first: () => URL): URL {
  if (token === undefined) return first();
  const { version, path, query } = decodePageToken(command, token);
  if (/[#\s]/.test(query)) throw invalidInput('The --page token is not valid for this command.');
  const url = buildTarget(env, path, undefined, version);
  if (query) url.search = `?${query}`;
  return url;
}

/** `{status:"error", error:{code, message, hint}}`, the contract's error document. */
export function errorDocument(error: MsgraphError): {
  status: 'error';
  error: { code: string; message: string; hint: string | null; outcome_unknown?: true };
} {
  const body: { code: string; message: string; hint: string | null; outcome_unknown?: true } = {
    code: error.code,
    message: error.message,
    hint: error.hint ?? null,
  };
  if (error.outcomeUnknown) body.outcome_unknown = true;
  return { status: 'error', error: body };
}

/** Print an error (stderr line, or the document on stdout with `--json`) and return its exit code. */
export function reportError(error: unknown, json: boolean, sink: OutputSink = processSink): 1 | 2 | 3 {
  if (!(error instanceof MsgraphError)) {
    // Not a failure the family names: keep the details for the debug log, show the user one line.
    logger.debug('[msgraph] unexpected error', ...sanitizeLogArgs({ name: (error as Error)?.name, message: (error as Error)?.message, stack: (error as Error)?.stack }));
  }
  const known =
    error instanceof MsgraphError ? error : new MsgraphError('graph_error', error instanceof Error ? error.message : 'Unexpected error');
  if (json) writeJson(sink, errorDocument(known));
  else sink.writeErr(`${formatErrorLine(known)}\n`);
  return known.exitCode;
}

/** Run a command action: any failure is reported once and becomes the process exit code (0 otherwise). */
export async function runAction(json: boolean, action: () => Promise<void>, sink: OutputSink = processSink): Promise<void> {
  try {
    await action();
  } catch (error) {
    process.exitCode = reportError(error, json, sink);
  }
}
