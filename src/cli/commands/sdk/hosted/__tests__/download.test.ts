import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import type { HostedApplicationDownload } from 'codemie-sdk';

const svc = vi.hoisted(() => ({ downloadOriginal: vi.fn() }));
const handleHostedError = vi.hoisted(() =>
  vi.fn((): never => {
    throw new Error('hosted-error-handled');
  }),
);

vi.mock('@/cli/commands/sdk/utils/cli-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/cli/commands/sdk/utils/cli-utils.js')>();
  return { ...actual, getSdkClient: vi.fn(async () => ({ hostedApplications: svc })) };
});
vi.mock('../errors.js', () => ({ handleHostedError, describeHostedRefusal: vi.fn(() => null) }));
vi.mock('ora', () => ({
  default: () => ({ start() { return this; }, stop() { return this; }, succeed() { return this; }, fail() { return this; } }),
}));

const { resolveDownloadTarget, saveDownload, DOWNLOAD_UNSUPPORTED_MESSAGE } = await import('../download.js');
const { removeCreatedSync, trapSignals, TargetExistsError } = await import('@/utils/safe-save.js');
type CreatedFile = import('@/utils/safe-save.js').CreatedFile;
const { HostedAppNotFoundError } = await import('codemie-sdk');
const { createHostedAppsSubcommand } = await import('../../hosted-apps.js');
const { ConfigurationError, PathSecurityError } = await import('@/utils/errors.js');

type SignalListener = (signal: NodeJS.Signals) => void;
const TRAPPED: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

let base: string;
/** The working directory as written: a link to realWork inside an un-realpathed tmpdir (Review Focus 1). */
let work: string;
let realWork: string;
let outside: string;

function download(chunks: string[], extra: Partial<HostedApplicationDownload> = {}): HostedApplicationDownload {
  return {
    stream: Readable.from(chunks.map((c) => Buffer.from(c))),
    filename: 'page.html',
    content_type: 'text/html',
    ...extra,
  };
}

/** Sends one chunk, then fails. */
function failingStream(first: string, error: Error): Readable {
  let sent = false;
  return new Readable({
    read() {
      if (sent) {
        this.destroy(error);
        return;
      }
      sent = true;
      this.push(Buffer.from(first));
    },
  });
}

async function until(check: () => Promise<boolean> | boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('condition not met');
}

async function entries(dir: string): Promise<string[]> {
  return (await readdir(dir)).sort();
}

beforeEach(async () => {
  vi.clearAllMocks();
  base = await mkdtemp(path.join(os.tmpdir(), 'hosted-dl-'));
  realWork = path.join(base, 'real-work');
  await mkdir(realWork);
  realWork = await realpath(realWork);
  work = path.join(base, 'work-link');
  await symlink(realWork, work, 'dir');
  outside = path.join(base, 'outside');
  await mkdir(outside);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(base, { recursive: true, force: true });
});

describe('resolveDownloadTarget', () => {
  it('defaults to the working directory, reached through a link, with the original base name', async () => {
    await expect(resolveDownloadTarget(undefined, 'site.zip', 'application/zip', 'app-1', work)).resolves.toBe(
      path.join(realWork, 'site.zip'),
    );
    await expect(resolveDownloadTarget(undefined, '../../dist/evil.html', 'text/html', 'app-1', work)).resolves.toBe(
      path.join(realWork, 'evil.html'),
    );
    await expect(resolveDownloadTarget(undefined, 'C:\\dist\\win.html', 'text/html', 'app-1', work)).resolves.toBe(
      path.join(realWork, 'win.html'),
    );
  });

  it('refuses an original name with nothing safe left after cutting it to its base name', async () => {
    for (const name of ['', '.', '..', 'dist/..', 'dist/', 'a\u0000b.html']) {
      await expect(resolveDownloadTarget(undefined, name, 'text/html', 'app-1', work)).rejects.toBeInstanceOf(
        PathSecurityError,
      );
    }
  });

  it('names the file after the app id when the original name is a dot-file, a device name or not a page or ZIP', async () => {
    const cases: Array<[string, string, string]> = [
      ['.npmrc', 'text/html', 'app-1.html'],
      ['dist/.envrc', 'application/zip', 'app-1.zip'],
      ['.page.html', 'text/html', 'app-1.html'],
      ['run.sh', 'text/html', 'app-1.html'],
      ['NUL.html', 'text/html', 'app-1.html'],
      ['con.zip', 'application/zip', 'app-1.zip'],
      ['a:b.html', 'text/html', 'app-1.html'],
      ['site.ZIP', 'application/octet-stream', 'site.ZIP'],
      ['page.htm', 'text/html', 'page.htm'],
      ['notes.txt', 'application/octet-stream', 'app-1'],
    ];
    for (const [name, type, saved] of cases) {
      await expect(resolveDownloadTarget(undefined, name, type, 'app-1', work)).resolves.toBe(path.join(realWork, saved));
    }
  });

  it('names a download without a filename after the app id and content type (Review Focus 4)', async () => {
    await expect(resolveDownloadTarget(undefined, null, 'text/html; charset=utf-8', 'app-1', work)).resolves.toBe(
      path.join(realWork, 'app-1.html'),
    );
    await expect(resolveDownloadTarget(undefined, null, 'application/zip', 'app-1', work)).resolves.toBe(
      path.join(realWork, 'app-1.zip'),
    );
  });

  it('refuses an app id with separators when it names the file', async () => {
    await expect(resolveDownloadTarget(undefined, null, 'text/html', '../app-1', work)).rejects.toBeInstanceOf(
      PathSecurityError,
    );
  });

  it('takes --output as a file inside the working directory, as written or through the link', async () => {
    await mkdir(path.join(realWork, 'sub'));
    await expect(resolveDownloadTarget('sub/out.html', 'page.html', 'text/html', 'app-1', work)).resolves.toBe(
      path.join(realWork, 'sub', 'out.html'),
    );
    await expect(
      resolveDownloadTarget(path.join(work, 'sub', 'abs.html'), 'page.html', 'text/html', 'app-1', work),
    ).resolves.toBe(path.join(realWork, 'sub', 'abs.html'));
  });

  it('takes --output as a directory that gets the original name', async () => {
    await mkdir(path.join(realWork, 'sub'));
    await expect(resolveDownloadTarget('sub', 'dist/page.html', 'text/html', 'app-1', work)).resolves.toBe(
      path.join(realWork, 'sub', 'page.html'),
    );
  });

  it('refuses --output outside the working directory', async () => {
    await expect(resolveDownloadTarget('../x', 'page.html', 'text/html', 'app-1', work)).rejects.toBeInstanceOf(
      PathSecurityError,
    );
    await expect(resolveDownloadTarget(outside, 'page.html', 'text/html', 'app-1', work)).rejects.toBeInstanceOf(
      PathSecurityError,
    );
  });

  it('refuses an output directory that is a link to outside', async () => {
    await symlink(outside, path.join(realWork, 'out-link'), 'dir');
    await expect(resolveDownloadTarget('out-link', 'page.html', 'text/html', 'app-1', work)).rejects.toBeInstanceOf(
      PathSecurityError,
    );
    await expect(
      resolveDownloadTarget('out-link/file.html', 'page.html', 'text/html', 'app-1', work),
    ).rejects.toBeInstanceOf(PathSecurityError);
  });

  it('refuses an output directory that does not exist', async () => {
    await expect(
      resolveDownloadTarget('missing/file.html', 'page.html', 'text/html', 'app-1', work),
    ).rejects.toBeInstanceOf(ConfigurationError);
  });
});

describe('saveDownload', () => {
  it('saves the stream to the target and leaves no stray file', async () => {
    const target = await resolveDownloadTarget(undefined, 'page.html', 'text/html', 'app-1', work);
    await saveDownload(download(['hello ', 'world'], { content_length: 11 }), target, { force: false });
    expect(await readFile(target, 'utf8')).toBe('hello world');
    expect(await entries(realWork)).toEqual(['page.html']);
  });

  it('saves without a size compare when there is no content_length (Review Focus 4)', async () => {
    const target = await resolveDownloadTarget(undefined, null, 'application/zip', 'app-1', work);
    await saveDownload(download(['PK', 'zip'], { filename: null, content_type: 'application/zip' }), target, {
      force: false,
    });
    expect(await readFile(target, 'utf8')).toBe('PKzip');
    expect(await entries(realWork)).toEqual(['app-1.zip']);
  });

  it('refuses an existing file without --force and leaves its content unchanged', async () => {
    const target = path.join(realWork, 'page.html');
    await writeFile(target, 'old');
    await expect(saveDownload(download(['new']), target, { force: false })).rejects.toBeInstanceOf(TargetExistsError);
    expect(await readFile(target, 'utf8')).toBe('old');
    expect(await entries(realWork)).toEqual(['page.html']);
  });

  it('replaces an existing file with --force', async () => {
    const target = path.join(realWork, 'page.html');
    await writeFile(target, 'old');
    await saveDownload(download(['new']), target, { force: true });
    expect(await readFile(target, 'utf8')).toBe('new');
    expect(await entries(realWork)).toEqual(['page.html']);
  });

  it('never writes through a link to an outside file; --force replaces the link itself', async () => {
    const secret = path.join(outside, 'secret.txt');
    await writeFile(secret, 'secret');
    await symlink(secret, path.join(realWork, 'link.html'));
    const target = await resolveDownloadTarget('link.html', 'page.html', 'text/html', 'app-1', work);

    await expect(saveDownload(download(['new']), target, { force: false })).rejects.toThrow();
    expect(await readlink(target)).toBe(secret);
    expect(await readFile(secret, 'utf8')).toBe('secret');
    expect(await entries(realWork)).toEqual(['link.html']);

    await saveDownload(download(['new']), target, { force: true });
    expect((await lstat(target)).isFile()).toBe(true);
    expect(await readFile(target, 'utf8')).toBe('new');
    expect(await readFile(secret, 'utf8')).toBe('secret');
    expect(await entries(realWork)).toEqual(['link.html']);
  });

  it('leaves neither the target nor a temporary file when the stream fails midway', async () => {
    const target = path.join(realWork, 'page.html');
    const dl = download([], { stream: failingStream('part', new Error('socket hang up')) });
    await expect(saveDownload(dl, target, { force: false })).rejects.toThrow('socket hang up');
    expect(await entries(realWork)).toEqual([]);
  });

  it('keeps the old file when the stream fails midway under --force', async () => {
    const target = path.join(realWork, 'page.html');
    await writeFile(target, 'old');
    const dl = download([], { stream: failingStream('part', new Error('socket hang up')) });
    await expect(saveDownload(dl, target, { force: true })).rejects.toThrow('socket hang up');
    expect(await readFile(target, 'utf8')).toBe('old');
    expect(await entries(realWork)).toEqual(['page.html']);
  });

  it('removes the temporary file on abort, so a second run succeeds', async () => {
    const target = path.join(realWork, 'page.html');
    const stream = new PassThrough();
    const controller = new AbortController();
    const saving = saveDownload(download([], { stream }), target, { force: false, signal: controller.signal });
    stream.write('part');
    await until(async () => (await entries(realWork)).length === 1);
    controller.abort();

    await expect(saving).rejects.toThrow();
    expect(stream.destroyed).toBe(true);
    expect(await entries(realWork)).toEqual([]);

    await saveDownload(download(['again']), target, { force: false });
    expect(await readFile(target, 'utf8')).toBe('again');
  });

  it('keeps the file it created in `created` until it hands it over, so a forced exit can remove it', async () => {
    const target = path.join(realWork, 'page.html');
    const stream = new PassThrough();
    const created = new Set<CreatedFile>();
    const saving = saveDownload(download([], { stream }), target, { force: false, created });
    saving.catch(() => undefined);
    stream.write('part');
    // Only the temporary file exists during the transfer: the target is committed by a link at the end.
    await until(async () => created.size === 1);

    // What the second signal does before it exits.
    for (const file of created) removeCreatedSync(file);

    // The temporary file is still open for writing: POSIX removes it at once, while Windows only marks it
    // delete-pending until its handle closes, which at a forced exit is the end of the process (here,
    // the end of the download).
    expect(existsSync(target)).toBe(false);
    if (process.platform !== 'win32') expect(await entries(realWork)).toEqual([]);
    stream.destroy(new Error('stop'));
    await saving.catch(() => undefined);
    expect(await entries(realWork)).toEqual([]);
    expect(created.size).toBe(0);
  });

  it('hands its files over once saved, leaving nothing for a forced exit', async () => {
    const created = new Set<CreatedFile>();
    await saveDownload(download(['done']), path.join(realWork, 'page.html'), { force: false, created });

    expect(created.size).toBe(0);
  });

  it('never removes a file that replaced one this run created', async () => {
    const target = path.join(realWork, 'page.html');
    await writeFile(target, 'first');
    const { dev, ino } = await lstat(target);
    // Written while the first file still exists, so it has another inode on any file system, then
    // renamed over it: the path now names a file this run did not create.
    const other = path.join(realWork, 'other.html');
    await writeFile(other, 'someone else');
    await rename(other, target);
    expect((await lstat(target)).ino).not.toBe(ino);

    removeCreatedSync({ path: target, dev, ino });

    expect(await readFile(target, 'utf8')).toBe('someone else');
  });

  it('creates nothing when the signal is already aborted', async () => {
    const target = path.join(realWork, 'page.html');
    const dl = download(['x']);
    await expect(saveDownload(dl, target, { force: false, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(dl.stream.destroyed).toBe(true);
    expect(await entries(realWork)).toEqual([]);
  });

  it('refuses a content_length mismatch and cleans up', async () => {
    const target = path.join(realWork, 'page.html');
    await expect(saveDownload(download(['abc'], { content_length: 10 }), target, { force: false })).rejects.toThrow(
      /10/,
    );
    expect(await entries(realWork)).toEqual([]);
    await expect(saveDownload(download(['abcdef'], { content_length: 2 }), target, { force: false })).rejects.toThrow(
      /2/,
    );
    expect(await entries(realWork)).toEqual([]);
  });
});

describe('hosted-apps download command', () => {
  beforeEach(() => {
    vi.spyOn(process, 'cwd').mockReturnValue(work);
    vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null): never => {
      throw new Error(`exit:${String(code)}`);
    });
  });

  async function run(args: string[]): Promise<string[]> {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await createHostedAppsSubcommand().parseAsync(args, { from: 'user' });
    return out;
  }

  it('saves the download of a version and prints path and bytes under --json', async () => {
    svc.downloadOriginal.mockResolvedValue(download(['hello'], { content_length: 5 }));
    const out = await run(['download', 'app-1', '--version', 'v2', '--json']);
    expect(svc.downloadOriginal).toHaveBeenCalledWith('app-1', 'v2');
    expect(JSON.parse(out.join('\n'))).toEqual({
      app_id: 'app-1',
      version_id: 'v2',
      path: path.join(realWork, 'page.html'),
      bytes: 5,
    });
    expect(await readFile(path.join(realWork, 'page.html'), 'utf8')).toBe('hello');
  });

  it('routes a refusal through handleHostedError', async () => {
    await writeFile(path.join(realWork, 'page.html'), 'old');
    svc.downloadOriginal.mockResolvedValue(download(['new']));
    await expect(run(['download', 'app-1'])).rejects.toThrow('hosted-error-handled');
    expect(handleHostedError).toHaveBeenCalledWith(expect.any(ConfigurationError), 'download hosted app', {
      appId: 'app-1',
    });
    expect(await readFile(path.join(realWork, 'page.html'), 'utf8')).toBe('old');
  });

  it('says the server cannot download yet when its 404 carries no hosted error code', async () => {
    svc.downloadOriginal.mockRejectedValue(new HostedAppNotFoundError('Not Found', { statusCode: 404 }));
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...a) => void err.push(a.join(' ')));

    await expect(
      createHostedAppsSubcommand().parseAsync(['download', 'app-1', '--json'], { from: 'user' }),
    ).rejects.toThrow('exit:1');

    expect(handleHostedError).not.toHaveBeenCalled();
    expect(JSON.parse(out.join('\n')).error).toBe(DOWNLOAD_UNSUPPORTED_MESSAGE);
    expect(err.join('\n')).toContain(DOWNLOAD_UNSUPPORTED_MESSAGE);
  });

  it('keeps the plain refusal for a 404 with a hosted error code', async () => {
    svc.downloadOriginal.mockRejectedValue(
      new HostedAppNotFoundError('Application not found', { statusCode: 404, code: 'NOT_FOUND' }),
    );
    await expect(run(['download', 'app-1'])).rejects.toThrow('hosted-error-handled');
    expect(handleHostedError).toHaveBeenCalledWith(expect.any(HostedAppNotFoundError), 'download hosted app', { appId: 'app-1' });
  });

  it('prints an error document naming the app and the version before the refusal under --json', async () => {
    await writeFile(path.join(realWork, 'page.html'), 'old');
    svc.downloadOriginal.mockResolvedValue(download(['new']));
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => void out.push(a.join(' ')));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      createHostedAppsSubcommand().parseAsync(['download', 'app-1', '--version', 'v2', '--json'], { from: 'user' }),
    ).rejects.toThrow('hosted-error-handled');

    const doc = JSON.parse(out.join('\n'));
    expect(doc).toMatchObject({ app_id: 'app-1', version_id: 'v2', path: null, bytes: null });
    expect(doc.error).toContain('already exists');
  });

  it('turns a signal into an abort, cleans up, releases the trap and exits 130', async () => {
    const before = new Map(TRAPPED.map((s) => [s, process.listeners(s)]));
    const stream = new PassThrough();
    svc.downloadOriginal.mockResolvedValue(download([], { stream }));

    const running = run(['download', 'app-1', '--output', 'site.html']);
    await until(() => svc.downloadOriginal.mock.calls.length === 1);
    stream.write('part');
    await until(async () => (await entries(realWork)).length === 1);

    const added = TRAPPED.map((s) => process.listeners(s).filter((l) => !before.get(s)?.includes(l)));
    for (const listeners of added) expect(listeners).toHaveLength(1);
    (added[0][0] as SignalListener)('SIGINT');

    await expect(running).rejects.toThrow('exit:130');
    expect(stream.destroyed).toBe(true);
    expect(await entries(realWork)).toEqual([]);
    for (const s of TRAPPED) expect(process.listeners(s)).toEqual(before.get(s));
  });
});

describe('the download signal trap', () => {
  it('aborts on the first signal and cleans up, then exits 130, on the second', () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const cleanup = vi.fn();
    const trap = trapSignals(cleanup);
    try {
      process.emit('SIGINT', 'SIGINT');
      expect(trap.signal.aborted).toBe(true);
      expect(cleanup).not.toHaveBeenCalled();

      process.emit('SIGINT', 'SIGINT');
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(130);
    } finally {
      trap.release();
      exit.mockRestore();
    }
  });
});
