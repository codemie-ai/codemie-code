/**
 * The write gate every write command goes through: validate, dry run, send only with `--yes`, refuse `--yes` when
 * the run is headless. Also the input helpers a write needs (recipients, body with the AI line, attachments) and
 * the local-file writer that refuses to overwrite without `--force`.
 */

import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { PathSecurityError } from '@/utils/errors.js';
import { isPathWithinDirectory } from '@/utils/paths.js';
import {
  DownloadSizeMismatchError,
  TargetExistsError,
  isPortableName,
  isUnsafeName,
  removeCreatedSync,
  saveStream,
  trapSignals,
  type CreatedFile,
  type SaveSource,
} from '@/utils/safe-save.js';
import type { DownloadBody } from './graph/send.js';
import type { MsgraphEnv } from './env.js';
import { MsgraphError, invalidInput } from './errors.js';
import { escapeHtml, htmlToText, markdownToHtml } from './body.js';
import { processSink, writeJson, type OutputSink } from './output.js';

export const DRY_RUN_NEXT =
  'Nothing was sent. Show the user exactly this; run the same command with --yes only after they agree.';

const EMAIL = /^[^\s@<>(),;:"\\[\]]+@[^\s@<>(),;:"\\[\]]+\.[^\s@<>(),;:"\\[\]]+$/;

/** Commander collector of a repeatable option: `--to a --to b` gives `['a', 'b']`. */
export function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/** Split comma-separated (and repeated) values and validate each address; nothing given is an empty list. */
export function parseRecipients(raw: string | readonly string[] | undefined, flag: string): string[] {
  const values = raw === undefined ? [] : typeof raw === 'string' ? [raw] : raw;
  const out: string[] = [];
  for (const value of values) {
    for (const part of value.split(',')) {
      const address = part.trim();
      if (!address) continue;
      if (!EMAIL.test(address)) throw invalidInput(`${flag}: "${address.replace(/[\r\n]/g, ' ').slice(0, 80)}" is not a valid email address.`);
      out.push(address);
    }
  }
  return out;
}

export interface BodyInput {
  /** A Markdown file. */
  file?: string;
  /** A short plain text. */
  text?: string;
  /** Model name for the disclosure line. */
  ai?: string;
  /** The `--file` or `--text` content is HTML and goes out as it is. */
  html?: boolean;
}

export interface ResolvedBody {
  /** The HTML to send, with the disclosure line when asked. */
  html: string;
  /** The text a dry run shows: the same content, disclosure line included. */
  text: string;
}

function textToHtml(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => `<p>${p.split('\n').map(escapeHtml).join('<br>')}</p>`)
    .join('');
}

/** Resolve `--file` xor `--text` (non-empty) and `--ai` into the HTML to send and the text to show. */
export async function resolveBody(input: BodyInput): Promise<ResolvedBody> {
  if (input.file !== undefined && input.text !== undefined) throw invalidInput('Give either --file or --text, not both.');
  if (input.file === undefined && input.text === undefined) throw invalidInput('A message body is required: use --file <markdown> or --text "<text>".');
  let source: string;
  if (input.file !== undefined) {
    try {
      source = await readFile(input.file, 'utf8');
    } catch {
      throw invalidInput(`Cannot read the --file "${input.file}".`);
    }
  } else {
    source = input.text as string;
  }
  if (source.trim() === '') throw invalidInput('The message body is empty.');
  let html = input.html ? source : input.file !== undefined ? markdownToHtml(source) : textToHtml(source);
  let text = input.html ? htmlToText(source) : source.trim();
  if (input.ai !== undefined) {
    const model = input.ai.replace(/\s+/g, ' ').trim();
    if (!model) throw invalidInput('--ai needs a model name.');
    const line = `This message was written or edited by ${model}.`;
    html += `<p><em>${escapeHtml(line)}</em></p>`;
    text += `\n\n_${line}_`;
  }
  return { html, text };
}

export interface AttachmentInfo {
  path: string;
  size: number;
}

/** Paths and sizes of the files to attach, for the dry run; a missing or non-file path is an input error. */
export async function describeAttachments(paths: readonly string[]): Promise<AttachmentInfo[]> {
  const out: AttachmentInfo[] = [];
  for (const path of paths) {
    try {
      const info = await stat(path);
      if (!info.isFile()) throw new Error('not a file');
      out.push({ path, size: info.size });
    } catch {
      throw invalidInput(`Cannot attach "${path}": not a readable file.`);
    }
  }
  return out;
}

/**
 * The real path an `--out` value names. Its folder must exist and lie inside the working directory once links are
 * resolved on both sides (security guide: resolve and validate every path); the file name itself is kept as given.
 */
export async function resolveOutPath(out: string, cwd: string = process.cwd()): Promise<string> {
  const resolved = path.resolve(cwd, out);
  let folder: string;
  try {
    folder = await realpath(path.dirname(resolved));
  } catch {
    throw invalidInput(`Cannot write "${out}": its folder does not exist.`);
  }
  if (!isPathWithinDirectory(await realpath(cwd), folder)) {
    throw new MsgraphError('invalid_input', `"${out}" is outside the working directory.`, {
      hint: 'Give a path inside the working directory, or run the command from the folder the file belongs in.',
      cause: new PathSecurityError(out, 'Outside the working directory'),
    });
  }
  return path.join(folder, path.basename(resolved));
}

const AGENT_FILE_NAMES = new Set(['claude.md', 'claude.local.md', 'agents.md', 'gemini.md']);
const RENAME_HINT = 'The name Graph gave this item cannot be used as a file name here; rename the item or copy it by hand.';

/** The name Graph gives an item, checked before it becomes a local file name; anything unsafe or agent-owned is refused. */
export function checkMetadataName(name: string | undefined): string {
  // Windows drops trailing dots and spaces, so `CLAUDE.md.` would become the agent file.
  if (name === undefined || /[. ]$/.test(name) || isUnsafeName(name) || !isPortableName(name) || AGENT_FILE_NAMES.has(name.replace(/[. ]+$/, '').toLowerCase())) {
    throw invalidInput('The item has a name that cannot be used as a local file name.', RENAME_HINT);
  }
  return name;
}

/**
 * The place a download goes: an existing folder (the item's own name is used) or a file path, either inside the
 * working directory once links are resolved. No `--out` means the working directory.
 */
export async function resolveDownloadOut(out: string | undefined, cwd: string = process.cwd()): Promise<{ folder: string; file?: string }> {
  const realCwd = await realpath(cwd);
  if (out === undefined) return { folder: realCwd };
  const resolved = path.resolve(cwd, out);
  let isFolder = false;
  try {
    isFolder = (await stat(resolved)).isDirectory();
  } catch {
    isFolder = false;
  }
  if (isFolder) {
    const folder = await realpath(resolved);
    if (!isPathWithinDirectory(realCwd, folder)) {
      throw new MsgraphError('invalid_input', `"${out}" is outside the working directory.`, {
        hint: 'Give a path inside the working directory, or run the command from the folder the file belongs in.',
        cause: new PathSecurityError(out, 'Outside the working directory'),
      });
    }
    return { folder };
  }
  const target = await resolveOutPath(out, cwd);
  return { folder: path.dirname(target), file: path.basename(target) };
}

/** The local path of a download: the file name from `--out`, else the checked name Graph gave the item. */
export function downloadTarget(out: { folder: string; file?: string }, metadataName: string | undefined): string {
  return path.join(out.folder, out.file ?? checkMetadataName(metadataName));
}

/** A readable over the chunks whose teardown does not wait for a read still pending, so an interrupt ends the save at once. */
function chunkStream(chunks: AsyncIterable<Uint8Array>): Readable {
  const iterator = chunks[Symbol.asyncIterator]();
  return new Readable({
    read(): void {
      iterator.next().then(
        (step) => this.push(step.done ? null : step.value),
        (error: unknown) => this.destroy(error instanceof Error ? error : new Error(String(error)))
      );
    },
    destroy(error, callback): void {
      Promise.resolve(iterator.return?.()).catch(() => undefined);
      callback(error);
    },
  });
}

function toSource(data: string | Uint8Array | DownloadBody): SaveSource {
  if (typeof data === 'string' || data instanceof Uint8Array) {
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    return { stream: Readable.from([bytes]), contentLength: bytes.length };
  }
  return { stream: chunkStream(data.chunks), contentLength: data.contentLength };
}

function mapSaveError(error: unknown, target: string, interrupted: boolean, forceFlag: boolean): MsgraphError {
  if (error instanceof MsgraphError) return error;
  if (error instanceof TargetExistsError) {
    return invalidInput(forceFlag ? `"${target}" already exists; use --force to overwrite it.` : `"${target}" already exists.`);
  }
  if (error instanceof DownloadSizeMismatchError) return new MsgraphError('graph_error', 'The download is incomplete; nothing was saved.', { cause: error });
  if (interrupted) {
    return new MsgraphError('graph_error', 'The transfer was interrupted; nothing was saved.', { cause: error });
  }
  if (error instanceof PathSecurityError) return invalidInput(`Cannot write "${target}".`);
  if (typeof (error as { code?: unknown } | null)?.code === 'string' && String((error as { code: string }).code).startsWith('E')) {
    return invalidInput(`Cannot write "${target}".`);
  }
  return new MsgraphError('graph_error', 'The download failed; nothing was saved.', { cause: error });
}

/**
 * Write a local file at a path from {@link resolveOutPath} or {@link downloadTarget} and return its size. The data
 * goes to a temporary file that is committed only when complete; without `force` an existing file or link is
 * refused, with it the entry is replaced, never written through. An interrupt or a failure leaves nothing behind.
 * `forceFlag` says whether the refusal may name the `--force` flag.
 */
export async function writeLocalFile(
  target: string,
  data: string | Uint8Array | DownloadBody,
  options: { force?: boolean; forceFlag?: boolean } = {}
): Promise<number> {
  const created = new Set<CreatedFile>();
  const trap = trapSignals(() => created.forEach(removeCreatedSync));
  try {
    return await saveStream(toSource(data), target, { force: options.force === true, signal: trap.signal, created });
  } catch (error) {
    // A timer abort from the client is not a user interrupt: it propagates so the client maps it to its timeout error.
    if (!trap.interrupted && (error as { name?: string } | null)?.name === 'AbortError') throw error;
    throw mapSaveError(error, target, trap.interrupted, options.forceFlag === true);
  } finally {
    trap.release();
  }
}

export interface WriteGateOptions<R extends Record<string, unknown>> {
  env: MsgraphEnv;
  /** `--yes`. */
  yes: boolean;
  /** `send` (default): dry run unless `--yes`, refused when headless. `draft`: exempt from both, performed at once. */
  kind?: 'send' | 'draft';
  /**
   * The checks of the write itself (sign-in, write scopes). A dry run skips them: a preview needs no send permission.
   * A draft runs them first; a send runs them after the headless refusal, so an unattended run always exits 3.
   */
  validate?: () => void | Promise<void>;
  /** The `would` object of the dry run (recipients/target, subject, text, attachments). */
  would: () => Record<string, unknown> | Promise<Record<string, unknown>>;
  /** The actual write; its fields are merged into `{sent:true, …}`. */
  perform: () => Promise<R>;
  /**
   * A write that needs an `--if-match` value. `would()` returns it as `ifMatch`; a dry run's `next` names the command
   * with it, and `--yes` without `given` is refused before `validate` and `perform`.
   */
  precondition?: { given: string | undefined; command: readonly string[]; /** Extra flags the dry run's `next` command carries, from the `would` object. */ extra?: (would: Record<string, unknown>) => string };
  /** Where to look when `perform` throws an error whose outcome is unknown; replaces that error's hint. */
  checkAt?: string;
  sink?: OutputSink;
}

const SAFE_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/** A value quoted for a POSIX shell, so a command printed in `next` can be pasted as it is. */
export function shellQuote(value: string): string {
  return SAFE_WORD.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A Graph answer with one of `statuses` becomes a `conflict` carrying `hint`; any other error is returned as it is. */
export function asConflict(error: unknown, statuses: readonly number[], hint: string): unknown {
  if (error instanceof MsgraphError && error.status !== undefined && statuses.includes(error.status)) {
    return new MsgraphError('conflict', error.message, { hint, status: error.status, cause: error });
  }
  return error;
}

function dryRunNext(precondition: WriteGateOptions<Record<string, unknown>>['precondition'], would: Record<string, unknown>): string {
  if (!precondition || typeof would.ifMatch !== 'string') return DRY_RUN_NEXT;
  const command = precondition.command.map(shellQuote).join(' ');
  return `${DRY_RUN_NEXT} Run: codemie msgraph ${command} --yes --if-match ${shellQuote(would.ifMatch)}${precondition.extra ? ` ${precondition.extra(would)}` : ''}`;
}

async function performChecked<R extends Record<string, unknown>>(options: WriteGateOptions<R>): Promise<R> {
  try {
    return await options.perform();
  } catch (error) {
    if (options.checkAt !== undefined && error instanceof MsgraphError && error.outcomeUnknown) {
      throw new MsgraphError(error.code, error.message, { hint: options.checkAt, outcomeUnknown: true, status: error.status, cause: error.cause });
    }
    throw error;
  }
}

export type WriteOutcome<R> = { sent: false } | { sent: true; result: R };

/** The one gate of every write. Prints `{sent:false, would, next}` or `{sent:true, …result}` and returns the outcome. */
export async function runWrite<R extends Record<string, unknown>>(options: WriteGateOptions<R>): Promise<WriteOutcome<R>> {
  const sink = options.sink ?? processSink;
  if (options.kind !== 'draft') {
    if (!options.yes) {
      const would = await options.would();
      writeJson(sink, { sent: false, would, next: dryRunNext(options.precondition, would) });
      return { sent: false };
    }
    if (options.env.headless) {
      throw new MsgraphError('write_refused', 'Sending is refused in this unattended run (CODEMIE_MSGRAPH_HEADLESS or CODEMIE_NO_PROMPTS=1 is set).', {
        hint: 'Create a draft instead (mail draft) and let the user send it.',
      });
    }
    if (options.precondition && !options.precondition.given?.trim()) {
      throw invalidInput('--yes needs --if-match.', 'Run the command without --yes first; it prints the --if-match value.');
    }
  }
  await options.validate?.();
  const result = await performChecked(options);
  writeJson(sink, { sent: true, ...result });
  return { sent: true, result };
}
