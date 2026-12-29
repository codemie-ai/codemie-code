import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { lstatSync, unlinkSync } from 'node:fs';
import { lstat, open, realpath, rename, stat, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { Transform, type TransformCallback, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { HostedAppNotFoundError, type CodeMieClient, type HostedApplicationDownload } from 'codemie-sdk';
import { getSdkClient, outputJson } from '@/cli/commands/sdk/utils/cli-utils.js';
import { describeHostedRefusal, handleHostedError } from './errors.js';
import { CodeMieError, ConfigurationError, PathSecurityError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { isPathWithinDirectory } from '@/utils/paths.js';
import { sanitizeLogArgs } from '@/utils/security.js';

const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);
const ZIP_TYPES = new Set(['application/zip', 'application/x-zip-compressed', 'application/x-zip']);
const TRAPPED_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** What a download prints when the CodeMie server has no download route yet. */
export const DOWNLOAD_UNSUPPORTED_MESSAGE =
  'This CodeMie server cannot download hosted apps yet: it has no download route. Ask your CodeMie administrator to update CodeMie.';

/**
 * A 404 the hosted API did not send: the hosted routes answer every 404 with an error code, so a 404
 * without one (FastAPI's own "Not Found") means the server has no download route. The SDK's narrower
 * classes (not a manager, no live version, not downloadable) keep their own messages.
 */
function isMissingDownloadRoute(error: unknown): boolean {
  return error instanceof HostedAppNotFoundError && error.constructor === HostedAppNotFoundError && error.code === undefined;
}
/** Extensions a default download name may keep: the kinds a hosted app is uploaded as. */
const ORIGINAL_EXTENSIONS = new Set(['.html', '.htm', '.zip']);
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const EXIT_INTERRUPTED = 130;
/** Longer than the server's worst-case queue (about 15 s), so a busy server answers before the client gives up. */
const DOWNLOAD_FIRST_BYTE_WAIT_SECONDS = 30;

/** The server sent a different number of bytes than its content length. */
export class DownloadSizeMismatchError extends CodeMieError {
  constructor(expected: number, received: number) {
    super(`The download is incomplete: expected ${expected} bytes, received ${received}. Nothing was saved.`);
    this.name = 'DownloadSizeMismatchError';
  }
}

export interface SaveDownloadOptions {
  force: boolean;
  signal?: AbortSignal;
  /**
   * The files this run has created and not handed over yet (the reservation and the temporary file):
   * added on creation, dropped once renamed or removed. A forced exit removes what is left.
   */
  created?: Set<CreatedFile>;
}

/** A file this run created, identified so cleanup never removes a file that replaced it. */
export interface CreatedFile {
  path: string;
  dev: number;
  ino: number;
}

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** Refuse a name that is empty, `.`/`..`, or holds a separator or a control character. */
function assertSafeName(name: string, shown: string): string {
  const unsafe =
    name === '' ||
    name === '.' ||
    name === '..' ||
    /[\\/]/.test(name) ||
    [...name].some((ch) => ch.charCodeAt(0) < 0x20);
  if (unsafe) {
    throw new PathSecurityError(shown, 'Not a safe file name');
  }
  return name;
}

function defaultExtension(contentType: string): string {
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (HTML_TYPES.has(mime)) return '.html';
  if (ZIP_TYPES.has(mime)) return '.zip';
  return '';
}

/** Whether a server-sent base name may name the file: an .html, .htm or .zip, no leading dot, no ':', no device name. */
function isPlainOriginal(name: string): boolean {
  return (
    ORIGINAL_EXTENSIONS.has(path.extname(name).toLowerCase()) &&
    !name.startsWith('.') &&
    !name.includes(':') &&
    !WINDOWS_DEVICE.test(name)
  );
}

/**
 * The original upload's name cut to its base name. A name the server did not send, or one that could
 * make a dot-file, a device name or a file of another kind, becomes `<app-id>` plus the extension of
 * the content type (or of a page or ZIP name).
 */
function originalName(filename: string | null, contentType: string, appId: string): string {
  if (filename !== null) {
    const base = assertSafeName(filename.split(/[\\/]/).pop() ?? '', filename);
    if (isPlainOriginal(base)) return base;
    const own = path.extname(base).toLowerCase();
    const extension = defaultExtension(contentType) || (ORIGINAL_EXTENSIONS.has(own) ? own : '');
    return assertSafeName(`${appId}${extension}`, appId);
  }
  return assertSafeName(`${appId}${defaultExtension(contentType)}`, appId);
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function realDirectory(dir: string): Promise<string> {
  let real: string;
  try {
    real = await realpath(dir);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      throw new ConfigurationError(`Output directory does not exist: ${dir}`);
    }
    throw error;
  }
  if (!(await isDirectory(real))) {
    throw new ConfigurationError(`Output directory is not a directory: ${dir}`);
  }
  return real;
}

/**
 * Where a download is saved. `output` is a file, or a directory that gets the original name; it
 * defaults to `cwd`. The target's directory must lie inside `cwd` after links are followed on both
 * sides. The returned path is built on that real directory.
 */
export async function resolveDownloadTarget(
  output: string | undefined,
  filename: string | null,
  contentType: string,
  appId: string,
  cwd: string,
): Promise<string> {
  const realCwd = await realpath(cwd);
  let dir: string;
  let name: string;
  if (output === undefined || output === '') {
    dir = cwd;
    name = originalName(filename, contentType, appId);
  } else {
    const resolved = path.resolve(cwd, output);
    if (/[\\/]$/.test(output) || (await isDirectory(resolved))) {
      dir = resolved;
      name = originalName(filename, contentType, appId);
    } else {
      dir = path.dirname(resolved);
      name = path.basename(resolved);
    }
  }
  const realDir = await realDirectory(dir);
  if (!isPathWithinDirectory(realCwd, realDir)) {
    throw new PathSecurityError(output ?? dir, 'Outside the working directory');
  }
  return path.join(realDir, name);
}

/** Create `file` exclusively: an existing file or link at that path is refused, never followed. */
async function createExclusive(file: string): Promise<{ handle: FileHandle; created: CreatedFile }> {
  const handle = await open(file, 'wx');
  try {
    const { dev, ino } = await handle.stat();
    return { handle, created: { path: file, dev, ino } };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Remove a file this run created, unless something else has replaced it since. */
async function removeCreated(file: CreatedFile | null): Promise<void> {
  if (!file) return;
  try {
    const st = await lstat(file.path);
    if (st.dev === file.dev && st.ino === file.ino) {
      await unlink(file.path);
    }
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      logger.debug('Download cleanup failed', ...sanitizeLogArgs({ path: file.path, code: errorCode(error) }));
    }
  }
}

/**
 * {@link removeCreated} for a forced exit, which cannot wait: synchronous, and silent, as the process is
 * about to end.
 */
export function removeCreatedSync(file: CreatedFile): void {
  try {
    const st = lstatSync(file.path);
    if (st.dev === file.dev && st.ino === file.ino) unlinkSync(file.path);
  } catch {
    // Already gone, or no longer ours.
  }
}

async function reserveTarget(target: string): Promise<CreatedFile> {
  try {
    const { handle, created } = await createExclusive(target);
    await handle.close();
    return created;
  } catch (error) {
    if (errorCode(error) === 'EEXIST') {
      throw new ConfigurationError(`${target} already exists. Pass --force to replace it.`);
    }
    throw error;
  }
}

function byteCounter(limit: number | undefined, onBytes: (bytes: number) => void): Transform {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
      bytes += chunk.length;
      onBytes(bytes);
      if (limit !== undefined && bytes > limit) {
        callback(new DownloadSizeMismatchError(limit, bytes));
        return;
      }
      callback(null, chunk);
    },
  });
}

async function waitClosed(stream: Writable | null): Promise<void> {
  if (stream && !stream.closed) {
    await once(stream, 'close').catch(() => undefined);
  }
}

/**
 * Stream a download into a temporary file in the target's directory and rename it over the target.
 * Without `force` the target is first reserved exclusively, so an existing file or link is refused and
 * never written through. With `force` the rename replaces whatever is at the target, a link itself
 * included. On failure or abort the temporary file and the reservation are removed.
 */
export async function saveDownload(
  dl: HostedApplicationDownload,
  target: string,
  opts: SaveDownloadOptions,
): Promise<void> {
  let reservation: CreatedFile | null = null;
  let temp: CreatedFile | null = null;
  let handle: FileHandle | null = null;
  let sink: Writable | null = null;
  try {
    opts.signal?.throwIfAborted();
    if (!opts.force) {
      reservation = await reserveTarget(target);
      opts.created?.add(reservation);
    }
    const tempPath = path.join(path.dirname(target), `.codemie-download-${randomBytes(6).toString('hex')}.tmp`);
    ({ handle, created: temp } = await createExclusive(tempPath));
    opts.created?.add(temp);
    sink = handle.createWriteStream();
    handle = null; // the write stream owns and closes it

    let bytes = 0;
    const counter = byteCounter(dl.content_length, (n) => {
      bytes = n;
    });
    await pipeline(dl.stream, counter, sink, opts.signal ? { signal: opts.signal } : {});
    if (dl.content_length !== undefined && bytes !== dl.content_length) {
      throw new DownloadSizeMismatchError(dl.content_length, bytes);
    }
    await waitClosed(sink);
    await rename(temp.path, target);
    // The target now holds the download: neither file is left to clean up.
    opts.created?.delete(temp);
    if (reservation) opts.created?.delete(reservation);
    temp = null;
    reservation = null;
  } catch (error) {
    dl.stream.destroy();
    sink?.destroy();
    await waitClosed(sink);
    await handle?.close().catch(() => undefined);
    await removeCreated(temp);
    await removeCreated(reservation);
    if (temp) opts.created?.delete(temp);
    if (reservation) opts.created?.delete(reservation);
    throw error;
  }
}

interface SignalTrap {
  signal: AbortSignal;
  readonly interrupted: boolean;
  release(): void;
}

/**
 * The first SIGINT/SIGTERM/SIGHUP aborts the download; a repeated one runs `onForcedExit` (which removes
 * the files this run created) and exits at once.
 */
export function trapSignals(onForcedExit: () => void = () => undefined): SignalTrap {
  const controller = new AbortController();
  const onSignal = (signal: NodeJS.Signals): void => {
    if (controller.signal.aborted) {
      onForcedExit();
      process.exit(EXIT_INTERRUPTED);
    }
    logger.debug(`[hosted-apps download] ${signal} received; aborting the download`);
    controller.abort();
  };
  for (const s of TRAPPED_SIGNALS) process.on(s, onSignal);
  return {
    signal: controller.signal,
    get interrupted(): boolean {
      return controller.signal.aborted;
    },
    release(): void {
      for (const s of TRAPPED_SIGNALS) process.removeListener(s, onSignal);
    },
  };
}

interface DownloadCommandOptions {
  json?: boolean;
  version?: string;
  output?: string;
  force?: boolean;
}

interface SavedDownload {
  path: string;
  bytes: number;
}

async function downloadTo(
  client: CodeMieClient,
  appId: string,
  opts: DownloadCommandOptions,
  signal: AbortSignal,
  created: Set<CreatedFile>,
): Promise<SavedDownload> {
  const dl = await client.hostedApplications.downloadOriginal(appId, opts.version, {
    connect_timeout: DOWNLOAD_FIRST_BYTE_WAIT_SECONDS,
  });
  let target: string;
  try {
    target = await resolveDownloadTarget(opts.output, dl.filename, dl.content_type, appId, process.cwd());
  } catch (error) {
    dl.stream.destroy();
    throw error;
  }
  await saveDownload(dl, target, { force: Boolean(opts.force), signal, created });
  return { path: target, bytes: (await lstat(target)).size };
}

async function runDownload(appId: string, opts: DownloadCommandOptions): Promise<void> {
  const json = Boolean(opts.json);
  const client = await getSdkClient({ json });
  const spinner = ora({ text: 'Downloading hosted app...', stream: json ? process.stderr : process.stdout }).start();
  const created = new Set<CreatedFile>();
  const trap = trapSignals(() => {
    for (const file of created) removeCreatedSync(file);
  });
  let saved: SavedDownload | undefined;
  let failure: unknown;
  try {
    saved = await downloadTo(client, appId, opts, trap.signal, created);
  } catch (error) {
    failure = error;
  } finally {
    trap.release();
    spinner.stop();
  }

  if (!saved) {
    const interrupted = trap.interrupted ? 'Download interrupted. Nothing was saved.' : null;
    const unsupported = !interrupted && isMissingDownloadRoute(failure) ? DOWNLOAD_UNSUPPORTED_MESSAGE : null;
    if (json) {
      const error =
        interrupted ??
        unsupported ??
        describeHostedRefusal(failure, { appId }) ??
        (failure instanceof Error ? failure.message : String(failure));
      outputJson({ app_id: appId, version_id: opts.version ?? null, path: null, bytes: null, error });
    }
    if (interrupted) {
      console.error(chalk.yellow(interrupted));
      process.exit(EXIT_INTERRUPTED);
    }
    if (unsupported) {
      console.error(chalk.red(unsupported));
      process.exit(1);
    }
    handleHostedError(failure, 'download hosted app', { appId });
  }
  if (json) {
    outputJson({ app_id: appId, version_id: opts.version ?? null, path: saved.path, bytes: saved.bytes });
    return;
  }
  console.log(chalk.green(`Saved ${saved.path} (${saved.bytes} bytes)`));
}

/** Register `download` on the hosted-apps group. */
export function addDownloadCommand(group: Command): void {
  group
    .command('download <id>')
    .description(
      "Save the original upload of an app's live version, or of --version, inside the working directory\n" +
        'Examples:\n' +
        '  $ codemie sdk hosted-apps download <id>\n' +
        '  $ codemie sdk hosted-apps download <id> --version <version-id> --output site.zip --force --json',
    )
    .option('--json', 'Output in JSON format')
    .option('--version <versionId>', 'Download this version instead of the live one')
    .option('--output <path>', 'File, or directory that gets the original name (default: working directory)')
    .option('--force', 'Replace an existing file or link at the target')
    .action(async (id: string, opts: DownloadCommandOptions) => {
      await runDownload(id, opts);
    });
}
