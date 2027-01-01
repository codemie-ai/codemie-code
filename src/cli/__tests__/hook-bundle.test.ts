/**
 * `codemie hook` runs from a bundle (dist/cli/hook.bundle.mjs and the chunks next to it): a hook starts on every agent
 * tool call, and the ~700 files of its unbundled module graph cost seconds to open on a slow file system. The bundle
 * loads only what the hook path needs (code behind a dynamic import() is a chunk read when that import runs), so a hook
 * parses a few hundred kilobytes, not the 10 MB a single-file bundle of everything costs. It must behave exactly like the
 * unbundled entry, and the launchers must use it when it exists.
 * @group unit
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtinModules } from 'node:module';
import * as nodeModule from 'node:module';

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

  /**
   * The files `file` imports statically: the import statements esbuild hoists to the top of the file (after the banner's
   * `require`), which is where a file's real imports are (a bundled package can quote `import ... from 'x'` in a string below).
   */
  function staticImportsOf(file: string): string[] {
    const source = readFileSync(file, 'utf-8');
    const statement = /\s*(?:import\s*(?:[^'";]*?from)?\s*["']([^"']+)["'];?|const require = __codemieCreateRequire\(import\.meta\.url\);)/y;
    const specifiers: string[] = [];
    for (let match = statement.exec(source); match; match = statement.exec(source)) if (match[1]) specifiers.push(match[1]);
    return specifiers;
  }

  it('imports no file of the package but its own chunks (and Node\'s built-ins)', () => {
    expect(existsSync(bundle)).toBe(true);
    const chunks = readdirSync(join(dist, 'cli')).filter(name => /^hook\.chunk-.+\.mjs$/.test(name));
    expect(chunks.length).toBeGreaterThan(0);
    for (const file of [bundle, ...chunks.map(name => join(dist, 'cli', name))]) {
      const statics = staticImportsOf(file);
      // Only Node's built-ins and the bundle's own chunks stay outside a file (the native addon keytar is a lazy import, left to node_modules).
      const foreign = statics.filter(s => !builtinModules.includes(s.replace(/^node:/, '')) && !/^\.\/hook\.chunk-[\w-]+\.mjs$/.test(s));
      expect(foreign, file).toEqual([]);
      // Every chunk it names exists (a dynamic import() of a chunk included).
      const named = [...statics, ...[...readFileSync(file, 'utf-8').matchAll(/\bimport\("(\.\/hook\.chunk-[\w-]+\.mjs)"\)/g)].map(m => m[1])];
      for (const specifier of named.filter(s => s.startsWith('./hook.chunk-'))) expect(existsSync(join(dist, 'cli', specifier)), specifier).toBe(true);
    }
  });

  it('keeps what a hook loads when it starts within a size budget, and leaves the agent and provider plugin code to chunks it does not load', () => {
    // The files loaded before the entry's first line runs: the entry and the chunks it imports statically, transitively.
    const loaded = new Set<string>();
    const queue = [bundle];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (loaded.has(file)) continue;
      loaded.add(file);
      for (const specifier of staticImportsOf(file)) if (specifier.startsWith('./hook.chunk-')) queue.push(join(dist, 'cli', specifier));
    }
    const bytes = [...loaded].reduce((total, file) => total + statSync(file).size, 0);
    // About 270 KB (35 files) today; the 10 MB single-file bundle this replaced cost more on a slow CPU than the 700 files it replaced.
    expect(bytes, `${loaded.size} files loaded at start`).toBeLessThanOrEqual(600 * 1024);
    expect(loaded.size).toBeLessThanOrEqual(60);
    const text = [...loaded].map(file => readFileSync(file, 'utf-8')).join('\n');
    for (const heavy of ['class AgentRegistry', 'new ClaudePlugin', 'SSOModelProxy', 'client-bedrock', 'llhttp', 'class CodeMieProxy', 'AgentCLI']) {
      expect(text, heavy).not.toContain(heavy);
    }
  });

  it('keeps each source file\'s own location, so the scripts and assets it finds next to it resolve as unbundled', () => {
    const source = readFileSync(bundle, 'utf-8');
    const text = readdirSync(join(dist, 'cli')).filter(name => /^hook\.(bundle|chunk-.+)\.mjs$/.test(name)).map(name => readFileSync(join(dist, 'cli', name), 'utf-8')).join('\n');
    expect(source + text).toContain('new URL("../providers/plugins/sso/sso.detached-login.js",import.meta.url)');
    expect(text).toContain('new URL("commands/proxy/daemon-process.js",import.meta.url)');
  });

  it('is what bin/codemie.js and dist/cli/index.js run for `hook`, with the unbundled entry as fallback', () => {
    const bin = readFileSync(join(root, 'bin/codemie.js'), 'utf-8');
    expect(bin).toContain("process.argv[2] === 'hook'");
    expect(bin).toContain('dist/cli/hook.bundle.mjs');
    expect(bin).toContain("import('./codemie-startup.js')");
    expect(bin).toContain('enableHookCompileCache');
    const index = readFileSync(join(root, 'src/cli/index.ts'), 'utf-8');
    expect(index).toContain("'./hook.bundle.mjs'");
    expect(index).toContain("'./hook-entry.js'");
  });
});

/** A copy of bin/ and dist/cli/ (without the bundle or its chunks) over symlinked sibling dist/ dirs, so Node resolves `import.meta.url` inside `pkg/dist/cli` and genuinely takes the unbundled path. */
function packageWithoutBundle(work: string): string {
  const pkg = join(work, 'pkg');
  mkdirSync(join(pkg, 'dist/cli'), { recursive: true });
  cpSync(join(root, 'bin'), join(pkg, 'bin'), { recursive: true });
  cpSync(join(root, 'package.json'), join(pkg, 'package.json'));
  symlinkSync(join(root, 'node_modules'), join(pkg, 'node_modules'));
  for (const name of readdirSync(dist)) if (name !== 'cli') symlinkSync(join(dist, name), join(pkg, 'dist', name));
  for (const name of readdirSync(join(dist, 'cli'))) {
    if (name === 'hook.bundle.mjs' || /^hook\.chunk-.+\.mjs$/.test(name)) continue;
    cpSync(join(dist, 'cli', name), join(pkg, 'dist/cli', name), { recursive: true });
  }
  return pkg;
}

describe.skipIf(!built)('the hook bundle behaves like the unbundled entry', () => {
  const work = mkdtempSync(join(tmpdir(), 'hook-bundle-'));
  const packageDir = packageWithoutBundle(work);
  afterAll(() => {
    rmSync(work, { recursive: true, force: true });
  });
  // UserPromptSubmit is left out: without credentials it starts a real browser sign-in, which a test must not do.
  const events = ['PreToolUse', 'PostToolUse', 'Stop', 'SessionStart', 'SessionEnd'];

  /** Runs one hook in a fresh home; returns what it printed, its exit code and what it left behind (logs without their time stamps). */
  function run(binDir: string, event: string, args: string[] = ['--agent', 'claude-code-otlp'], extraEnv: Record<string, string> = {}) {
    const home = mkdtempSync(join(work, 'home-'));
    const payload = JSON.stringify({ hook_event_name: event, session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' }, prompt: 'hi', cwd: home });
    const result = spawnSync(process.execPath, [join(binDir, 'bin/codemie.js'), 'hook', ...args], {
      input: payload,
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, CODEMIE_HOME: join(home, '.codemie'), ...extraEnv },
      encoding: 'utf-8',
    });
    // The bundle's compile cache (binary, and the unbundled path has none) is the one thing the two may leave differently.
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => (e.isDirectory() ? (e.name === 'cache' ? [] : files(join(dir, e.name))) : [join(dir, e.name)]));
    const left = Object.fromEntries(
      files(home).map(f => [relative(home, f), readFileSync(f, 'utf-8').replaceAll(home, '<home>').replaceAll(home.replaceAll('\\', '\\\\'), '<home>').replace(/^\[[^\]]+\]/gm, '[time]').replace(/\d{4}-\d\d-\d\d(T[\d:.]+Z)?/g, '<time>').replace(/\(\d+ms\)/g, '(<n>ms)')]),
    );
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, left };
  }

  it.each(events)('%s: same exit code, stdout, stderr and files', event => {
    const bundled = run(root, event);
    const unbundled = run(packageDir, event);
    expect(bundled.status).toBe(0);
    expect(bundled).toEqual(unbundled);
  });

  it.each([
    ['not a CodeMie session (no agent, no session env)', {}],
    ['another agent\'s per-agent pipeline (the module the OTLP path never loads)', { CODEMIE_AGENT: 'claude', CODEMIE_SESSION_ID: '00000000-0000-4000-8000-000000000001' }],
  ])('%s: same exit code, stdout, stderr and files', (_name, env) => {
    for (const event of ['PreToolUse', 'SessionStart', 'SessionEnd']) {
      const bundled = run(root, event, [], env);
      const unbundled = run(packageDir, event, [], env);
      expect(bundled).toEqual(unbundled);
    }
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

  // module.registerHooks (Node 22.15+) is how the test sees every loaded module.
  it.skipIf(typeof (nodeModule as { registerHooks?: unknown }).registerHooks !== 'function')('loads the bundle alone: no module of the package is loaded', () => {
    const home = mkdtempSync(join(work, 'home-'));
    const preload = join(work, 'count.mjs');
    writeFileSync(preload, `import { registerHooks } from 'node:module';
const urls = new Set();
registerHooks({ load(url, context, next) { urls.add(url); return next(url, context); } });
process.on('exit', () => process.stderr.write('MODULES ' + JSON.stringify([...urls])));
`);
    // A launch with a session proxy (the intake address and key in the env): the hook sends to it directly and reads no daemon state, so no daemon starts.
    const result = spawnSync(process.execPath, ['--import', preload, join(root, 'bin/codemie.js'), 'hook', '--agent', 'claude-code-otlp'], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's1', cwd: home }),
      env: {
        PATH: process.env.PATH,
        HOME: home,
        CODEMIE_HOME: join(home, '.codemie'),
        CODEMIE_SESSION_ANALYTICS_URL: 'http://127.0.0.1:9',
        CODEMIE_SESSION_ANALYTICS_KEY: 'k',
        CODEMIE_SESSION_ANALYTICS_HOOKS: 'claude-code-otlp',
      },
      encoding: 'utf-8',
    });
    const urls = JSON.parse(result.stderr.slice(result.stderr.indexOf('MODULES ') + 8)) as string[];
    const own = urls.filter(u => u.startsWith('file:') && !u.includes('/node_modules/') && !u.endsWith('/count.mjs'));
    const names = own.map(u => relative(root, fileURLToPath(u)).split(sep).join('/'));
    // The launcher, the compile-cache switch, the bundle's entry and the chunks it needs; no module of the unbundled graph.
    expect(names.filter(name => !/^dist\/cli\/hook\.chunk-[\w-]+\.mjs$/.test(name))).toEqual(['bin/codemie.js', 'bin/relaunch.js', 'dist/cli/hook-compile-cache.js', 'dist/cli/hook.bundle.mjs']);
    // What one PreToolUse loads, in total, is far below the 10 MB the single-file bundle parsed.
    const loadedBytes = names.reduce((total, name) => total + statSync(join(root, name)).size, 0);
    expect(loadedBytes, `${names.length} files`).toBeLessThanOrEqual(1500 * 1024);
    expect(names.filter(name => /hook\.chunk-/.test(name)).map(name => readFileSync(join(root, name), 'utf-8')).join('\n')).not.toContain('class AgentRegistry');
  });

  it.skipIf(typeof (nodeModule as { registerHooks?: unknown }).registerHooks !== 'function')('the unbundled copy runs hook-entry.js and does not load hook.bundle.mjs', () => {
    const home = mkdtempSync(join(work, 'home-'));
    const preload = join(work, 'count-unbundled.mjs');
    writeFileSync(preload, `import { registerHooks } from 'node:module';
const urls = new Set();
registerHooks({ load(url, context, next) { urls.add(url); return next(url, context); } });
process.on('exit', () => process.stderr.write('MODULES ' + JSON.stringify([...urls])));
`);
    const result = spawnSync(process.execPath, ['--import', preload, join(packageDir, 'bin/codemie.js'), 'hook', '--agent', 'claude-code-otlp'], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's1', cwd: home }),
      env: {
        PATH: process.env.PATH,
        HOME: home,
        CODEMIE_HOME: join(home, '.codemie'),
        CODEMIE_SESSION_ANALYTICS_URL: 'http://127.0.0.1:9',
        CODEMIE_SESSION_ANALYTICS_KEY: 'k',
        CODEMIE_SESSION_ANALYTICS_HOOKS: 'claude-code-otlp',
      },
      encoding: 'utf-8',
    });
    expect(result.status).toBe(0);
    const urls = JSON.parse(result.stderr.slice(result.stderr.indexOf('MODULES ') + 8)) as string[];
    const paths = urls.filter(u => u.startsWith('file:')).map(u => fileURLToPath(u).split(sep).join('/'));
    expect(paths.some(p => p.endsWith('/dist/cli/hook.bundle.mjs'))).toBe(false);
    expect(paths.some(p => /\/dist\/cli\/hook\.chunk-/.test(p))).toBe(false);
    expect(paths.some(p => p.endsWith('/dist/cli/hook-entry.js'))).toBe(true);
  });
});
