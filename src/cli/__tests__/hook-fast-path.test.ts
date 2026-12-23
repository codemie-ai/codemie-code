/**
 * `codemie hook` runs through its own light entry: the hook process starts on every agent tool call, so it must not build
 * the whole command tree (about 35 command modules and their dependencies) just to run one command.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';

vi.mock('../commands/proxy/otlp-cold-start.js', () => ({ ensureOtlpProxy: vi.fn() }));

import { isHookInvocation } from '../hook-invocation.js';
import { createHookProgram } from '../hook-entry.js';
import { createProgram } from '../program.js';
import { AgentRegistry } from '@/agents/registry.js';

const srcRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Resolves a relative or `@/` import of a source file to the `.ts` file it names, or undefined (a package, a type-only miss). */
function resolveImport(from: string, specifier: string): string | undefined {
  const base = specifier.startsWith('@/') ? join(srcRoot, specifier.slice(2)) : specifier.startsWith('.') ? resolve(dirname(from), specifier) : undefined;
  if (!base) return undefined;
  const candidates = [base.replace(/\.js$/, '.ts'), join(base.replace(/\.js$/, ''), 'index.ts')];
  return candidates.find(existsSync);
}

const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s[^'";]*?from\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g;

/** Every source file reachable from `entry` through static imports: those load with the entry, a lazy `import()` runs only on its own path (type-only imports are included, a safe over-approximation). */
function reachableFrom(entry: string): Set<string> {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, 'utf-8');
    for (const match of source.matchAll(IMPORT_RE)) {
      const target = resolveImport(file, match[1] ?? match[2]);
      if (target) queue.push(target);
    }
  }
  return seen;
}

describe('isHookInvocation', () => {
  it.each([
    [['node', 'codemie', 'hook'], true],
    [['node', 'codemie', 'hook', '--agent', 'claude-code-otlp'], true],
    [['node', 'codemie'], false],
    [['node', 'codemie', 'sound'], false],
    [['node', 'codemie', 'list'], false],
    [['node', 'codemie', '--task', 'hook'], false],
    // `--task` anywhere hands the run to the built-in agent, as it does for every command
    [['node', 'codemie', 'hook', '--task', 'x'], false],
    [['node', 'codemie', 'analytics', 'hook'], false],
  ])('%j -> %s', (argv, expected) => {
    expect(isHookInvocation(argv)).toBe(expected);
  });
});

describe('the hook entry import graph', () => {
  const reached = reachableFrom(join(srcRoot, 'cli/hook-entry.ts'));
  const rel = [...reached].map(f => relative(srcRoot, f));

  it('does not reach the program or any other command the program registers', () => {
    expect(rel).not.toContain('cli/program.ts');
    const programSource = readFileSync(join(srcRoot, 'cli/program.ts'), 'utf-8');
    const registered = [...programSource.matchAll(/from '(\.\/commands\/[^']+)'/g)]
      .map(m => relative(srcRoot, resolveImport(join(srcRoot, 'cli/program.ts'), m[1])!))
      .filter(f => f !== 'cli/commands/hook.ts');
    expect(registered.length).toBeGreaterThan(30);
    expect(rel.filter(f => registered.includes(f))).toEqual([]);
  });

  it('does not rely on program.ts for the provider and framework registrations it imports for their side effects', () => {
    // Providers: the hook's own graph reaches providers/index.ts, which registers them when the command loads.
    expect(rel).toContain('providers/index.ts');
    // Frameworks: nothing the hook loads reads the framework registry, so its registrations are not needed. If a module
    // that does is added to the graph, import frameworks/plugins/index.js in hook-entry.ts.
    const readers = rel.filter(f => !f.startsWith('frameworks/') && /\bFrameworkRegistry\b/.test(readFileSync(join(srcRoot, f), 'utf-8')));
    expect(readers).toEqual([]);
  });
});

describe('the hook entry parses like the full program', () => {
  const originalStdin = Object.getOwnPropertyDescriptor(process, 'stdin');
  const originalExitCode = process.exitCode;
  const event = { hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: '/w/a' };

  beforeEach(() => {
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_URL', '');
    vi.stubEnv('CODEMIE_SESSION_ANALYTICS_KEY', '');
  });

  afterEach(() => {
    if (originalStdin) Object.defineProperty(process, 'stdin', originalStdin);
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  /** Runs `argv` and returns what the adapter was handed and the exit code. */
  async function run(parse: (argv: string[]) => Promise<unknown>, argv: string[]) {
    Object.defineProperty(process, 'stdin', { value: Readable.from([JSON.stringify(event)]), configurable: true });
    const processOtlpEvent = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(AgentRegistry, 'getAnalyticsAgent').mockReturnValue({ processOtlpEvent } as never);
    process.exitCode = undefined;
    await parse(argv);
    const [input, deps] = processOtlpEvent.mock.calls[0] as [string, Record<string, unknown>];
    return { input: JSON.parse(input), depKeys: Object.keys(deps).sort(), exitCode: process.exitCode };
  }

  it('hands a PreToolUse event to the adapter exactly as the full program does', async () => {
    const argv = ['node', 'codemie', 'hook', '--agent', 'claude-code-otlp'];
    const full = await run(a => createProgram().parseAsync(a), argv);
    const fast = await run(a => createHookProgram().parseAsync(a), argv);
    expect(fast).toEqual(full);
    expect(fast.input).toEqual(event);
  });

  it('shows the same help for the hook command', () => {
    const helpOf = (program: ReturnType<typeof createProgram>) => program.commands.find(c => c.name() === 'hook')!.helpInformation();
    expect(helpOf(createHookProgram())).toBe(helpOf(createProgram()));
  });
});
