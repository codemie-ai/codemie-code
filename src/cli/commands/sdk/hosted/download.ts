import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import { HostedAppNotFoundError, type CodeMieClient, type HostedApplicationDownload } from 'codemie-sdk';
import { getSdkClient, outputJson } from '@/cli/commands/sdk/utils/cli-utils.js';
import { describeHostedRefusal, handleHostedError } from './errors.js';
import { ConfigurationError, PathSecurityError } from '@/utils/errors.js';
import { isPathWithinDirectory } from '@/utils/paths.js';
import {
  DownloadSizeMismatchError,
  EXIT_INTERRUPTED,
  isPortableName,
  isUnsafeName,
  removeCreatedSync,
  saveStream,
  trapSignals,
  type CreatedFile,
  type SaveOptions,
} from '@/utils/safe-save.js';

// The save core lives in @/utils/safe-save.js; these stay importable from here.
export { DownloadSizeMismatchError, removeCreatedSync, trapSignals, type CreatedFile };

const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);
const ZIP_TYPES = new Set(['application/zip', 'application/x-zip-compressed', 'application/x-zip']);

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

export type SaveDownloadOptions = SaveOptions;

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

/** Refuse a name that is empty, `.`/`..`, or holds a separator or a control character. */
function assertSafeName(name: string, shown: string): string {
  if (isUnsafeName(name)) {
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
  return ORIGINAL_EXTENSIONS.has(path.extname(name).toLowerCase()) && isPortableName(name);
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

/**
 * Save a download to `target` through the shared save core and return its byte count. Without `force` an
 * existing file or link is refused before a byte is read, and a file that appears meanwhile is never
 * replaced. With `force` the rename replaces whatever is at the target, a link itself included. On
 * failure or abort the files this save created are removed.
 */
export async function saveDownload(
  dl: HostedApplicationDownload,
  target: string,
  opts: SaveDownloadOptions,
): Promise<number> {
  return saveStream({ stream: dl.stream, contentLength: dl.content_length }, target, opts);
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
  const dl = await client.hostedApplications.downloadOriginal(appId, opts.version);
  let target: string;
  try {
    target = await resolveDownloadTarget(opts.output, dl.filename, dl.content_type, appId, process.cwd());
  } catch (error) {
    dl.stream.destroy();
    throw error;
  }
  const bytes = await saveDownload(dl, target, { force: Boolean(opts.force), signal, created });
  return { path: target, bytes };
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
