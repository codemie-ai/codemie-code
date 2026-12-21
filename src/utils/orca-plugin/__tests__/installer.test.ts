/**
 * Installer: install|update|status over an injected runner, prompt, TTY flag and writer.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { approveFrom, runInstaller, type InstallerDeps } from '../installer.js';
import type { OrcaRunner } from '../runner.js';

let root: string;
let bundled: string;
let other: string;
let savedHome: string | undefined;

beforeEach(async () => {
  savedHome = process.env.CODEMIE_HOME;
  root = await mkdtemp(join(tmpdir(), 'orca-installer-'));
  process.env.CODEMIE_HOME = join(root, 'home');
  bundled = join(root, 'bundled');
  other = join(root, 'other');
  await mkdir(bundled);
  await mkdir(other);
  await writeFile(join(bundled, 'orca-plugin.json'), JSON.stringify({ version: '9.9.9' }));
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env.CODEMIE_HOME;
  else process.env.CODEMIE_HOME = savedHome;
  await rm(root, { recursive: true, force: true });
});

interface Setup {
  /** registered source reference, or undefined for "not installed" */
  installedRef?: string;
  installedHash?: string;
  bundledHash?: string;
  /** results for the mutating call, in order */
  mutate?: Array<{ code: number; stdout?: string; stderr?: string } | Error>;
  isTTY?: boolean;
  answer?: boolean;
  noRunner?: boolean;
}

function build(setup: Setup) {
  const calls: string[][] = [];
  const mutate = [...(setup.mutate ?? [{ code: 0, stdout: 'done\n' }])];
  const runner: OrcaRunner = async (args) => {
    calls.push(args);
    if (args[1] === 'list') {
      const plugins =
        setup.installedRef === undefined
          ? []
          : [{ pluginKey: 'local.codemie', source: { reference: setup.installedRef, contentHash: setup.installedHash } }];
      return { code: 0, stdout: JSON.stringify({ ok: true, result: { plugins } }), stderr: '' };
    }
    if (args[1] === 'inspect') {
      return { code: 0, stdout: JSON.stringify({ result: { contentHash: setup.bundledHash, plugin: { pluginKey: 'local.codemie', needsApproval: true } } }), stderr: '' };
    }
    const next = mutate.shift() ?? { code: 0 };
    if (next instanceof Error) throw next;
    return { code: next.code, stdout: next.stdout ?? '', stderr: next.stderr ?? '' };
  };
  const out: string[] = [];
  const confirm = vi.fn(async () => setup.answer ?? true);
  const deps: InstallerDeps = {
    runner: setup.noRunner ? null : runner,
    confirm,
    isTTY: setup.isTTY ?? true,
    write: (text) => out.push(text),
    bundledDir: bundled,
  };
  const mutating = () => calls.filter((c) => c[1] !== 'list' && c[1] !== 'inspect');
  return { deps, calls, out, confirm, mutating, text: () => out.join('') };
}

const APPROVAL = 'approval_required\nre-run: orca plugin install /b --approve ap1-abc_DEF=\n';

describe('approveFrom', () => {
  it('takes the --approve value exactly as printed', () => {
    expect(approveFrom('x\n  orca plugin install /b --approve ap1-Zz09+/=…\n')).toBe('ap1-Zz09+/=…');
  });
  it('unquotes shell quotes and returns undefined when absent', () => {
    expect(approveFrom("--approve 'ap1-q'")).toBe('ap1-q');
    expect(approveFrom('nothing here')).toBeUndefined();
  });
});

describe('runInstaller', () => {
  it('Orca missing: non-zero result, nothing run', async () => {
    const t = build({ noRunner: true });
    const result = await runInstaller({ action: 'install', deps: t.deps });
    expect(result.exitCode).toBe(1);
    expect(result.status).toBe('orca-missing');
    expect(t.text()).toMatch(/Orca/);
  });

  it('command failing (runner rejects): non-zero, Orca detail printed', async () => {
    const t = build({});
    t.deps.runner = async () => {
      throw new Error('timed out');
    };
    const result = await runInstaller({ action: 'install', deps: t.deps });
    expect(result).toMatchObject({ exitCode: 1, status: 'failing' });
    expect(t.text()).toContain('timed out');
  });

  it('not installed: install runs without a prompt', async () => {
    const t = build({});
    const result = await runInstaller({ action: 'install', deps: t.deps });
    expect(t.mutating()).toEqual([['plugin', 'install', bundled]]);
    expect(t.confirm).not.toHaveBeenCalled();
    expect(result.exitCode).toBe(0);
    expect(t.text()).toContain('done');
  });

  it('same hash, bundled source: nothing to do', async () => {
    const t = build({ installedRef: bundled, installedHash: 'h1', bundledHash: 'h1' });
    const result = await runInstaller({ action: 'update', deps: t.deps });
    expect(t.mutating()).toEqual([]);
    expect(result).toMatchObject({ exitCode: 0, decision: { action: 'up-to-date' } });
  });

  it('different hash, bundled source: update <key>', async () => {
    const t = build({ installedRef: bundled, installedHash: 'h0', bundledHash: 'h1' });
    const result = await runInstaller({ action: 'update', deps: t.deps });
    expect(t.mutating()).toEqual([['plugin', 'update', 'local.codemie']]);
    expect(result.exitCode).toBe(0);
  });

  it('explicit update of a plugin that is not installed fails without installing', async () => {
    const t = build({});
    const result = await runInstaller({ action: 'update', deps: t.deps });
    expect(result.exitCode).toBe(1);
    expect(t.mutating()).toEqual([]);
  });

  it('take-over confirmed: confirmation shows reference and dir, runs install (never update)', async () => {
    const t = build({ installedRef: other, installedHash: 'aaaaaaaaaaaaaaaa', bundledHash: 'bbbbbbbbbbbbbbbb' });
    const result = await runInstaller({ action: 'update', deps: t.deps });
    expect(t.mutating()).toEqual([['plugin', 'install', bundled]]);
    const question = String(t.confirm.mock.calls[0]?.[0]);
    expect(question).toContain(other);
    expect(question).toContain(bundled);
    expect(question).toContain('9.9.9');
    expect(question).toContain('aaaaaaaaaaaa');
    expect(question).toContain('bbbbbbbbbbbb');
    expect(result.exitCode).toBe(0);
  });

  it('take-over declined: nothing runs', async () => {
    const t = build({ installedRef: other, installedHash: 'h0', bundledHash: 'h1', answer: false });
    const result = await runInstaller({ action: 'install', deps: t.deps });
    expect(t.mutating()).toEqual([]);
    expect(result).toMatchObject({ exitCode: 0, declined: true });
  });

  it('take-over without TTY and without --yes: not run, non-zero', async () => {
    const t = build({ installedRef: other, installedHash: 'h0', bundledHash: 'h1', isTTY: false });
    const result = await runInstaller({ action: 'install', deps: t.deps });
    expect(t.mutating()).toEqual([]);
    expect(t.confirm).not.toHaveBeenCalled();
    expect(result.exitCode).toBe(1);
  });

  it('take-over with --yes in a non-TTY: runs without prompting', async () => {
    const t = build({ installedRef: other, installedHash: 'h0', bundledHash: 'h1', isTTY: false });
    const result = await runInstaller({ action: 'install', yes: true, deps: t.deps });
    expect(t.mutating()).toEqual([['plugin', 'install', bundled]]);
    expect(t.confirm).not.toHaveBeenCalled();
    expect(result.exitCode).toBe(0);
  });

  it('dangling registered source: take-over via install', async () => {
    const t = build({ installedRef: join(root, 'gone'), installedHash: 'h0', bundledHash: 'h1' });
    await runInstaller({ action: 'update', deps: t.deps });
    expect(t.mutating()).toEqual([['plugin', 'install', bundled]]);
  });

  describe('exit code 3 (approval)', () => {
    const approval = { code: 3, stdout: APPROVAL, stderr: 'warn\n' };

    it('prints Orca output unchanged and reruns with the printed value after TTY confirmation', async () => {
      const t = build({ mutate: [approval, { code: 0, stdout: 'ok\n' }] });
      const result = await runInstaller({ action: 'install', deps: t.deps });
      expect(t.text()).toContain(APPROVAL);
      expect(t.text()).toContain('warn\n');
      expect(t.mutating()).toEqual([
        ['plugin', 'install', bundled],
        ['plugin', 'install', bundled, '--approve', 'ap1-abc_DEF='],
      ]);
      expect(String(t.confirm.mock.calls[0]?.[0])).toContain('9.9.9');
      expect(result.exitCode).toBe(0);
    });

    it('declined confirmation: no rerun', async () => {
      const t = build({ mutate: [approval], answer: false });
      const result = await runInstaller({ action: 'install', deps: t.deps });
      expect(t.mutating()).toHaveLength(1);
      expect(result.exitCode).not.toBe(0);
    });

    it('non-TTY without --yes: never approves', async () => {
      const t = build({ mutate: [approval], isTTY: false });
      const result = await runInstaller({ action: 'install', deps: t.deps });
      expect(t.mutating()).toHaveLength(1);
      expect(t.confirm).not.toHaveBeenCalled();
      expect(t.text()).toContain(APPROVAL);
      expect(result.exitCode).not.toBe(0);
    });

    it('--yes leaves worker approval pending without a terminal', async () => {
      const t = build({ mutate: [approval, { code: 0 }], isTTY: false });
      const result = await runInstaller({ action: 'install', yes: true, deps: t.deps });
      expect(result.exitCode).toBe(3);
      expect(t.mutating()).toHaveLength(1);
      expect(t.confirm).not.toHaveBeenCalled();
    });

    it('no --approve value in the output: no rerun', async () => {
      const t = build({ mutate: [{ code: 3, stdout: 'approval needed\n' }] });
      const result = await runInstaller({ action: 'install', yes: true, deps: t.deps });
      expect(t.mutating()).toHaveLength(1);
      expect(result.exitCode).not.toBe(0);
    });
  });

  it('install failure: output passed through, exit code non-zero, no retry', async () => {
    const t = build({ mutate: [{ code: 1, stdout: 'bad\n', stderr: 'worse\n' }] });
    const result = await runInstaller({ action: 'install', deps: t.deps });
    expect(t.text()).toContain('bad\n');
    expect(t.text()).toContain('worse\n');
    expect(t.mutating()).toHaveLength(1);
    expect(result.exitCode).toBe(1);
  });

  it('mutating call that rejects is reported as failing', async () => {
    const t = build({ mutate: [new Error('timed out')] });
    const result = await runInstaller({ action: 'install', deps: t.deps });
    expect(result).toMatchObject({ exitCode: 1, status: 'failing' });
  });

  describe('status', () => {
    it('only calls list and inspect', async () => {
      const t = build({ installedRef: other, installedHash: 'h0', bundledHash: 'h1' });
      const result = await runInstaller({ action: 'status', deps: t.deps });
      expect(t.calls.map((c) => c[1])).toEqual(['list', 'inspect']);
      expect(result).toMatchObject({ exitCode: 0, decision: { action: 'take-over' } });
      expect(t.text()).toContain(other);
    });

    it('Orca missing is non-zero', async () => {
      const t = build({ noRunner: true });
      expect((await runInstaller({ action: 'status', deps: t.deps })).exitCode).toBe(1);
    });
  });

  it('only successful installation writes the package-root marker', async () => {
    const marker = join(root, 'home', 'orca-plugin.json');
    const t = build({ bundledHash: 'abc' });
    t.deps.packageRoot = '/pkg/now';
    await runInstaller({ action: 'status', deps: t.deps });
    await expect(readFile(marker, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    t.deps.packageRoot = '/pkg/next';
    await runInstaller({ action: 'install', deps: t.deps });
    expect(JSON.parse(await readFile(marker, 'utf8'))).toEqual({ packageRoot: '/pkg/next' });
  });
});

describe('automatic sync', () => {
  it.each([true, false])('combines first install and worker consent into one question (accepted=%s)', async answer => {
    const t = build({ answer, mutate: [{ code: 3, stdout: APPROVAL }, { code: 0 }] });
    await runInstaller({ action: 'install', deps: { ...t.deps, automatic: true } });
    expect(t.confirm).toHaveBeenCalledTimes(1);
    expect(t.confirm).toHaveBeenCalledWith(expect.stringContaining('Install CodeMie'));
    expect(t.mutating()).toHaveLength(answer ? 2 : 1);
    expect(t.mutating().flat().includes('--approve')).toBe(answer);
  });

  it('never grants new permissions on a background update', async () => {
    const t = build({ installedRef: bundled, isTTY: false, mutate: [{ code: 3, stdout: APPROVAL }] });
    const result = await runInstaller({ action: 'update', deps: { ...t.deps, automatic: true } });
    expect(result.exitCode).toBe(3);
    expect(t.confirm).not.toHaveBeenCalled();
    expect(t.mutating()).toEqual([['plugin', 'update', 'local.codemie']]);
  });
});
