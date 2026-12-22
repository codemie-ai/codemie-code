/**
 * A damaged version folder never stops a command: the real bin entries fall back to the global copy
 * (EPMCDME-19526, AC5).
 *
 * Both sides run the shipped bin/ files: a fake global package and a fake version folder under a
 * temporary home, each with a copy of bin/ and small stand-ins for the dist/ modules the entries
 * load. The stand-ins print which copy ran, so one damaged module in the version folder shows
 * whether the global copy took over, and that nothing ran twice. No build is needed.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  chmodSync,
  closeSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN_MAP = (JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8')) as { bin: Record<string, string> }).bin;
const GLOBAL_VERSION = '1.0.0';
const ACTIVE_VERSION = '2.0.0';
const AGENT_NAMES = Object.keys(BIN_MAP).filter(name => !['codemie', 'codemie-mcp-proxy', 'proxy-daemon'].includes(name));

/** Elevated processes run the global copy by design (GitHub's Windows runners are elevated). */
function isElevated(): boolean {
  if (process.platform !== 'win32') return process.geteuid?.() === 0;
  try {
    closeSync(openSync('\\\\.\\PHYSICALDRIVE0', 'r'));
    return true;
  } catch (error) {
    return !['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '');
  }
}

/** Stand-ins for the dist/ modules the bin entries load; `label` names the copy they belong to. */
function distModules(label: string): Record<string, string> {
  const started = `globalThis[Symbol.for('codemie.version-code-started')] = true;\n`;
  return {
    'agents/core/AgentCLI.js':
      `${started}export class AgentCLI {\n  async run() {\n    console.log('${label} ran');\n` +
      `    if (process.env.FAIL_CODE && '${label}' === 'VERSION') throw Object.assign(new Error('late failure'), { code: process.env.FAIL_CODE });\n  }\n}\n`,
    'agents/registry.js': `export const AgentRegistry = { getAgent: name => ({ name }), getAllAgents: () => [] };\n`,
    'agents/plugins/copilot-cli/index.js':
      `export const applySavedCopilotModel = () => {};\nexport const loadCopilotLaunchEnv = async () => ({});\nexport const resolveCopilotModel = async () => ({});\n`,
    'utils/paths.js': `import { join } from 'node:path';\nexport const getCodemiePath = (...parts) => join(process.env.CODEMIE_HOME, ...parts);\n`,
    'utils/logger.js': `export const logger = { setConsoleStream() {}, warn() {}, error() {} };\n`,
    'utils/errors.js': `export const createErrorContext = error => error;\nexport const formatErrorForUser = error => String(error.message);\n`,
    'utils/security.js': `export const sanitizeLogArgs = (...args) => args;\n`,
    'utils/invocation-context.js': `export const getInvocationContext = () => ({ hook: false, completion: false, scheduled: false, json: false });\n`,
    'utils/cli-updater.js': `${started}export const checkAndPromptForUpdate = async () => {};\n`,
    'utils/system-proxy-dispatcher.js': `export const installSystemProxyDispatcher = () => {};\n`,
    'migrations/index.js':
      `export const MigrationRunner = { hasPending: async () => true, runPending: async () => { console.log('${label} migrated'); return { failed: 0 }; } };\n`,
    'cli/program.js': `export const createProgram = () => {};\n`,
    'cli/first-time.js': `export const FirstTimeExperience = {};\n`,
    'cli/commands/shared/analytics-collection/local-notice.js': `export const printLocalNotice = () => {};\n`,
    'cli/index.js':
      `import './program.js';\nimport './first-time.js';\nimport '../utils/system-proxy-dispatcher.js';\n` +
      `import './commands/shared/analytics-collection/local-notice.js';\nconsole.log('${label} ran');\n`,
    'mcp/stdio-http-bridge.js':
      `${started}export class StdioHttpBridge {\n  async start() { console.log('${label} ran'); }\n  async shutdown() {}\n}\n`,
    'bin/proxy-daemon.js': `import '../utils/cli-updater.js';\nconsole.log('${label} ran');\n`,
  };
}

describe.skipIf(isElevated())('a damaged version folder', () => {
  let root: string;
  let home: string;
  let globalDir: string;
  let pkgRoot: string;

  function writePackage(dir: string, version: string, label: string): void {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@codemieai/code', version, type: 'module', bin: BIN_MAP }));
    cpSync(join(REPO_ROOT, 'bin'), join(dir, 'bin'), { recursive: true });
    // chalk and inquirer, which codemie-copilot loads
    symlinkSync(join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules'), 'junction');
    for (const [file, source] of Object.entries(distModules(label))) {
      mkdirSync(dirname(join(dir, 'dist', file)), { recursive: true });
      writeFileSync(join(dir, 'dist', file), source);
    }
  }

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'codemie-damaged-')));
    home = join(root, 'home');
    globalDir = join(root, 'global');
    pkgRoot = join(home, '.codemie', 'versions', ACTIVE_VERSION, 'node_modules', '@codemieai', 'code');
    writePackage(globalDir, GLOBAL_VERSION, 'GLOBAL');
    writePackage(pkgRoot, ACTIVE_VERSION, 'VERSION');
    writeFileSync(
      join(home, '.codemie', 'versions', 'active.json'),
      JSON.stringify({ schema: 1, version: ACTIVE_VERSION, globalDir, installedOver: GLOBAL_VERSION }),
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function run(name: string, env: NodeJS.ProcessEnv = {}): { code: number | null; lines: string[]; stderr: string } {
    const args = name === 'codemie-mcp-proxy' ? ['https://example.invalid/mcp'] : [];
    const res = spawnSync(process.execPath, [join(globalDir, BIN_MAP[name]), ...args], {
      env: { ...process.env, HOME: home, USERPROFILE: home, CODEMIE_HOME: join(home, '.codemie'), NODE_ENV: 'test', ...env },
      encoding: 'utf-8',
      timeout: 25_000,
    });
    return { code: res.status, lines: res.stdout.trim().split('\n').filter(Boolean), stderr: res.stderr };
  }

  const damage = (file: string): void => rmSync(join(pkgRoot, 'dist', file));

  describe.each(AGENT_NAMES)('%s', name => {
    it('runs from the version folder when nothing is missing', () => {
      expect(run(name)).toMatchObject({ code: 0, lines: ['VERSION ran'] });
    });

    // registry.js is loaded after AgentCLI.js has already evaluated.
    it.each(['agents/core/AgentCLI.js', 'agents/registry.js'])('runs the global copy when %s is missing', file => {
      damage(file);

      expect(run(name)).toMatchObject({ code: 0, lines: ['GLOBAL ran'] });
    });

    it.each(['ERR_MODULE_NOT_FOUND', 'EACCES'])('never runs twice when the started command fails with %s', code => {
      const res = run(name, { FAIL_CODE: code });

      expect(res.lines).toEqual(['VERSION ran']);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain('late failure');
    });
  });

  it('codemie-claude runs the global copy when its launcher file is missing', () => {
    rmSync(join(pkgRoot, 'bin', 'claude-profile-stream.js'));

    expect(run('codemie-claude')).toMatchObject({ code: 0, lines: ['GLOBAL ran'] });
  });

  it.each([
    ['codemie-mcp-proxy', 'mcp/stdio-http-bridge.js'],
    ['proxy-daemon', 'bin/proxy-daemon.js'],
    ['proxy-daemon', 'utils/cli-updater.js'],
  ])('%s runs the global copy when %s is missing', (name, file) => {
    expect(run(name)).toMatchObject({ code: 0, lines: ['VERSION ran'] });
    damage(file);

    const res = run(name);
    expect(res).toMatchObject({ code: 0, lines: ['GLOBAL ran'] });
    expect(res.stderr).not.toContain('Fatal');
    expect(res.stderr).not.toContain('Failed to load');
  });

  it('proxy-daemon reports a failure of the started daemon and does not run twice', () => {
    writeFileSync(
      join(pkgRoot, 'dist', 'bin', 'proxy-daemon.js'),
      `import '../utils/cli-updater.js';\nconsole.log('VERSION ran');\nthrow Object.assign(new Error('late failure'), { code: 'EACCES' });\n`,
    );

    const res = run('proxy-daemon');
    expect(res).toMatchObject({ code: 1, lines: ['VERSION ran'] });
    expect(res.stderr).toContain('[proxy-daemon] Fatal: late failure');
  });

  it('proxy-daemon is marked as started by the real install-identity module, so a later failure does not run twice', () => {
    const source = readFileSync(join(REPO_ROOT, 'src', 'utils', 'install-identity.ts'), 'utf-8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    writeFileSync(join(pkgRoot, 'dist', 'utils', 'install-identity.js'), outputText);
    writeFileSync(
      join(pkgRoot, 'dist', 'bin', 'proxy-daemon.js'),
      `import '../utils/install-identity.js';\nconsole.log('VERSION ran');\nthrow Object.assign(new Error('late failure'), { code: 'EACCES' });\n`,
    );

    expect(run('proxy-daemon')).toMatchObject({ code: 1, lines: ['VERSION ran'] });
  });

  describe('codemie', () => {
    it('leaves the relaunch marker and one output handler to the global copy', () => {
      writeFileSync(
        join(globalDir, 'dist', 'utils', 'cli-updater.js'),
        `export const checkAndPromptForUpdate = async () => { console.log('GLOBAL checked'); };\n` +
          `console.log('handlers ' + process.stdout.listenerCount('error'));\n`,
      );
      const production = { NODE_ENV: 'production', VITEST: '' };
      const handlers = (lines: string[]): string | undefined => lines.find(line => line.startsWith('handlers'));
      damage('utils/cli-updater.js');

      const checked = run('codemie', production);
      expect(checked.lines).toContain('GLOBAL checked');
      const relaunched = run('codemie', { ...production, CODEMIE_UPDATE_RELAUNCHED: '1' });
      expect(relaunched.lines).toContain('GLOBAL ran');
      expect(relaunched.lines).not.toContain('GLOBAL checked');

      rmSync(join(home, '.codemie', 'versions', 'active.json'));
      expect(handlers(checked.lines)).toBe(handlers(run('codemie', production).lines));
    });

    it('runs from the version folder when nothing is missing', () => {
      expect(run('codemie')).toMatchObject({ code: 0, lines: ['VERSION migrated', 'VERSION ran'] });
    });

    it.each([
      'cli/index.js',
      'cli/program.js',
      'cli/first-time.js',
      'cli/commands/shared/analytics-collection/local-notice.js',
      'utils/system-proxy-dispatcher.js',
      'utils/logger.js',
      'migrations/index.js',
      'utils/cli-updater.js',
    ])('runs the global copy before any start-up work when %s is missing', file => {
      damage(file);

      const res = run('codemie');
      expect(res).toMatchObject({ code: 0, lines: ['GLOBAL migrated', 'GLOBAL ran'] });
      expect(res.stderr).not.toContain('Error:');
    });

    it.skipIf(process.platform === 'win32')('runs the global copy when dist/cli/index.js cannot be read', () => {
      chmodSync(join(pkgRoot, 'dist', 'cli', 'index.js'), 0o000);

      expect(run('codemie')).toMatchObject({ code: 0, lines: ['GLOBAL migrated', 'GLOBAL ran'] });
    });

    it('prints one line when the global copy itself cannot load', () => {
      rmSync(join(home, '.codemie', 'versions', 'active.json'));
      rmSync(join(globalDir, 'dist', 'cli', 'program.js'));
      const res = run('codemie');

      expect(res.code).toBe(1);
      expect(res.lines).toEqual([]);
      expect(res.stderr).toMatch(/^Error: Cannot find module .*program\.js/m);
      expect(res.stderr).not.toMatch(/^\s+at /m);
    });

    // bin/codemie.js loads these ahead of dist/cli/index.js, which runs the program on import.
    it('loads every static import of the CLI entry up front', () => {
      const entry = readFileSync(join(REPO_ROOT, 'src', 'cli', 'index.ts'), 'utf-8');
      const launcher = readFileSync(join(REPO_ROOT, 'bin', 'codemie.js'), 'utf-8');
      const local = [...entry.matchAll(/^import\s[^;]*?['"](\.[^'"]+)['"];/gm)].map(match => join('dist', 'cli', match[1]).split('\\').join('/'));

      expect(local.length).toBeGreaterThan(0);
      for (const file of local) expect(launcher).toContain(`import('../${file}')`);
    });
  });
});
