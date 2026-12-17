/**
 * Dist contract of the codemie-budget Orca plugin: every `dist/` module and export it imports must exist.
 * The module list is parsed from the plugin sources, never written by hand.
 * @group unit
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const pluginSrc = join(root, 'orca-plugin/codemie-budget/src');
const pluginFiles = ['otlp.mjs', 'profiles.mjs'];
const spreadExports = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'plugin-exports.json'), 'utf8')) as Record<string, string[] | string>;

interface DistUse {
  file: string;
  path: string;
  optional: boolean;
  /** Names the plugin reads from the module; null when it spreads the module on, so they must be listed. */
  names: string[] | null;
}

interface Verdict {
  failures: string[];
  warnings: string[];
}

/** Text between the bracket at `open` and its match, skipping string literals. */
function balanced(text: string, open: number): { inner: string; end: number } {
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const stack: string[] = [];
  let quote = '';
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
    } else if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    else if (pairs[ch]) stack.push(pairs[ch]);
    else if (stack.length && ch === stack[stack.length - 1]) {
      stack.pop();
      if (!stack.length) return { inner: text.slice(open + 1, i), end: i };
    }
  }
  throw new Error(`Unbalanced bracket at offset ${open}`);
}

function splitTop(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    if ('([{'.includes(text[i])) depth++;
    else if (')]}'.includes(text[i])) depth--;
    else if (text[i] === ',' && depth === 0) {
      parts.push(text.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(text.slice(from));
  return parts.map((part) => part.trim()).filter(Boolean);
}

function unique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

/** The `importDist(...)` / `optional(...)` modules of one plugin file and the names the plugin reads from each. */
function parseFile(file: string): DistUse[] {
  const text = readFileSync(join(pluginSrc, file), 'utf8');
  const start = text.indexOf('loadFromCodeMie(');
  if (start < 0) throw new Error(`${file}: no loadFromCodeMie call`);
  const body = balanced(text, start + 'loadFromCodeMie'.length).inner;
  // Code with string literals blanked, so a path like 'utils/config.js' is not read as a member access.
  const blank = (source: string): string => source.replace(/'[^'\n]*'|"[^"\n]*"/g, "''");
  const code = blank(body);
  const uses: DistUse[] = [];
  for (const statement of body.matchAll(/const\s*\[/g)) {
    const patternOpen = statement.index + statement[0].length - 1;
    const pattern = balanced(body, patternOpen);
    const call = /^\s*=\s*await\s+Promise\.all\(\[/.exec(body.slice(pattern.end + 1));
    if (!call) continue;
    const calls = balanced(body, pattern.end + 1 + call[0].length - 1);
    const after = body.slice(calls.end);
    const slots = splitTop(pattern.inner);
    const sources = splitTop(calls.inner);
    expect(slots.length, `${file}: pattern and Promise.all differ in length`).toBe(sources.length);
    slots.forEach((slot, i) => {
      const source = /^(importDist|optional)\(\s*'([^']+)'\s*\)/.exec(sources[i]);
      if (!source) return;
      const base = { file, path: source[2], optional: source[1] === 'optional' };
      if (slot.startsWith('{')) {
        const names = splitTop(slot.slice(1, -1)).map((entry) => entry.split(':')[0].trim());
        uses.push({ ...base, names });
        return;
      }
      if (new RegExp(`\\.\\.\\.${slot}\\b`).test(body)) {
        uses.push({ ...base, names: null });
        return;
      }
      const members = [...code.matchAll(new RegExp(`(?<![\\w.])${slot}\\.(\\w+)`, 'g'))].map((m) => m[1]);
      // A module handed on whole (`return { auth }`) is read as `client.auth.<name>` elsewhere in the file;
      // `client` is the plugin's name for the loaded bundle.
      if (new RegExp(`[{,]\\s*${slot}\\s*[,}]`).test(blank(after))) {
        members.push(...[...blank(text).matchAll(new RegExp(`\\bclient\\.${slot}\\.(\\w+)`, 'g'))].map((m) => m[1]));
      }
      uses.push({ ...base, names: unique(members) });
    });
  }
  return uses;
}

function parsePlugin(): DistUse[] {
  return pluginFiles.flatMap(parseFile);
}

/** Names the plugin reads off the `api` object, which carries the spread modules. */
function apiMembers(): string[] {
  const names = new Set<string>();
  for (const file of ['otlp.mjs', 'connectors.mjs', 'follow.mjs', 'reduction.mjs']) {
    for (const match of readFileSync(join(pluginSrc, file), 'utf8').matchAll(/(?<![\w.])api\.(\w+)/g)) names.add(match[1]);
  }
  return unique(names);
}

function requiredNames(use: DistUse, listed: Record<string, string[] | string>): string[] | null {
  if (use.names) return use.names;
  const entry = listed[use.path];
  return Array.isArray(entry) ? entry : null;
}

async function checkDist(distRoot: string, uses: DistUse[], listed: Record<string, string[] | string>): Promise<Verdict> {
  const verdict: Verdict = { failures: [], warnings: [] };
  for (const use of uses) {
    const report = (message: string): void => {
      (use.optional ? verdict.warnings : verdict.failures).push(`${use.file}: ${use.path}: ${message}`);
    };
    const names = requiredNames(use, listed);
    if (!names) {
      verdict.failures.push(`${use.file}: ${use.path}: spread on as a whole but has no entry in plugin-exports.json`);
      continue;
    }
    const target = join(distRoot, use.path);
    if (!existsSync(target)) {
      report('module is missing from dist');
      continue;
    }
    let loaded: Record<string, unknown>;
    try {
      loaded = (await import(pathToFileURL(target).href)) as Record<string, unknown>;
    } catch (error) {
      report(`module fails to import: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    for (const name of names) if (!(name in loaded)) report(`export "${name}" is missing`);
  }
  return verdict;
}

const distReady = existsSync(join(root, 'dist/utils/config.js'));
const needsDist = distReady ? describe : describe.skip;
if (!distReady) {
  console.warn('[orca-plugin dist contract] dist/ is not built: run `npm run build` to check the plugin against it.');
}

describe('orca plugin dist contract', () => {
  beforeAll(() => {
    process.env.CODEMIE_PACKAGE_ROOT = root;
  });

  if (!distReady && process.env.CI === 'true') {
    it('has a built dist/ in CI', () => {
      throw new Error('dist/ is not built: the plugin dist contract cannot be checked. Run `npm run build` before the tests.');
    });
  }

  it('parses every dist import of the plugin, optional ones included', () => {
    const uses = parsePlugin();
    expect(uses.length).toBeGreaterThanOrEqual(15);
    expect(uses.filter((use) => use.optional).map((use) => use.path)).toContain('utils/paths.js');
    expect(uses.find((use) => use.path === 'utils/config.js' && use.file === 'profiles.mjs')?.names).toEqual(['ConfigLoader']);
    expect(uses.find((use) => use.path === 'providers/plugins/sso/auth/index.js')?.names).toEqual(['authMaterial', 'resolveSSOAuthForUrl']);
  });

  it('lists every spread module in plugin-exports.json, and nothing else', () => {
    const uses = parsePlugin();
    const spread = unique(uses.filter((use) => use.names === null).map((use) => use.path));
    const listed = unique(Object.keys(spreadExports).filter((key) => !key.startsWith('_')));
    expect(listed).toEqual(spread);
  });

  it('lists every name the plugin reads off the spread api object', () => {
    const uses = parsePlugin();
    const covered = new Set(uses.flatMap((use) => requiredNames(use, spreadExports) ?? []));
    // Members the plugin assembles itself in loadAnalyticsApi rather than taking from a module.
    const own = ['run', 'cliVersion', 'ConfigLoader', 'readConnectionRecord', 'getCodemiePath', 'isClaudeCodeOtlpOnProtobuf'];
    const unlisted = apiMembers().filter((name) => !covered.has(name) && !own.includes(name));
    expect(unlisted).toEqual([]);
  });

  needsDist('against the built dist/', () => {
    it('finds every module and export the plugin imports', async () => {
      const verdict = await checkDist(join(root, 'dist'), parsePlugin(), spreadExports);
      for (const warning of verdict.warnings) console.warn(`[orca-plugin dist contract] optional: ${warning}`);
      expect(verdict.failures).toEqual([]);
    });
  });

  describe('checker against a fake dist', () => {
    let fake = '';
    const dropped = 'cli/commands/setup.js';
    const trimmed = 'providers/core/codemie-auth-helpers.js';

    beforeAll(async () => {
      fake = await mkdtemp(join(tmpdir(), 'codemie-fake-dist-'));
      await writeFile(join(fake, 'package.json'), '{"type":"module"}');
      for (const use of parsePlugin()) {
        const file = join(fake, use.path);
        await mkdir(dirname(file), { recursive: true });
        const names = (requiredNames(use, spreadExports) ?? []).filter((name) => !(use.path === trimmed && name === 'ensureApiBase'));
        await writeFile(file, names.map((name) => `export const ${name} = 1;`).join('\n') || 'export {};');
      }
      await unlink(join(fake, dropped));
    });

    afterAll(async () => {
      await rm(fake, { recursive: true, force: true });
    });

    it('reports the missing module and the missing export as failures', async () => {
      const verdict = await checkDist(fake, parsePlugin(), spreadExports);
      expect(verdict.failures).toHaveLength(2);
      expect(verdict.failures).toContainEqual(expect.stringContaining(`${dropped}: module is missing from dist`));
      expect(verdict.failures).toContainEqual(expect.stringContaining(`${trimmed}: export "ensureApiBase" is missing`));
    });

    it('only warns about a missing optional module', async () => {
      await unlink(join(fake, 'utils/paths.js'));
      const verdict = await checkDist(fake, parsePlugin(), spreadExports);
      expect(verdict.warnings).toEqual([expect.stringContaining('utils/paths.js: module is missing from dist')]);
      expect(verdict.failures).toHaveLength(2);
    });
  });
});
