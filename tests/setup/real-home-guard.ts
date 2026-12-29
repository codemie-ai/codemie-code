/**
 * Real-home guard of the unit project (globalSetup: runs once, in the main Vitest process, with the developer's real
 * environment).
 *
 * The unit project points every home-family variable at a temporary folder (`unitClientHomeEnv` in vitest.config.ts),
 * so a test that runs a real client writer lands there. That folder is made fresh when the config loads
 * (`unit-client-home.ts`); this guard removes it after the run. It also reads the client files a connect writes under
 * the real home before the run and again after it, and fails the run when one of them holds a path inside the
 * temporary folder or the working copy that it did not hold before: the trace a test leaves when it writes the real
 * configuration (a Copilot hook running this clone's `bin/codemie.js`, a VS Code hook location in a deleted temporary
 * folder), also when it replaces an older such path.
 *
 * A change without such a path (the developer's own VS Code or Claude Code saving its settings during the run) does
 * not fail it, so the files are not compared whole. Vitest only logs an error thrown by a global teardown, so the guard
 * sets the exit code itself.
 */
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { UNIT_CLIENT_HOME } from './unit-client-home.js';

/** The VS Code user folders (stable and Insiders) of the real home, as the VS Code connectors resolve them. */
function vsCodeUserDirs(home: string): string[] {
  const products = ['Code', 'Code - Insiders'];
  if (process.platform === 'darwin') return products.map((p) => join(home, 'Library', 'Application Support', p, 'User'));
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? join(home, 'AppData', 'Roaming');
    return products.map((p) => join(appData, p, 'User'));
  }
  const config = process.env.XDG_CONFIG_HOME ?? join(home, '.config');
  return products.map((p) => join(config, p, 'User'));
}

/** The client files a connect writes under the real home: Copilot CLI hooks, Claude Code, VS Code and Codex settings. */
function guardedFiles(): string[] {
  const home = homedir();
  const copilotHome = process.env.COPILOT_HOME ?? join(home, '.copilot');
  const claudeHome = process.env.CLAUDE_CONFIG_DIR ?? join(home, '.claude');
  const codexHome = process.env.CODEX_HOME ?? join(home, '.codex');
  return [
    join(copilotHome, 'hooks', 'codemie-copilot-cli-hooks.json'),
    join(claudeHome, 'settings.json'),
    ...vsCodeUserDirs(home).map((dir) => join(dir, 'settings.json')),
    join(codexHome, 'config.toml'),
  ];
}

/** Paths a test's write carries: the temporary folder (as given and resolved) and this working copy. */
function testMarkers(): string[] {
  const markers = new Set<string>([tmpdir(), process.cwd()]);
  try {
    markers.add(realpathSync(tmpdir()));
  } catch {
    // A temporary folder that cannot be resolved is matched as given
  }
  // JSON files carry Windows paths with escaped separators.
  for (const marker of [...markers]) markers.add(marker.replace(/\\/g, '\\\\'));
  return [...markers];
}

function read(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every distinct path in `text` that starts with one of the markers, up to a quote, a space, a comma or a semicolon. */
function testPaths(text: string | undefined, markers: readonly string[]): Set<string> {
  const paths = new Set<string>();
  if (!text) return paths;
  for (const marker of markers) {
    for (const match of text.matchAll(new RegExp(`${escapeRegExp(marker)}[^"'\\s,;]*`, 'g'))) paths.add(match[0]);
  }
  return paths;
}

let before = new Map<string, string | undefined>();

export function setup(): void {
  before = new Map(guardedFiles().map((path) => [path, read(path)]));
}

export function teardown(): void {
  const markers = testMarkers();
  const written: string[] = [];
  for (const [path, was] of before) {
    const now = read(path);
    if (now === was) continue;
    // A test path the file did not hold before, also one that replaced an older test path at the same place.
    const held = testPaths(was, markers);
    if ([...testPaths(now, markers)].some((testPath) => !held.has(testPath))) written.push(path);
  }
  if (existsSync(UNIT_CLIENT_HOME)) rmSync(UNIT_CLIENT_HOME, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (written.length > 0) {
    process.exitCode = 1;
    throw new Error(
      `A unit test wrote the real client configuration (a path in the temporary folder or this working copy appeared in it): ${written.join(', ')}. ` +
        'Stub the home-family variables of that test or mock the writer, then restore these files.'
    );
  }
}
