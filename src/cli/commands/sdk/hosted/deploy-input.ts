import { constants, type Stats } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { AsyncZipDeflate, unzipSync, Zip, ZipDeflate, type UnzipFileInfo } from 'fflate';
import { ConfigurationError, PathSecurityError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { isPathWithinDirectory } from '@/utils/paths.js';
import { sanitizeLogArgs } from '@/utils/security.js';

/** One file of a deploy input. Directories are never entries. */
export interface InputEntry {
  /** The path inside the artifact, `/`-separated; NFC-normalized for a folder. */
  path: string;
  size: number;
  /** Packaging metadata (`__MACOSX/…`, `.DS_Store`): counted apart, never refused, left out of a folder's pack. */
  metadata: boolean;
  read(): Promise<Buffer>;
}

export interface DeployInput {
  kind: 'html' | 'zip' | 'folder';
  /** The upload name: the file's own name, or `<folder>.zip`. */
  filename: string;
  entries: InputEntry[];
  /** Links inside a folder: not followed, not packed. */
  links: string[];
  /** The bytes to upload. Set on read for an HTML file or a ZIP; for a folder, set by {@link buildArtifact}. */
  artifact?: Buffer;
}

/** The input is refused before it is read; each refusal names a limit. */
export class DeployInputRefusedError extends ConfigurationError {
  constructor(public readonly refusals: string[]) {
    super(refusals.join('\n'));
    this.name = 'DeployInputRefusedError';
  }
}

const HTML_EXTENSIONS = new Set(['.html', '.htm']);
/** ZIP entries inflated on read, for the other-sites scan. */
const INSPECTED_EXTENSIONS = new Set(['.html', '.htm', '.css']);
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

// codemie core/hosted_applications/paths.py:23 and content_policy.py:21
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const RESERVED_PREFIX = '_platform';
const UNSAFE_CHARACTER = /[\\:%?#]/;
const OTHER_CHARACTER = /\p{C}/u;

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

function toBuffer(data: Uint8Array): Buffer {
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

/** The platform's path rule, codemie core/hosted_applications/paths.py:28-44 (canonical_artifact_path). */
function failsPathRule(value: string): boolean {
  const parts = value.split('/');
  return (
    value === '' ||
    Buffer.byteLength(value, 'utf8') > 240 ||
    parts.length > 20 ||
    UNSAFE_CHARACTER.test(value) ||
    OTHER_CHARACTER.test(value) ||
    value.normalize('NFC') !== value ||
    parts.some(
      (part) =>
        part === '' ||
        part === '.' ||
        part === '..' ||
        part.endsWith('.') ||
        part.endsWith(' ') ||
        WINDOWS_RESERVED.test(part),
    ) ||
    parts[0].toLowerCase() === RESERVED_PREFIX
  );
}

/**
 * Why the platform always rejects this entry, or null: its path rule, a dot-prefixed part, or a
 * `.map` file (codemie core/hosted_applications/validation.py:215-227). A dot-prefixed folder is
 * named once, as `<folder>/`. The platform's suffix and name lists stay with the platform.
 */
function entryRefusal(entryPath: string): string | null {
  if (failsPathRule(entryPath)) {
    return `${entryPath}: the platform's path rule refuses this name`;
  }
  const parts = entryPath.split('/');
  const dot = parts.findIndex((part) => part.startsWith('.'));
  if (dot >= 0) {
    const named = dot < parts.length - 1 ? `${parts.slice(0, dot + 1).join('/')}/` : entryPath;
    return `${named}: dot-prefixed files and folders are refused`;
  }
  if (entryPath.toLowerCase().endsWith('.map')) {
    return `${entryPath}: .map files are refused`;
  }
  return null;
}

/** Packaging metadata, counted apart (codemie validation.py:377-382). */
function isMetadata(entryPath: string): boolean {
  return entryPath.startsWith('__MACOSX/') || path.posix.basename(entryPath) === '.DS_Store';
}

/** A numeric limit, or undefined when the capabilities do not carry it. */
function numericLimit(limits: Record<string, unknown>, key: string): number | undefined {
  const value = limits[key];
  return typeof value === 'number' ? value : undefined;
}

/**
 * The size refusal of the artifact, following the SDK's local check: no limits, no refusal; otherwise
 * the artifact kind's key must be present. An HTML file uploads as `html_bytes`; a ZIP and a packed
 * folder as `zip_bytes`. `size` is undefined for a folder not packed yet.
 */
function byteRefusal(
  kind: DeployInput['kind'],
  filename: string,
  size: number | undefined,
  limits: Record<string, unknown>,
): string | null {
  if (Object.keys(limits).length === 0) return null;
  const key = kind === 'html' ? 'html_bytes' : 'zip_bytes';
  const limit = numericLimit(limits, key);
  if (limit === undefined) {
    return `limits unavailable: the capabilities carry no ${key} limit for ${filename}`;
  }
  if (size !== undefined && size > limit) {
    return `${filename} is ${size} bytes, over the ${key} limit ${limit}`;
  }
  return null;
}

/** Read a file without following a link that replaced it since it was checked. */
async function readNoFollow(file: string): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | NO_FOLLOW);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * Read a folder entry on packing. `full` was built under the real `root` from names the walk saw; a
 * folder on its path that was swapped for a link since then would lead the open elsewhere, so the
 * entry is refused unless the real path of its folder still lies inside `root`.
 */
async function readInside(root: string, full: string, shown: string): Promise<Buffer> {
  const realParent = await realpath(path.dirname(full));
  if (!isPathWithinDirectory(root, realParent)) {
    throw new PathSecurityError(shown, 'A folder on its path became a link to outside the input folder');
  }
  return readNoFollow(full);
}

async function lstatInput(resolved: string, argPath: string): Promise<Stats> {
  try {
    return await lstat(resolved);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new ConfigurationError(`No such file or folder: ${argPath}`);
    }
    throw error;
  }
}

function fileKind(name: string): 'html' | 'zip' | null {
  const extension = path.extname(name).toLowerCase();
  if (HTML_EXTENSIONS.has(extension)) return 'html';
  if (extension === '.zip') return 'zip';
  return null;
}

function htmlInput(filename: string, bytes: Buffer): DeployInput {
  const entry: InputEntry = { path: filename, size: bytes.length, metadata: false, read: () => Promise.resolve(bytes) };
  return { kind: 'html', filename, entries: [entry], links: [], artifact: bytes };
}

function zipEntryBytes(zipBytes: Buffer, name: string, inflated: Uint8Array | undefined): Buffer {
  const data = inflated ?? unzipSync(zipBytes, { filter: (file) => file.name === name })[name];
  if (!(data instanceof Uint8Array)) {
    throw new ConfigurationError(`Cannot read ${name} from the ZIP`);
  }
  return toBuffer(data);
}

/**
 * Inspect a ZIP in memory: record every file's name and size, and inflate only HTML and CSS entries
 * (within `file_bytes` when known). Other entries are inflated when read.
 */
function zipInput(filename: string, bytes: Buffer, limits: Record<string, unknown>, argPath: string): DeployInput {
  const fileLimit = numericLimit(limits, 'file_bytes');
  const listed: UnzipFileInfo[] = [];
  let inflated: Record<string, Uint8Array>;
  try {
    inflated = unzipSync(bytes, {
      filter: (file) => {
        if (file.name.endsWith('/')) return false;
        listed.push(file);
        return (
          INSPECTED_EXTENSIONS.has(path.posix.extname(file.name).toLowerCase()) &&
          (file.compression === 0 || file.compression === 8) &&
          (fileLimit === undefined || file.originalSize <= fileLimit)
        );
      },
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ConfigurationError(`${argPath} is not a readable ZIP archive: ${reason}`);
  }
  const entries = listed.map((file): InputEntry => {
    const own = Object.hasOwn(inflated, file.name) ? inflated[file.name] : undefined;
    return {
      path: file.name,
      size: file.originalSize,
      metadata: isMetadata(file.name),
      read: () => Promise.resolve().then(() => zipEntryBytes(bytes, file.name, own)),
    };
  });
  return { kind: 'zip', filename, entries, links: [], artifact: bytes };
}

/**
 * Walk a folder with lstat: links are listed, not followed; names are NFC-normalized. `root` is a
 * real path; each file is read on packing only while its folder's real path stays inside it.
 */
async function folderInput(root: string, filename: string): Promise<DeployInput> {
  const entries: InputEntry[] = [];
  const links: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const name of (await readdir(dir)).sort()) {
      const full = path.join(dir, name);
      const rel = `${prefix}${name.normalize('NFC')}`;
      const st = await lstat(full);
      if (st.isSymbolicLink()) {
        links.push(rel);
      } else if (st.isDirectory()) {
        await walk(full, `${rel}/`);
      } else if (st.isFile()) {
        entries.push({ path: rel, size: st.size, metadata: isMetadata(rel), read: () => readInside(root, full, rel) });
      } else {
        logger.debug('[hosted-apps deploy] Skipping a special file', ...sanitizeLogArgs({ path: rel }));
      }
    }
  };
  await walk(root, '');
  return { kind: 'folder', filename, entries, links };
}

/**
 * Read a deploy input: an `.html`/`.htm` file, a `.zip` or a folder (extension case-insensitive).
 * `argPath` is refused when it is itself a link, or when its real path lies outside the real `cwd`.
 * An HTML file or a ZIP is refused against `html_bytes`/`zip_bytes` before it is read
 * ({@link DeployInputRefusedError}). A folder is walked, not read: its files are read on packing.
 */
export async function readDeployInput(
  argPath: string,
  cwd: string,
  limits: Record<string, unknown>,
): Promise<DeployInput> {
  const resolved = path.resolve(cwd, argPath);
  const st = await lstatInput(resolved, argPath);
  if (st.isSymbolicLink()) {
    throw new PathSecurityError(argPath, 'Is a link; pass the file or folder it points to');
  }
  const [realCwd, realInput] = await Promise.all([realpath(cwd), realpath(resolved)]);
  if (!isPathWithinDirectory(realCwd, realInput)) {
    throw new PathSecurityError(argPath, 'Outside the working directory');
  }

  const name = path.basename(resolved).normalize('NFC');
  if (st.isDirectory()) {
    return folderInput(realInput, `${name || 'site'}.zip`);
  }
  const kind = fileKind(name);
  if (!st.isFile() || kind === null) {
    throw new ConfigurationError(`Unsupported input ${argPath}: pass an .html or .htm file, a .zip or a folder`);
  }
  const refusal = byteRefusal(kind, name, st.size, limits);
  if (refusal) {
    throw new DeployInputRefusedError([refusal]);
  }
  const bytes = await readNoFollow(realInput);
  return kind === 'html' ? htmlInput(name, bytes) : zipInput(name, bytes, limits, argPath);
}

/**
 * The refusals of an input, each naming a limit or an entry; empty when it passes. With empty
 * `limits` no limit is checked. A missing `files`, `file_bytes` or `expanded_bytes` skips that check;
 * a missing byte key of the artifact kind refuses the input as "limits unavailable". Counting follows
 * the platform (codemie validation.py:340-389): files only, metadata apart. A folder's packed size is
 * checked once {@link buildArtifact} has set `artifact`, so check a folder again after packing.
 */
export function checkDeployInput(input: DeployInput, limits: Record<string, unknown>): string[] {
  const refusals: string[] = [];
  const files = input.entries.filter((entry) => !entry.metadata);

  if (Object.keys(limits).length > 0) {
    const bytes = byteRefusal(input.kind, input.filename, input.artifact?.length, limits);
    if (bytes) refusals.push(bytes);

    const maxFiles = numericLimit(limits, 'files');
    if (maxFiles !== undefined && files.length > maxFiles) {
      refusals.push(`${files.length} files, over the files limit ${maxFiles}`);
    }
    const maxFileBytes = numericLimit(limits, 'file_bytes');
    if (maxFileBytes !== undefined) {
      for (const entry of files.filter((e) => e.size > maxFileBytes)) {
        refusals.push(`${entry.path} is ${entry.size} bytes, over the file_bytes limit ${maxFileBytes}`);
      }
    }
    const maxExpanded = numericLimit(limits, 'expanded_bytes');
    // A ZIP uploads its metadata and the platform counts it in the expanded size; a folder's pack leaves it out.
    const shipped = input.kind === 'folder' ? files : input.entries;
    const expanded = shipped.reduce((sum, entry) => sum + entry.size, 0);
    if (maxExpanded !== undefined && expanded > maxExpanded) {
      refusals.push(`${expanded} bytes expanded, over the expanded_bytes limit ${maxExpanded}`);
    }
  }

  if (input.kind !== 'html') {
    const named = new Set<string>();
    for (const entry of files) {
      const refusal = entryRefusal(entry.path);
      if (refusal && !named.has(refusal)) {
        named.add(refusal);
        refusals.push(refusal);
      }
    }
  }
  return refusals;
}

/** fflate runs a stream on a worker thread from this size; below it, deflating a file is quick. */
const WORKER_THRESHOLD_BYTES = 160000;

/**
 * Packs the non-metadata entries into a compressed ZIP, one file at a time: each file is read, deflated
 * (off the main thread when large) and fully emitted before the next is read, and the event loop gets a
 * turn between files. This bounds memory to one file plus the output and keeps a spinner and SIGINT alive.
 */
async function packEntries(entries: InputEntry[]): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let failure: Error | undefined;
  const zip = new Zip((error, chunk) => {
    if (error) {
      failure ??= error;
      return;
    }
    chunks.push(chunk);
  });
  try {
    for (const entry of entries) {
      if (entry.metadata) continue;
      const data = await entry.read();
      const file = data.length >= WORKER_THRESHOLD_BYTES ? new AsyncZipDeflate(entry.path, { level: 6 }) : new ZipDeflate(entry.path, { level: 6 });
      const emitted = new Promise<void>((resolve, reject) => {
        zip.add(file);
        // Zip installed its own handler on add; keep it and watch this file's last chunk.
        const packed = file.ondata;
        file.ondata = (error, chunk, final) => {
          packed(error, chunk, final);
          if (error) reject(error);
          else if (final) resolve();
        };
      });
      file.push(data, true);
      await emitted;
      if (failure) throw failure;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    zip.end();
  } catch (error) {
    zip.terminate();
    throw error;
  }
  if (failure) throw failure;
  return Buffer.concat(chunks);
}

/**
 * The bytes to upload and their name. An HTML file or a ZIP is uploaded as read. A folder is packed
 * once, compressed, with its contents at the ZIP root and without metadata or links; the pack is kept
 * in `input.artifact`.
 */
export async function buildArtifact(input: DeployInput): Promise<{ bytes: Buffer; filename: string }> {
  if (input.artifact) {
    return { bytes: input.artifact, filename: input.filename };
  }
  if (input.kind !== 'folder') {
    throw new ConfigurationError(`${input.filename} has not been read`);
  }
  input.artifact = await packEntries(input.entries);
  return { bytes: input.artifact, filename: input.filename };
}
