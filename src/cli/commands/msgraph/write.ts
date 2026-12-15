/**
 * The write gate every write command goes through: validate, dry run, send only with `--yes`, refuse `--yes` when
 * the run is headless. Also the input helpers a write needs (recipients, body with the AI line, attachments) and
 * the local-file writer that refuses to overwrite without `--force`.
 */

import { randomUUID } from 'node:crypto';
import { readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PathSecurityError } from '@/utils/errors.js';
import { isPathWithinDirectory } from '@/utils/paths.js';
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

/**
 * Write a local file for `--out` at a path from {@link resolveOutPath}. Without `force` an existing file or link is
 * refused; with it the data goes to a new file that is renamed over the old entry, so a link there is replaced,
 * never written through.
 */
export async function writeLocalFile(target: string, data: string | Uint8Array, options: { force?: boolean } = {}): Promise<void> {
  if (!options.force) {
    try {
      await writeFile(target, data, { flag: 'wx' });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw invalidInput(`"${target}" already exists; use --force to overwrite it.`);
      throw invalidInput(`Cannot write "${target}".`);
    }
  }
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, data, { flag: 'wx' });
    await rename(temp, target);
  } catch {
    await rm(temp, { force: true });
    throw invalidInput(`Cannot write "${target}".`);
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
  sink?: OutputSink;
}

export type WriteOutcome<R> = { sent: false } | { sent: true; result: R };

/** The one gate of every write. Prints `{sent:false, would, next}` or `{sent:true, …result}` and returns the outcome. */
export async function runWrite<R extends Record<string, unknown>>(options: WriteGateOptions<R>): Promise<WriteOutcome<R>> {
  const sink = options.sink ?? processSink;
  if (options.kind !== 'draft') {
    if (!options.yes) {
      writeJson(sink, { sent: false, would: await options.would(), next: DRY_RUN_NEXT });
      return { sent: false };
    }
    if (options.env.headless) {
      throw new MsgraphError('write_refused', 'Sending is refused in this unattended run (CODEMIE_MSGRAPH_HEADLESS or CODEMIE_NO_PROMPTS=1 is set).', {
        hint: 'Create a draft instead (mail draft) and let the user send it.',
      });
    }
  }
  await options.validate?.();
  const result = await options.perform();
  writeJson(sink, { sent: true, ...result });
  return { sent: true, result };
}
