import { describe, it, expect, vi, beforeEach } from 'vitest';
import { basename } from 'node:path';

const readFileMock = vi.fn();
const writeFileMock = vi.fn();
const mkdirMock = vi.fn();
const unlinkMock = vi.fn();
const renameMock = vi.fn();
const readdirMock = vi.fn();
const statMock = vi.fn();

vi.mock('node:fs/promises', () => ({
  readFile: readFileMock,
  writeFile: writeFileMock,
  mkdir: mkdirMock,
  unlink: unlinkMock,
  rename: renameMock,
  readdir: readdirMock,
  stat: statMock,
}));

vi.mock('@/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('session-project-pin', () => {
  beforeEach(() => {
    vi.resetModules();
    readFileMock.mockReset();
    writeFileMock.mockReset().mockResolvedValue(undefined);
    mkdirMock.mockReset().mockResolvedValue(undefined);
    unlinkMock.mockReset().mockResolvedValue(undefined);
    renameMock.mockReset().mockResolvedValue(undefined);
    readdirMock.mockReset().mockResolvedValue([]);
    statMock.mockReset().mockResolvedValue({ mtimeMs: Date.now() });
  });

  describe('readPinnedProjectName', () => {
    it('returns undefined for an empty sessionId without touching the filesystem', async () => {
      const { readPinnedProjectName } = await import('../session-project-pin.js');
      expect(await readPinnedProjectName('')).toBeUndefined();
      expect(readFileMock).not.toHaveBeenCalled();
    });

    it('returns the pinned project within TTL', async () => {
      readFileMock.mockResolvedValue(JSON.stringify({ project: 'proj-a', pinnedAt: Date.now() }));
      const { readPinnedProjectName } = await import('../session-project-pin.js');
      expect(await readPinnedProjectName('s1')).toEqual({ project: 'proj-a' });
    });

    it('treats a missing pin file as unpinned', async () => {
      readFileMock.mockRejectedValue(new Error('ENOENT'));
      const { readPinnedProjectName } = await import('../session-project-pin.js');
      expect(await readPinnedProjectName('s1')).toBeUndefined();
    });

    it('treats a corrupt pin file as unpinned', async () => {
      readFileMock.mockResolvedValue('not json');
      const { readPinnedProjectName } = await import('../session-project-pin.js');
      expect(await readPinnedProjectName('s1')).toBeUndefined();
    });

    it('expires and deletes a pin past the TTL', async () => {
      const twoDaysAgo = Date.now() - 2 * 24 * 60 * 60 * 1000;
      readFileMock.mockResolvedValue(JSON.stringify({ project: 'proj-a', pinnedAt: twoDaysAgo }));
      const { readPinnedProjectName } = await import('../session-project-pin.js');
      expect(await readPinnedProjectName('s1')).toBeUndefined();
      expect(unlinkMock).toHaveBeenCalledTimes(1);
    });

    it('hashes the sessionId into the file path, never embedding it raw', async () => {
      readFileMock.mockRejectedValue(new Error('ENOENT'));
      const { readPinnedProjectName } = await import('../session-project-pin.js');
      await readPinnedProjectName('../../etc/passwd');
      const [calledPath] = readFileMock.mock.calls[0] as [string];
      expect(calledPath).not.toContain('..');
      expect(calledPath).toMatch(/[0-9a-f]{64}\.json$/);
    });
  });

  describe('pinProjectName', () => {
    it('returns the project unchanged for a blank sessionId or project, without touching the filesystem', async () => {
      const { pinProjectName } = await import('../session-project-pin.js');
      expect(await pinProjectName('', 'proj-a')).toEqual({ project: 'proj-a' });
      expect(await pinProjectName('s1', '')).toEqual({ project: '' });
      expect(writeFileMock).not.toHaveBeenCalled();
    });

    it('writes an exclusive pin and returns the pinned project when nothing else got there first', async () => {
      const { pinProjectName } = await import('../session-project-pin.js');
      const result = await pinProjectName('s1', 'proj-a');
      expect(result).toEqual({ project: 'proj-a' });
      expect(writeFileMock).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('proj-a'), { flag: 'wx' });
    });

    it("on a lost race (EEXIST), returns the winner's already-pinned project instead of its own", async () => {
      const eexist = Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      writeFileMock.mockRejectedValue(eexist);
      readFileMock.mockResolvedValue(JSON.stringify({ project: 'winner-project', pinnedAt: Date.now() }));
      const { pinProjectName } = await import('../session-project-pin.js');
      expect(await pinProjectName('s1', 'proj-a')).toEqual({ project: 'winner-project' });
    });

    it('falls back to its own value if the write fails for a reason other than EEXIST', async () => {
      writeFileMock.mockRejectedValue(new Error('EACCES'));
      const { pinProjectName } = await import('../session-project-pin.js');
      expect(await pinProjectName('s1', 'proj-a')).toEqual({ project: 'proj-a' });
    });
  });

  describe('origin', () => {
    const HOUR = 60 * 60 * 1000;

    it('a legacy entry without an origin reads as the project alone', async () => {
      readFileMock.mockResolvedValue(JSON.stringify({ project: 'proj-a', pinnedAt: Date.now() }));
      const { readPinnedProjectName } = await import('../session-project-pin.js');
      const pinned = await readPinnedProjectName('s1');
      expect(pinned).toEqual({ project: 'proj-a' });
      expect(pinned && 'origin' in pinned).toBe(false);
    });

    it('an unknown origin value reads as absent', async () => {
      readFileMock.mockResolvedValue(JSON.stringify({ project: 'proj-a', pinnedAt: Date.now(), origin: 'cwd' }));
      const { readPinnedProjectName } = await import('../session-project-pin.js');
      expect(await readPinnedProjectName('s1')).toEqual({ project: 'proj-a' });
    });

    it('a proxy pin read at 23h refreshes pinnedAt and still reads at 30h', async () => {
      const start = Date.now();
      const nowSpy = vi.spyOn(Date, 'now');
      let stored = JSON.stringify({ project: 'proj-p', pinnedAt: start, origin: 'proxy' });
      const temp = new Map<string, string>();
      readFileMock.mockImplementation(async () => stored);
      writeFileMock.mockImplementation(async (f: string, data: string) => {
        temp.set(f, data);
      });
      renameMock.mockImplementation(async (from: string) => {
        stored = temp.get(from) ?? stored;
      });
      const { readPinnedProjectName } = await import('../session-project-pin.js');
      nowSpy.mockReturnValue(start + 23 * HOUR);
      expect(await readPinnedProjectName('s1')).toEqual({ project: 'proj-p', origin: 'proxy' });
      expect(JSON.parse(stored).pinnedAt).toBe(start + 23 * HOUR);
      nowSpy.mockReturnValue(start + 30 * HOUR);
      expect(await readPinnedProjectName('s1')).toEqual({ project: 'proj-p', origin: 'proxy' });
      nowSpy.mockRestore();
    });

    it('a proxy pin younger than an hour is read without a rewrite', async () => {
      readFileMock.mockResolvedValue(JSON.stringify({ project: 'proj-p', pinnedAt: Date.now() - 59 * 60 * 1000, origin: 'proxy' }));
      const { readPinnedProjectName } = await import('../session-project-pin.js');
      expect(await readPinnedProjectName('s1')).toEqual({ project: 'proj-p', origin: 'proxy' });
      expect(writeFileMock).not.toHaveBeenCalled();
      expect(renameMock).not.toHaveBeenCalled();
    });

    it("a refresh removes this pin's temp files a killed hook left (older than a minute), never a fresh one or another pin's", async () => {
      readFileMock.mockResolvedValue(JSON.stringify({ project: 'proj-p', pinnedAt: Date.now() - 2 * HOUR, origin: 'proxy' }));
      const { readPinnedProjectName } = await import('../session-project-pin.js');
      readdirMock.mockImplementation(async () => {
        const pin = basename((readFileMock.mock.calls[0] as [string])[0]);
        return [`${pin}.1.aa.tmp`, `${pin}.2.bb.tmp`, `${'0'.repeat(64)}.json.3.cc.tmp`, pin];
      });
      statMock.mockImplementation(async (path: string) => ({ mtimeMs: path.endsWith('.2.bb.tmp') ? Date.now() : Date.now() - 5 * 60 * 1000 }));
      await readPinnedProjectName('s1');
      const removed = unlinkMock.mock.calls.map(([path]) => String(path));
      expect(removed.some((path) => path.endsWith('.1.aa.tmp'))).toBe(true);
      expect(removed.some((path) => path.endsWith('.2.bb.tmp'))).toBe(false);
      expect(removed.some((path) => path.includes(`${'0'.repeat(64)}.json`))).toBe(false);
    });

    it('a proxy pin refresh never truncates the pin: it writes a temp file and renames it over the pin', async () => {
      readFileMock.mockResolvedValue(JSON.stringify({ project: 'proj-p', pinnedAt: Date.now() - 2 * HOUR, origin: 'proxy' }));
      const { readPinnedProjectName } = await import('../session-project-pin.js');
      expect(await readPinnedProjectName('s1')).toEqual({ project: 'proj-p', origin: 'proxy' });
      const [pinPath] = readFileMock.mock.calls[0] as [string];
      const [tempPath] = writeFileMock.mock.calls[0] as [string];
      expect(tempPath).not.toBe(pinPath);
      expect(tempPath.startsWith(pinPath.replace(/[0-9a-f]{64}\.json$/, ''))).toBe(true);
      expect(renameMock).toHaveBeenCalledWith(tempPath, pinPath);
    });

    it('a failed refresh rename removes its temp file and the pin still reads', async () => {
      readFileMock.mockResolvedValue(JSON.stringify({ project: 'proj-p', pinnedAt: Date.now() - 2 * HOUR, origin: 'proxy' }));
      renameMock.mockRejectedValue(new Error('EPERM'));
      const { readPinnedProjectName } = await import('../session-project-pin.js');
      expect(await readPinnedProjectName('s1')).toEqual({ project: 'proj-p', origin: 'proxy' });
      const [tempPath] = writeFileMock.mock.calls[0] as [string];
      expect(unlinkMock).toHaveBeenCalledWith(tempPath);
    });

    it("a wx loser whose first read-back hits an unreadable pin reads once more and takes the winner's value", async () => {
      const eexist = Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      writeFileMock.mockRejectedValueOnce(eexist);
      readFileMock
        .mockResolvedValueOnce('')
        .mockResolvedValue(JSON.stringify({ project: 'winner', pinnedAt: Date.now() }));
      const { pinProjectName } = await import('../session-project-pin.js');
      expect(await pinProjectName('s1', 'mine', 'proxy')).toEqual({ project: 'winner' });
    });

    it('a proxy pin whose refresh write fails still reads', async () => {
      readFileMock.mockResolvedValue(JSON.stringify({ project: 'proj-p', pinnedAt: Date.now(), origin: 'proxy' }));
      writeFileMock.mockRejectedValue(new Error('EACCES'));
      const { readPinnedProjectName } = await import('../session-project-pin.js');
      expect(await readPinnedProjectName('s1')).toEqual({ project: 'proj-p', origin: 'proxy' });
    });

    it('a non-proxy pin still expires at 24h and is never rewritten on read', async () => {
      const start = Date.now();
      const nowSpy = vi.spyOn(Date, 'now');
      readFileMock.mockResolvedValue(JSON.stringify({ project: 'proj-a', pinnedAt: start }));
      const { readPinnedProjectName } = await import('../session-project-pin.js');
      nowSpy.mockReturnValue(start + 23 * HOUR);
      expect(await readPinnedProjectName('s1')).toEqual({ project: 'proj-a' });
      nowSpy.mockReturnValue(start + 25 * HOUR);
      expect(await readPinnedProjectName('s1')).toBeUndefined();
      expect(writeFileMock).not.toHaveBeenCalled();
      nowSpy.mockRestore();
    });

    it('pinProjectName stores the proxy origin and returns it', async () => {
      const { pinProjectName } = await import('../session-project-pin.js');
      expect(await pinProjectName('s1', 'proj-p', 'proxy')).toEqual({ project: 'proj-p', origin: 'proxy' });
      const written = JSON.parse(writeFileMock.mock.calls[0][1] as string);
      expect(written).toMatchObject({ project: 'proj-p', origin: 'proxy' });
    });

    it("a writer that loses the wx race takes the winner's origin", async () => {
      const eexist = Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      writeFileMock.mockRejectedValue(eexist);
      readFileMock.mockResolvedValue(JSON.stringify({ project: 'winner', pinnedAt: Date.now(), origin: 'proxy' }));
      const { pinProjectName } = await import('../session-project-pin.js');
      expect(await pinProjectName('s1', 'mine')).toEqual({ project: 'winner', origin: 'proxy' });
    });

    it("a proxy writer that loses to a cwd pin takes the winner's absent origin", async () => {
      const eexist = Object.assign(new Error('EEXIST'), { code: 'EEXIST' });
      writeFileMock.mockRejectedValue(eexist);
      readFileMock.mockResolvedValue(JSON.stringify({ project: 'winner', pinnedAt: Date.now() }));
      const { pinProjectName } = await import('../session-project-pin.js');
      expect(await pinProjectName('s1', 'mine', 'proxy')).toEqual({ project: 'winner' });
    });
  });
});
