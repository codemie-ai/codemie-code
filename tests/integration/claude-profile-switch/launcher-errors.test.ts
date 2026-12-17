/**
 * codemie-claude top-level error handling: errors are formatted for the user and written to the log.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/launcher-errors.test.ts
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const BIN = join(REPO_ROOT, 'bin', 'codemie-claude.js');
const built = existsSync(join(REPO_ROOT, 'dist', 'utils', 'config.js'));
if (!built) console.warn('launcher-errors.test.ts skipped: run npm run build first');

describe.skipIf(!built || process.platform === 'win32')('codemie-claude launcher errors', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cms-err-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (bin: string, ...args: string[]) => spawnSync(process.execPath, [bin, ...args], {
    encoding: 'utf8',
    env: { ...process.env, CODEMIE_HOME: dir, CLAUDE_CONFIG_DIR: join(dir, 'claude'), CODEMIE_DEBUG: '' },
  });

  it('prints the formatted error and writes it to the log file', () => {
    const result = run(BIN, 'switch-profile');

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('❌ Usage: codemie-claude switch-profile <claude-session-uuid> <profile>');
    expect(result.stderr).toContain('System Information:');
    const logs = join(dir, 'logs');
    const logged = readdirSync(logs).map(file => readFileSync(join(logs, file), 'utf8')).join('');
    expect(logged).toContain('Failed to launch codemie-claude');
    expect(logged).toContain('Usage: codemie-claude switch-profile <claude-session-uuid> <profile>');
  });

  it('prints the plain error when dist/ cannot be imported', () => {
    // A copy of the bin with no dist/ next to it, and a launcher that throws a non-Error value.
    const binDir = join(dir, 'bin');
    mkdirSync(binDir);
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    writeFileSync(join(binDir, 'claude-profile-switch.js'),
      "export async function handleClaudeProfileSwitch() { throw 'launch exploded'; }\n");
    copyFileSync(BIN, join(binDir, 'codemie-claude.js'));

    const result = run(join(binDir, 'codemie-claude.js'));

    expect(result.status).toBe(1);
    expect(result.stderr.trim()).toBe('launch exploded');
  });
});
