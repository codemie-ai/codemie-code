/**
 * `codemie hook` runs from one bundled file (dist/cli/hook.bundle.mjs): a hook starts on every agent tool call, and the
 * ~700 files of its unbundled module graph cost seconds to open on a slow file system. The bundle must behave exactly
 * like the unbundled entry, and the launchers must use it when it exists.
 * @group unit
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtinModules } from 'node:module';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const dist = join(root, 'dist');
const bundle = join(dist, 'cli/hook.bundle.mjs');
const built = existsSync(join(dist, 'cli/hook-entry.js'));

describe('the hook bundle build', () => {
  beforeAll(() => {
    execFileSync(process.execPath, [join(root, 'scripts/bundle-hook.mjs')], { cwd: root, stdio: 'pipe' });
  });

  it('is wired into the package build, which `npm pack` runs through prepack', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf-8')) as { scripts: Record<string, string>; files: string[] };
    expect(pkg.scripts.build).toContain('npm run bundle-hook');
    expect(pkg.scripts.prepack).toBe('npm run build');
    expect(pkg.files).toContain('dist');
  });

  it('writes one file that imports no file of the package', () => {
    expect(existsSync(bundle)).toBe(true);
    // The imports esbuild hoists sit before the first module of the bundle (text further down can quote an import in a template).
    const source = readFileSync(bundle, 'utf-8').split(/^\/\/ (?:src|node_modules)\//m)[0];
    // Only Node's built-ins stay outside the bundle (the native addon keytar is a lazy import, left to node_modules).
    const specifiers = [...source.matchAll(/^import\s[^'"]*?from\s*['"]([^'"]+)['"]|^import\s*['"]([^'"]+)['"]/gm)].map(m => m[1] ?? m[2]);
    expect(specifiers.filter(s => !builtinModules.includes(s.replace(/^node:/, '')))).toEqual([]);
  });

  it('keeps each source file\'s own location, so the scripts and assets it finds next to it resolve as unbundled', () => {
    const source = readFileSync(bundle, 'utf-8');
    expect(source).toContain('new URL("../providers/plugins/sso/sso.detached-login.js", import.meta.url)');
    expect(source).toContain('new URL("commands/proxy/daemon-process.js", import.meta.url)');
  });

  it('is what bin/codemie.js and dist/cli/index.js run for `hook`, with the unbundled entry as fallback', () => {
    const bin = readFileSync(join(root, 'bin/codemie.js'), 'utf-8');
    expect(bin).toContain("process.argv[2] === 'hook'");
    expect(bin).toContain('dist/cli/hook.bundle.mjs');
    expect(bin).toContain("import('./codemie-startup.js')");
    const index = readFileSync(join(root, 'src/cli/index.ts'), 'utf-8');
    expect(index).toContain("'./hook.bundle.mjs'");
    expect(index).toContain("'./hook-entry.js'");
  });
});

/** A copy of bin/ over a dist/ that has no bundle (links to the real files), so `bin/codemie.js hook` takes the unbundled path. */
function packageWithoutBundle(work: string): string {
  const pkg = join(work, 'pkg');
  mkdirSync(join(pkg, 'dist/cli'), { recursive: true });
  cpSync(join(root, 'bin'), join(pkg, 'bin'), { recursive: true });
  cpSync(join(root, 'package.json'), join(pkg, 'package.json'));
  symlinkSync(join(root, 'node_modules'), join(pkg, 'node_modules'));
  for (const name of readdirSync(dist)) if (name !== 'cli') symlinkSync(join(dist, name), join(pkg, 'dist', name));
  for (const name of readdirSync(join(dist, 'cli'))) if (name !== 'hook.bundle.mjs') symlinkSync(join(dist, 'cli', name), join(pkg, 'dist/cli', name));
  return pkg;
}

describe.skipIf(!built)('the hook bundle behaves like the unbundled entry', () => {
  const work = mkdtempSync(join(tmpdir(), 'hook-bundle-'));
  const packageDir = packageWithoutBundle(work);
  // UserPromptSubmit is left out: without credentials it starts a real browser sign-in, which a test must not do.
  const events = ['PreToolUse', 'PostToolUse', 'Stop', 'SessionStart', 'SessionEnd'];

  /** Runs one hook in a fresh home; returns what it printed, its exit code and what it left behind (logs without their time stamps). */
  function run(binDir: string, event: string, args: string[] = ['--agent', 'claude-code-otlp']) {
    const home = mkdtempSync(join(work, 'home-'));
    const payload = JSON.stringify({ hook_event_name: event, session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' }, prompt: 'hi', cwd: home });
    const result = spawnSync(process.execPath, [join(binDir, 'bin/codemie.js'), 'hook', ...args], {
      input: payload,
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, CODEMIE_HOME: join(home, '.codemie') },
      encoding: 'utf-8',
    });
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]));
    const left = Object.fromEntries(
      files(home).map(f => [relative(home, f), readFileSync(f, 'utf-8').replaceAll(home, '<home>').replace(/^\[[^\]]+\]/gm, '[time]').replace(/\d{4}-\d\d-\d\d(T[\d:.]+Z)?/g, '<time>')]),
    );
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, left };
  }

  it.each(events)('%s: same exit code, stdout, stderr and files', event => {
    const bundled = run(root, event);
    const unbundled = run(packageDir, event);
    expect(bundled.status).toBe(0);
    expect(bundled).toEqual(unbundled);
  });

  it('prints the same help and the same usage error', () => {
    for (const args of [['--help'], ['--no-such-option']]) {
      const bundled = run(root, 'PreToolUse', args);
      const unbundled = run(packageDir, 'PreToolUse', args);
      expect(bundled.stdout).toBe(unbundled.stdout);
      expect(bundled.stderr).toBe(unbundled.stderr);
      expect(bundled.status).toBe(unbundled.status);
    }
  });

  it('loads the bundle alone: no module of the package is loaded', () => {
    const home = mkdtempSync(join(work, 'home-'));
    const preload = join(work, 'count.mjs');
    writeFileSync(preload, `import { registerHooks } from 'node:module';
const urls = new Set();
registerHooks({ load(url, context, next) { urls.add(url); return next(url, context); } });
process.on('exit', () => process.stderr.write('MODULES ' + JSON.stringify([...urls])));
`);
    const result = spawnSync(process.execPath, ['--import', preload, join(root, 'bin/codemie.js'), 'hook', '--agent', 'claude-code-otlp'], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's1', cwd: home }),
      env: { PATH: process.env.PATH, HOME: home, CODEMIE_HOME: join(home, '.codemie') },
      encoding: 'utf-8',
    });
    const urls = JSON.parse(result.stderr.slice(result.stderr.indexOf('MODULES ') + 8)) as string[];
    const own = urls.filter(u => u.startsWith('file:') && !u.includes('/node_modules/') && !u.endsWith('/count.mjs'));
    expect(own.map(u => relative(root, fileURLToPath(u)))).toEqual(['bin/codemie.js', 'bin/relaunch.js', 'dist/cli/hook.bundle.mjs']);
    rmSync(work, { recursive: true, force: true });
  });
});
