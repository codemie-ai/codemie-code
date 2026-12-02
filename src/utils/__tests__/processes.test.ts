import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import os from 'node:os';
import { NpmError, NpmErrorCode } from '../errors.js';
import * as exec from '../exec.js';

// Mock the logger module
vi.mock('../logger.js', () => ({
  logger: {
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
}));

vi.mock('@/utils/npm-prefix.js', () => ({
  getNpmPrefixArgs: vi.fn().mockResolvedValue([])
}));

import { logger } from '../logger.js';
import { getNpmPrefixArgs } from '@/utils/npm-prefix.js';

describe('npm utility', () => {
  let execSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    execSpy = vi.spyOn(exec, 'exec');
    vi.mocked(getNpmPrefixArgs).mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('installGlobal', () => {
    it('should install package successfully', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: '', stderr: '' });

      const { installGlobal } = await import('../processes.js');
      await installGlobal('test-package');

      expect(execSpy).toHaveBeenCalledWith(
        'npm',
        ['install', '-g', 'test-package'],
        expect.objectContaining({ timeout: 300000 })
      );
      expect(logger.info).toHaveBeenCalledWith(
        'Installing test-package globally...'
      );
      expect(logger.success).toHaveBeenCalledWith(
        'test-package installed successfully'
      );
    });

    it('should install package with version', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: '', stderr: '' });

      const { installGlobal } = await import('../processes.js');
      await installGlobal('test-package', { version: '1.0.0' });

      expect(execSpy).toHaveBeenCalledWith(
        'npm',
        ['install', '-g', 'test-package@1.0.0'],
        expect.objectContaining({ timeout: 300000 })
      );
      expect(logger.success).toHaveBeenCalledWith(
        'test-package@1.0.0 installed successfully'
      );
    });

    it('should throw NpmError with TIMEOUT code on timeout', async () => {
      execSpy.mockRejectedValue(new Error('Command timed out after 300000ms'));

      const { installGlobal } = await import('../processes.js');
      await expect(installGlobal('test-package')).rejects.toThrow(NpmError);

      try {
        await installGlobal('test-package');
      } catch (error) {
        expect(error).toBeInstanceOf(NpmError);
        expect((error as NpmError).code).toBe(NpmErrorCode.TIMEOUT);
      }
    });

    it('should throw NpmError with PERMISSION_ERROR code on EACCES', async () => {
      execSpy.mockRejectedValue(new Error('EACCES: permission denied'));

      const { installGlobal } = await import('../processes.js');
      try {
        await installGlobal('test-package');
      } catch (error) {
        expect(error).toBeInstanceOf(NpmError);
        expect((error as NpmError).code).toBe(NpmErrorCode.PERMISSION_ERROR);
        expect((error as NpmError).message).toContain('elevated permissions');
      }
    });

    it('should throw NpmError with NETWORK_ERROR code on network failure', async () => {
      execSpy.mockRejectedValue(new Error('ENOTFOUND registry.npmjs.org'));

      const { installGlobal } = await import('../processes.js');
      try {
        await installGlobal('test-package');
      } catch (error) {
        expect(error).toBeInstanceOf(NpmError);
        expect((error as NpmError).code).toBe(NpmErrorCode.NETWORK_ERROR);
        expect((error as NpmError).message).toContain('internet connection');
      }
    });

    it('should throw NpmError with NOT_FOUND code on package not found', async () => {
      execSpy.mockRejectedValue(new Error('404 Not Found - GET https://registry.npmjs.org/nonexistent-package'));

      const { installGlobal } = await import('../processes.js');
      try {
        await installGlobal('nonexistent-package');
      } catch (error) {
        expect(error).toBeInstanceOf(NpmError);
        expect((error as NpmError).code).toBe(NpmErrorCode.NOT_FOUND);
        expect((error as NpmError).message).toContain('package name and version');
      }
    });

    it('should use custom timeout', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: '', stderr: '' });

      const { installGlobal } = await import('../processes.js');
      await installGlobal('test-package', { timeout: 60000 });

      expect(execSpy).toHaveBeenCalledWith(
        'npm',
        ['install', '-g', 'test-package'],
        expect.objectContaining({ timeout: 60000 })
      );
    });
  });

  describe('uninstallGlobal', () => {
    it('should uninstall package successfully', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: '', stderr: '' });

      const { uninstallGlobal } = await import('../processes.js');
      await uninstallGlobal('test-package');

      expect(execSpy).toHaveBeenCalledWith(
        'npm',
        ['uninstall', '-g', 'test-package'],
        expect.objectContaining({ timeout: 30000 })
      );
      expect(logger.info).toHaveBeenCalledWith(
        'Uninstalling test-package globally...'
      );
      expect(logger.success).toHaveBeenCalledWith(
        'test-package uninstalled successfully'
      );
    });

    it('should throw NpmError on failure', async () => {
      execSpy.mockRejectedValue(new Error('Package not installed'));

      const { uninstallGlobal } = await import('../processes.js');
      await expect(uninstallGlobal('test-package')).rejects.toThrow(NpmError);
    });
  });

  describe('listGlobal', () => {
    it('should return true when package is installed (exit code 0)', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: 'npm@10.2.4', stderr: '' });

      const { listGlobal } = await import('../processes.js');
      const result = await listGlobal('npm');

      expect(result).toBe(true);
      expect(execSpy).toHaveBeenCalledWith(
        'npm',
        ['list', '-g', 'npm'],
        expect.objectContaining({ timeout: 5000 })
      );
    });

    it('should return false when package is not installed (exit code 1)', async () => {
      execSpy.mockResolvedValue({ code: 1, stdout: '', stderr: '' });

      const { listGlobal } = await import('../processes.js');
      const result = await listGlobal('definitely-not-installed-package-xyz');

      expect(result).toBe(false);
    });

    it('should return false when exec throws error', async () => {
      execSpy.mockRejectedValue(new Error('Command failed'));

      const { listGlobal } = await import('../processes.js');
      const result = await listGlobal('test-package');

      expect(result).toBe(false);
    });
  });

  describe('getVersion', () => {
    it('should parse and return npm version correctly', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: '10.2.4', stderr: '' });

      const { getVersion } = await import('../processes.js');
      const version = await getVersion();

      expect(version).toBe('10.2.4');
      expect(execSpy).toHaveBeenCalledWith(
        'npm',
        ['--version'],
        expect.objectContaining({ timeout: 5000 })
      );
    });

    it('should handle pre-release versions', async () => {
      execSpy.mockResolvedValue({
        code: 0,
        stdout: '10.0.0-beta.1',
        stderr: ''
      });

      const { getVersion } = await import('../processes.js');
      const version = await getVersion();

      expect(version).toBe('10.0.0');
    });

    it('should return null when npm is not found', async () => {
      execSpy.mockRejectedValue(new Error('npm: command not found'));

      const { getVersion } = await import('../processes.js');
      const version = await getVersion();

      expect(version).toBeNull();
    });

    it('should return null when version cannot be parsed', async () => {
      execSpy.mockResolvedValue({
        code: 0,
        stdout: 'invalid version',
        stderr: ''
      });

      const { getVersion } = await import('../processes.js');
      const version = await getVersion();

      expect(version).toBeNull();
    });
  });

  describe('getLatestVersion', () => {
    it('should return latest version from npm registry', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: '1.0.51\n', stderr: '' });

      const { getLatestVersion } = await import('../processes.js');
      const version = await getLatestVersion('@anthropic-ai/claude-code');

      expect(version).toBe('1.0.51');
      expect(execSpy).toHaveBeenCalledWith(
        'npm',
        ['view', '@anthropic-ai/claude-code', 'version'],
        expect.objectContaining({ timeout: 10000 })
      );
    });

    it('should return null when package is not found', async () => {
      execSpy.mockResolvedValue({ code: 1, stdout: '', stderr: 'npm ERR! 404' });

      const { getLatestVersion } = await import('../processes.js');
      const version = await getLatestVersion('nonexistent-package-xyz');

      expect(version).toBeNull();
    });

    it('should return null when exec throws error', async () => {
      execSpy.mockRejectedValue(new Error('Network error'));

      const { getLatestVersion } = await import('../processes.js');
      const version = await getLatestVersion('test-package');

      expect(version).toBeNull();
    });

    it('should return null when stdout is empty', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: '', stderr: '' });

      const { getLatestVersion } = await import('../processes.js');
      const version = await getLatestVersion('test-package');

      expect(version).toBeNull();
    });

    it('should use custom timeout', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: '2.0.0', stderr: '' });

      const { getLatestVersion } = await import('../processes.js');
      await getLatestVersion('test-package', { timeout: 5000 });

      expect(execSpy).toHaveBeenCalledWith(
        'npm',
        ['view', 'test-package', 'version'],
        expect.objectContaining({ timeout: 5000 })
      );
    });

    it('should trim whitespace from version output', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: '  3.0.0  \n', stderr: '' });

      const { getLatestVersion } = await import('../processes.js');
      const version = await getLatestVersion('test-package');

      expect(version).toBe('3.0.0');
    });
  });

  describe('npxRun', () => {
    it('should run npx command successfully', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: '', stderr: '' });

      const { npxRun } = await import('../processes.js');
      await npxRun('create-react-app', ['my-app']);

      expect(execSpy).toHaveBeenCalledWith(
        'npx',
        ['create-react-app', 'my-app'],
        expect.objectContaining({ timeout: 300000, interactive: undefined })
      );
      expect(logger.info).toHaveBeenCalledWith(
        'Running npx create-react-app my-app...'
      );
      expect(logger.success).toHaveBeenCalledWith(
        'npx create-react-app completed successfully'
      );
    });

    it('should run with interactive mode', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: '', stderr: '' });

      const { npxRun } = await import('../processes.js');
      await npxRun('create-react-app', ['my-app'], { interactive: true });

      expect(execSpy).toHaveBeenCalledWith(
        'npx',
        ['create-react-app', 'my-app'],
        expect.objectContaining({ interactive: true })
      );
    });

    it('should use custom timeout', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: '', stderr: '' });

      const { npxRun } = await import('../processes.js');
      await npxRun('eslint', ['src/'], { timeout: 60000 });

      expect(execSpy).toHaveBeenCalledWith(
        'npx',
        ['eslint', 'src/'],
        expect.objectContaining({ timeout: 60000 })
      );
    });

    it('should throw NpmError on failure', async () => {
      execSpy.mockRejectedValue(new Error('Command failed'));

      const { npxRun } = await import('../processes.js');
      await expect(
        npxRun('create-react-app', ['my-app'])
      ).rejects.toThrow(NpmError);
    });

    it('should handle empty args array', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: '', stderr: '' });

      const { npxRun } = await import('../processes.js');
      await npxRun('some-command');

      expect(execSpy).toHaveBeenCalledWith(
        'npx',
        ['some-command'],
        expect.objectContaining({ timeout: 300000 })
      );
    });
  });

  /**
   * Tests for cross-platform command detection utilities
   * Validates path trimming for Windows \r\n line endings
   */
  describe('getCommandPath', () => {
    it('should trim Windows-style line endings (\\r\\n)', async () => {
      // Mock where.exe output with \r\n line endings (Windows style)
      execSpy.mockResolvedValue({
        code: 0,
        stdout: 'C:\\Users\\test\\AppData\\Roaming\\npm\\claude.cmd\r\n',
        stderr: ''
      });

      const { getCommandPath } = await import('../processes.js');
      const result = await getCommandPath('claude');

      // Should return path WITHOUT trailing \r
      expect(result).toBe('C:\\Users\\test\\AppData\\Roaming\\npm\\claude.cmd');
      expect(result).not.toContain('\r');
      expect(result).not.toContain('\n');
    });

    it('should handle multiple paths from where.exe', async () => {
      // where.exe can return multiple matches
      execSpy.mockResolvedValue({
        code: 0,
        stdout: 'C:\\Program Files\\nodejs\\node.exe\r\nC:\\Users\\test\\node.exe\r\n',
        stderr: ''
      });

      const { getCommandPath } = await import('../processes.js');
      const result = await getCommandPath('node');

      // Should return first path, properly trimmed
      expect(result).toBe('C:\\Program Files\\nodejs\\node.exe');
    });

    it('should handle Unix-style line endings (\\n)', async () => {
      // Mock which output with \n line endings (Unix style)
      execSpy.mockResolvedValue({
        code: 0,
        stdout: '/usr/local/bin/node\n',
        stderr: ''
      });

      const { getCommandPath } = await import('../processes.js');
      const result = await getCommandPath('node');

      // Should return path without trailing \n
      expect(result).toBe('/usr/local/bin/node');
      expect(result).not.toContain('\n');
    });

    it('should handle mixed line endings', async () => {
      // Edge case: mixed \r\n and \n
      execSpy.mockResolvedValue({
        code: 0,
        stdout: '/usr/bin/python3\r\n/usr/local/bin/python3\n',
        stderr: ''
      });

      const { getCommandPath } = await import('../processes.js');
      const result = await getCommandPath('python3');

      // Should return first path, properly trimmed
      expect(result).toBe('/usr/bin/python3');
    });

    it('should handle old Mac line endings (\\r)', async () => {
      // Old Mac OS used \r (carriage return only)
      execSpy.mockResolvedValue({
        code: 0,
        stdout: '/usr/bin/node\r/usr/local/bin/node\r',
        stderr: ''
      });

      const { getCommandPath } = await import('../processes.js');
      const result = await getCommandPath('node');

      // Should return first path, properly trimmed
      expect(result).toBe('/usr/bin/node');
    });

    it('should return null when command not found', async () => {
      execSpy.mockResolvedValue({
        code: 1,
        stdout: '',
        stderr: 'INFO: Could not find files for the given pattern(s).'
      });

      const { getCommandPath } = await import('../processes.js');
      const result = await getCommandPath('nonexistent');

      expect(result).toBeNull();
    });

    it('should return null on execution error', async () => {
      execSpy.mockRejectedValue(new Error('Command failed'));

      const { getCommandPath } = await import('../processes.js');
      const result = await getCommandPath('test');

      expect(result).toBeNull();
    });

    it('rejects a timed-out lookup and resolves null on a non-zero exit with throwIfUnanswered', async () => {
      const { getCommandPath } = await import('../processes.js');

      execSpy.mockRejectedValue(new Error('Command timed out after 3000ms'));
      await expect(getCommandPath('claude', 3000, { throwIfUnanswered: true }))
        .rejects.toThrow('Command timed out after 3000ms');

      execSpy.mockResolvedValue({ code: 1, stdout: '', stderr: '' });
      expect(await getCommandPath('claude', 3000, { throwIfUnanswered: true })).toBeNull();
    });

    it('resolves null on a timed-out lookup without throwIfUnanswered', async () => {
      execSpy.mockRejectedValue(new Error('Command timed out after 3000ms'));

      const { getCommandPath } = await import('../processes.js');

      expect(await getCommandPath('claude', 3000)).toBeNull();
    });

    it('should filter out empty lines', async () => {
      // Output with empty lines (shouldn't happen but handle gracefully)
      execSpy.mockResolvedValue({
        code: 0,
        stdout: '\r\n\r\nC:\\path\\to\\cmd.exe\r\n\r\n',
        stderr: ''
      });

      const { getCommandPath } = await import('../processes.js');
      const result = await getCommandPath('cmd');

      expect(result).toBe('C:\\path\\to\\cmd.exe');
    });

    it('prefixes the command with $PATH: on Windows, so where.exe skips the cwd (EPMCDME-15907)', async () => {
      vi.spyOn(os, 'platform').mockReturnValue('win32');
      execSpy.mockResolvedValue({ code: 0, stdout: 'C:\\npm\\codemie.cmd\r\n', stderr: '' });

      const { getCommandPath } = await import('../processes.js');
      await getCommandPath('codemie');

      expect(execSpy).toHaveBeenCalledWith('C:\\Windows\\System32\\where.exe', ['$PATH:codemie']);
    });

    it('passes the bare command on non-Windows (which has no $PATH: prefix syntax)', async () => {
      vi.spyOn(os, 'platform').mockReturnValue('linux');
      execSpy.mockResolvedValue({ code: 0, stdout: '/usr/bin/codemie\n', stderr: '' });

      const { getCommandPath } = await import('../processes.js');
      await getCommandPath('codemie');

      expect(execSpy).toHaveBeenCalledWith('which', ['codemie']);
    });
  });

  describe('getCommandMatches', () => {
    it('returns every where.exe line in order, trimming CRLF', async () => {
      vi.spyOn(os, 'platform').mockReturnValue('win32');
      execSpy.mockResolvedValue({
        code: 0,
        stdout: 'C:\\A\\claude.cmd\r\nC:\\B\\claude.exe\r\n\r\nC:\\C\\claude.ps1\r\n',
        stderr: ''
      });

      const { getCommandMatches } = await import('../processes.js');
      const result = await getCommandMatches('claude', 3000);

      expect(result).toEqual({
        status: 'answered',
        matches: ['C:\\A\\claude.cmd', 'C:\\B\\claude.exe', 'C:\\C\\claude.ps1']
      });
      expect(execSpy).toHaveBeenCalledWith('C:\\Windows\\System32\\where.exe', ['$PATH:claude'], { timeout: 3000 });
    });

    it('answers with no matches on a non-zero exit', async () => {
      execSpy.mockResolvedValue({ code: 1, stdout: '', stderr: 'not found' });

      const { getCommandMatches } = await import('../processes.js');

      expect(await getCommandMatches('claude')).toEqual({ status: 'answered', matches: [] });
    });

    it('is unanswered when exec rejects or times out', async () => {
      execSpy.mockRejectedValue(new Error('Command timed out after 3000ms'));

      const { getCommandMatches } = await import('../processes.js');

      expect(await getCommandMatches('claude', 3000)).toEqual({ status: 'unanswered' });
    });
  });

  describe('commandExists', () => {
    it('should return true when command exists', async () => {
      execSpy.mockResolvedValue({
        code: 0,
        stdout: 'C:\\Windows\\System32\\cmd.exe\r\n',
        stderr: ''
      });

      const { commandExists } = await import('../processes.js');
      const result = await commandExists('cmd');

      expect(result).toBe(true);
    });

    it('should return false when command not found', async () => {
      execSpy.mockResolvedValue({
        code: 1,
        stdout: '',
        stderr: 'INFO: Could not find files for the given pattern(s).'
      });

      const { commandExists } = await import('../processes.js');
      const result = await commandExists('nonexistent');

      expect(result).toBe(false);
    });

    it('should return false on execution error', async () => {
      execSpy.mockRejectedValue(new Error('Command failed'));

      const { commandExists } = await import('../processes.js');
      const result = await commandExists('test');

      expect(result).toBe(false);
    });

    it('prefixes the command with $PATH: on Windows, so where.exe skips the cwd (EPMCDME-15907)', async () => {
      vi.spyOn(os, 'platform').mockReturnValue('win32');
      execSpy.mockResolvedValue({ code: 0, stdout: 'C:\\npm\\git.cmd\r\n', stderr: '' });

      const { commandExists } = await import('../processes.js');
      await commandExists('git');

      expect(execSpy).toHaveBeenCalledWith('C:\\Windows\\System32\\where.exe', ['$PATH:git']);
    });
  });

  describe('install prefix args', () => {
    beforeEach(() => {
      vi.mocked(getNpmPrefixArgs).mockResolvedValue(['--prefix', 'C:\\X']);
    });

    it('installGlobal splices the install prefix', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: '', stderr: '' });

      const { installGlobal } = await import('../processes.js');
      await installGlobal('@codemieai/code', { version: '1.2.3' });

      expect(execSpy).toHaveBeenCalledWith(
        'npm',
        ['install', '-g', '--prefix', 'C:\\X', '@codemieai/code@1.2.3'],
        expect.objectContaining({ timeout: 300000 })
      );
    });

    it('installGlobal applies the install prefix to agent packages too', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: '', stderr: '' });

      const { installGlobal } = await import('../processes.js');
      await installGlobal('opencode-ai');

      expect(execSpy).toHaveBeenCalledWith(
        'npm',
        ['install', '-g', '--prefix', 'C:\\X', 'opencode-ai'],
        expect.anything()
      );
    });

    it('uninstallGlobal splices the install prefix', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: '', stderr: '' });

      const { uninstallGlobal } = await import('../processes.js');
      await uninstallGlobal('@codemieai/code');

      expect(execSpy).toHaveBeenCalledWith(
        'npm',
        ['uninstall', '-g', '--prefix', 'C:\\X', '@codemieai/code'],
        expect.objectContaining({ timeout: 30000 })
      );
    });

    it('listGlobal splices the install prefix', async () => {
      execSpy.mockResolvedValue({ code: 0, stdout: '', stderr: '' });

      const { listGlobal } = await import('../processes.js');
      await listGlobal('@codemieai/code');

      expect(execSpy).toHaveBeenCalledWith(
        'npm',
        ['list', '-g', '--prefix', 'C:\\X', '@codemieai/code'],
        expect.objectContaining({ timeout: 5000 })
      );
    });
  });
});

describe('detectGitCommitsByAuthor', () => {
  let execSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    execSpy = vi.spyOn(exec, 'exec');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('parses multiple commits with numstat into commit summaries', async () => {
    execSpy.mockResolvedValue({
      code: 0,
      stdout:
        '\x1eaaa111\x1f1790848800\n' +
        '3\t1\tsrc/a.ts\n' +
        '0\t0\tsrc/b.ts\n' +
        '\x1ebbb222\x1f1790938800\n' +
        '5\t0\tsrc/c.ts\n',
      stderr: '',
    });

    const { detectGitCommitsByAuthor } = await import('../processes.js');
    const commits = await detectGitCommitsByAuthor('/repo', '2026-10-01T00:00:00Z', 'dev@example.com');

    expect(commits).toEqual([
      { sha: 'aaa111', time: '2026-10-01T10:00:00.000Z', files: 2, added: 3, removed: 1 },
      { sha: 'bbb222', time: '2026-10-02T11:00:00.000Z', files: 1, added: 5, removed: 0 },
    ]);
    expect(execSpy).toHaveBeenCalledWith(
      'git',
      [
        'log',
        '--since=2026-10-01T00:00:00Z',
        '--fixed-strings',
        '--author=<dev@example.com>',
        '--numstat',
        expect.stringContaining('%H\x1f%at'),
      ],
      expect.objectContaining({ cwd: '/repo' })
    );
  });

  it('filters by the complete literal author email token', async () => {
    execSpy.mockResolvedValue({ code: 0, stdout: '', stderr: '' });

    const { detectGitCommitsByAuthor } = await import('../processes.js');
    await detectGitCommitsByAuthor('/repo', '2026-10-01T00:00:00Z', 'ann@corp.com');

    expect(execSpy).toHaveBeenCalledWith(
      'git',
      expect.arrayContaining(['--fixed-strings', '--author=<ann@corp.com>']),
      expect.objectContaining({ cwd: '/repo' })
    );
  });

  it('counts a binary file ("-" numstat) as a changed file with zero lines +/-', async () => {
    execSpy.mockResolvedValue({
      code: 0,
      stdout: '\x1eccc333\x1f1790985600\n-\t-\tassets/image.png\n',
      stderr: '',
    });

    const { detectGitCommitsByAuthor } = await import('../processes.js');
    const commits = await detectGitCommitsByAuthor('/repo', '2026-10-01T00:00:00Z', 'dev@example.com');

    expect(commits).toEqual([{ sha: 'ccc333', time: '2026-10-03T00:00:00.000Z', files: 1, added: 0, removed: 0 }]);
  });

  it('returns [] when git exits non-zero (e.g. not a git repo)', async () => {
    execSpy.mockResolvedValue({ code: 128, stdout: '', stderr: 'fatal: not a git repository' });

    const { detectGitCommitsByAuthor } = await import('../processes.js');
    expect(await detectGitCommitsByAuthor('/repo', '2026-10-01T00:00:00Z', 'dev@example.com')).toEqual([]);
  });

  it('returns [] without running git when any input is empty', async () => {
    const { detectGitCommitsByAuthor } = await import('../processes.js');

    expect(await detectGitCommitsByAuthor('', '2026-10-01T00:00:00Z', 'dev@example.com')).toEqual([]);
    expect(await detectGitCommitsByAuthor('/repo', '', 'dev@example.com')).toEqual([]);
    expect(await detectGitCommitsByAuthor('/repo', '2026-10-01T00:00:00Z', '')).toEqual([]);
    expect(execSpy).not.toHaveBeenCalled();
  });
});

describe('detectGitHeadSha', () => {
  let execSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    execSpy = vi.spyOn(exec, 'exec');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns the trimmed HEAD sha', async () => {
    execSpy.mockResolvedValue({ code: 0, stdout: 'abc123def456\n', stderr: '' });

    const { detectGitHeadSha } = await import('../processes.js');

    expect(await detectGitHeadSha('/repo')).toBe('abc123def456');
    expect(execSpy).toHaveBeenCalledWith(
      'git',
      ['rev-parse', 'HEAD'],
      expect.objectContaining({ cwd: '/repo' })
    );
  });

  it('returns undefined on a non-zero exit or empty output', async () => {
    const { detectGitHeadSha } = await import('../processes.js');

    execSpy.mockResolvedValue({ code: 128, stdout: '', stderr: 'fatal: not a git repository' });
    expect(await detectGitHeadSha('/repo')).toBeUndefined();

    execSpy.mockResolvedValue({ code: 0, stdout: '   ', stderr: '' });
    expect(await detectGitHeadSha('/repo')).toBeUndefined();
  });
});

function psResult(stdout: string): exec.ExecResult {
  return { code: stdout ? 0 : 1, stdout, stderr: '' };
}

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

describe('isProcessAlive', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads EPERM as alive, ESRCH as dead and a successful signal 0 as alive', async () => {
    const { isProcessAlive } = await import('../processes.js');
    const kill = vi.spyOn(process, 'kill');

    kill.mockImplementation(() => { throw errnoError('EPERM'); });
    expect(isProcessAlive(4242)).toBe(true);

    kill.mockImplementation(() => { throw errnoError('ESRCH'); });
    expect(isProcessAlive(4242)).toBe(false);

    kill.mockImplementation(() => true);
    expect(isProcessAlive(4242)).toBe(true);
  });

  it('reads a missing, non-integer or non-positive pid as dead even when signal 0 would succeed', async () => {
    const { isProcessAlive } = await import('../processes.js');
    vi.spyOn(process, 'kill').mockImplementation(() => true);

    for (const pid of [undefined, NaN, 0, -1, 1.5]) {
      expect(isProcessAlive(pid as unknown as number)).toBe(false);
    }
  });
});

describe('processStartedAt', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps its value when the wall clock moves on while the uptime does not (a system sleep)', async () => {
    const { processStartedAt } = await import('../processes.js');
    const now = Date.now();
    vi.spyOn(process, 'uptime').mockReturnValue(process.uptime());
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const before = processStartedAt();

    clock.mockReturnValue(now + 3_600_000);

    expect(processStartedAt()).toBe(before);
  });
});

describe('parseEtime', () => {
  it('parses mm:ss, hh:mm:ss and dd-hh:mm:ss into milliseconds', async () => {
    const { parseEtime } = await import('../processes.js');

    expect(parseEtime('05:03')).toBe(303_000);
    expect(parseEtime('01:02:03')).toBe(3_723_000);
    expect(parseEtime('  02-01:02:03\n')).toBe(176_523_000);
    expect(parseEtime('')).toBeUndefined();
  });
});

describe('isOwnerAlive', () => {
  const NOW = 1_790_000_000_000;
  const originalPlatform = process.platform;
  let kill: ReturnType<typeof vi.spyOn>;
  let execSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    vi.spyOn(Date, 'now').mockReturnValue(NOW);
    kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    execSpy = vi.spyOn(exec, 'exec');
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
    vi.restoreAllMocks();
  });

  it('is alive when the pid started within 60 s of the stored start, dead past it', async () => {
    const { isOwnerAlive } = await import('../processes.js');
    // ps reports 5 minutes elapsed: the pid started at NOW - 300 s.
    execSpy.mockResolvedValue(psResult('05:00'));

    expect(await isOwnerAlive({ pid: 4242, startedAt: NOW - 300_000 + 59_000 })).toBe(true);
    expect(await isOwnerAlive({ pid: 4242, startedAt: NOW - 300_000 - 61_000 })).toBe(false);
    expect(execSpy).toHaveBeenCalledWith('ps', ['-o', 'etime=', '-p', '4242'], { timeout: 1000 });
  });

  it('falls back to the pid-only answer when ps fails, without a start time, or on win32', async () => {
    const { isOwnerAlive } = await import('../processes.js');
    execSpy.mockRejectedValue(new Error('Command timed out after 1000ms'));

    expect(await isOwnerAlive({ pid: 4242, startedAt: 1 })).toBe(true);
    expect(await isOwnerAlive({ pid: 4242 })).toBe(true);

    Object.defineProperty(process, 'platform', { value: 'win32' });
    execSpy.mockResolvedValue(psResult('05:00'));
    expect(await isOwnerAlive({ pid: 4242, startedAt: 1 })).toBe(true);
  });

  it('is dead when ps prints nothing because the pid exited between the two checks', async () => {
    const { isOwnerAlive } = await import('../processes.js');
    execSpy.mockResolvedValue(psResult(''));
    kill.mockImplementationOnce(() => true).mockImplementationOnce(() => { throw errnoError('ESRCH'); });

    expect(await isOwnerAlive({ pid: 4242, startedAt: NOW })).toBe(false);
  });

  it('is dead when the pid itself is gone, without running ps', async () => {
    const { isOwnerAlive } = await import('../processes.js');
    kill.mockImplementation(() => { throw errnoError('ESRCH'); });

    expect(await isOwnerAlive({ pid: 4242, startedAt: NOW })).toBe(false);
    expect(execSpy).not.toHaveBeenCalled();
  });
});

describe('resolveRecordedNode', () => {
  let root: string;

  beforeEach(async () => {
    const { mkdtemp, realpath } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    // The system temp folder lies behind a link on macOS and under a short name on Windows.
    root = await mkdtemp(join(await realpath(tmpdir()), 'recorded-node-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const { rm } = await import('node:fs/promises');
    await rm(root, { recursive: true, force: true });
  });

  /** `which node` answers `path`, or finds nothing for `null`. */
  function pathNode(path: string | null): void {
    vi.spyOn(exec, 'exec').mockResolvedValue(path === null ? { code: 1, stdout: '', stderr: '' } : { code: 0, stdout: `${path}\n`, stderr: '' });
  }

  it('records a PATH node that is a link in a real folder to the running binary by its own path', async () => {
    const { mkdir, symlink } = await import('node:fs/promises');
    const { join } = await import('node:path');
    await mkdir(join(root, 'bin'));
    const link = join(root, 'bin', 'node');
    await symlink(process.execPath, link, 'file');
    pathNode(link);

    const { resolveRecordedNode } = await import('../processes.js');
    expect(await resolveRecordedNode()).toBe(link);
  });

  it('records the running binary for the same link reached through a folder that is a link', async () => {
    const { mkdir, symlink } = await import('node:fs/promises');
    const { join } = await import('node:path');
    await mkdir(join(root, 'bin'));
    await symlink(process.execPath, join(root, 'bin', 'node'), 'file');
    await symlink(join(root, 'bin'), join(root, 'shell-bin'), 'junction');
    pathNode(join(root, 'shell-bin', 'node'));

    const { resolveRecordedNode } = await import('../processes.js');
    expect(await resolveRecordedNode()).toBe(process.execPath);
  });

  it('records the running binary when the PATH node is another binary', async () => {
    const { writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const other = join(root, 'node');
    await writeFile(other, '');
    pathNode(other);

    const { resolveRecordedNode } = await import('../processes.js');
    expect(await resolveRecordedNode()).toBe(process.execPath);
  });

  it('records the running binary when PATH holds no node', async () => {
    pathNode(null);

    const { resolveRecordedNode } = await import('../processes.js');
    expect(await resolveRecordedNode()).toBe(process.execPath);
  });
});
