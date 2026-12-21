/**
 * orca-plugin command tests: registration, delegation to the installer, exit codes, help cross-references.
 * Orca is never reached: the installer deps are injected.
 * @group unit
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstallerDeps, InstallerResult } from '@/utils/orca-plugin/installer.js';

const runInstallerMock = vi.hoisted(() => vi.fn());
vi.mock('@/utils/orca-plugin/installer.js', () => ({ runInstaller: runInstallerMock }));

import { createOrcaPluginCommand, runOrcaPluginCli } from '../orca-plugin.js';
import { createPluginCommand } from '../plugin.js';

const fakeDeps = (): InstallerDeps => ({
  runner: null,
  confirm: async () => true,
  isTTY: false,
  write: () => {},
});

const ok: InstallerResult = { exitCode: 0, status: 'ok' };

describe('createOrcaPluginCommand', () => {
  beforeEach(() => {
    runInstallerMock.mockReset();
    runInstallerMock.mockResolvedValue(ok);
    process.exitCode = undefined;
  });

  it('registers install, update and status', () => {
    const cmd = createOrcaPluginCommand();
    expect(cmd.name()).toBe('orca-plugin');
    expect(cmd.commands.map((c) => c.name()).sort()).toEqual(['install', 'status', 'update']);
  });

  it.each(['install', 'update', 'status'] as const)('%s delegates to runInstaller with the built deps', async (action) => {
    const deps = fakeDeps();
    await createOrcaPluginCommand(async () => deps).parseAsync([action], { from: 'user' });
    expect(runInstallerMock).toHaveBeenCalledWith({ action, yes: false, deps });
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('passes --yes through', async () => {
    const deps = fakeDeps();
    await createOrcaPluginCommand(async () => deps).parseAsync(['install', '--yes'], { from: 'user' });
    expect(runInstallerMock).toHaveBeenCalledWith({ action: 'install', yes: true, deps });
  });

  it('sets a non-zero exit code when the installer fails', async () => {
    runInstallerMock.mockResolvedValue({ exitCode: 3, status: 'ok', declined: true });
    await createOrcaPluginCommand(async () => fakeDeps()).parseAsync(['update'], { from: 'user' });
    expect(process.exitCode).toBe(3);
  });

  it('help points to codemie plugin, and plugin help points back', () => {
    expect(createOrcaPluginCommand().helpInformation()).toBeTypeOf('string');
    let own = '';
    const cmd = createOrcaPluginCommand();
    cmd.configureOutput({ writeOut: (s) => (own += s) });
    cmd.outputHelp();
    expect(own).toContain('codemie plugin');
    let other = '';
    const plugin = createPluginCommand();
    plugin.configureOutput({ writeOut: (s) => (other += s) });
    plugin.outputHelp();
    expect(other).toContain('codemie orca-plugin');
  });
});

describe('runOrcaPluginCli (shared entry for the standalone launcher)', () => {
  beforeEach(() => {
    runInstallerMock.mockReset();
    runInstallerMock.mockResolvedValue(ok);
    process.exitCode = undefined;
  });

  it('parses argv and runs the same installer logic', async () => {
    const deps = fakeDeps();
    const code = await runOrcaPluginCli(['status'], async () => deps);
    expect(runInstallerMock).toHaveBeenCalledWith({ action: 'status', yes: false, deps });
    expect(code).toBe(0);
  });

  it('returns the installer exit code without touching process.exitCode', async () => {
    runInstallerMock.mockResolvedValue({ exitCode: 1, status: 'failing' });
    const code = await runOrcaPluginCli(['install', '--yes'], async () => fakeDeps());
    expect(code).toBe(1);
    expect(process.exitCode).toBeUndefined();
  });

  it('exits 1 on an unknown action', async () => {
    const code = await runOrcaPluginCli(['bogus'], async () => fakeDeps());
    expect(code).toBe(1);
    expect(runInstallerMock).not.toHaveBeenCalled();
  });
});

describe('scripts/orca-plugin.mjs launcher', () => {
  const script = join(process.cwd(), 'scripts', 'orca-plugin.mjs');
  const built = existsSync(join(process.cwd(), 'dist', 'cli', 'commands', 'orca-plugin.js'));
  const tmp = mkdtempSync(join(tmpdir(), 'orca-launcher-'));
  afterAll(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  // A harmless stand-in for Orca: an empty plugin list and a fixed hash for `inspect`.
  // Node consumes 'plugin' as the script name in the isolated cwd on Windows and Unix.
  const stub = join(tmp, 'plugin');
  writeFileSync(
    stub,
    `const a = process.argv.slice(2).join(' ');
if (a.startsWith('list')) console.log(JSON.stringify({ ok: true, result: { plugins: [] } }));
else if (a.startsWith('inspect')) console.log(JSON.stringify({ ok: true, result: { contentHash: 'abc123', plugin: { version: '1.0.0' } } }));
else { console.error('unexpected: ' + a); process.exit(9); }
`,
  );

  const run = (args: string[]) =>
    spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      cwd: tmp,
      stdio: 'pipe',
      env: { ...process.env, ORCA_CLI_COMMAND: process.execPath, CODEMIE_HOME: join(tmp, 'home'), CODEMIE_NO_PROMPTS: '1' },
    } as Parameters<typeof spawnSync>[2]);

  it.skipIf(!built)('status runs the shared installer logic against the stub and exits 0', () => {
    const r = run(['status']);
    expect(r.status, String(r.stderr)).toBe(0);
    expect(String(r.stdout)).toContain('Installed: no');
  });

  it.skipIf(!built)('exits non-zero on an unknown action', () => {
    expect(run(['bogus']).status).toBe(1);
  });

  it.skipIf(!built)('main() accepts injected deps', async () => {
    const mod = (await import(/* @vite-ignore */ script)) as {
      main: (argv: string[], f?: () => Promise<InstallerDeps>) => Promise<number>;
    };
    vi.stubEnv('CODEMIE_HOME', join(tmp, 'home-inproc'));
    // dist has its own installer module, so this exercises only the entry wiring: the stub runner answers `status`.
    const lines: string[] = [];
    const code = await mod.main(['status'], async () => ({
      runner: async (args) => ({
        code: 0,
        stdout: args[1] === 'list' ? JSON.stringify({ ok: true, result: { plugins: [] } }) : JSON.stringify({ result: { contentHash: 'h', plugin: { version: '1' } } }),
        stderr: '',
      }),
      confirm: async () => false,
      isTTY: false,
      write: (t) => lines.push(t),
    }));
    expect(code).toBe(0);
    expect(lines.join('')).toContain('Installed: no');
  });
});
