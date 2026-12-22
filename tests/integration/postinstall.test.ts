/**
 * postinstall.mjs and the active-version pointer (EPMCDME-19526).
 *
 * A hand `npm install -g` must win over any versioned install, so the global branch deletes
 * `<CODEMIE_HOME>/versions/active.json`. The installer's own `npm install --prefix` run
 * (CODEMIE_VERSIONED_INSTALL=1, not global) must keep the pointer and skip the Orca and PATH steps.
 *
 * Isolation: the script is copied into a temporary package folder with a stub Orca module, and runs with
 * HOME, CODEMIE_HOME and a stub `npm` on PATH that all live in temporary folders.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT_SOURCE = join(REPO_ROOT, 'scripts', 'postinstall.mjs');

describe('scripts/postinstall.mjs pointer handling', () => {
  let root: string;
  let script: string;
  let home: string;
  let codemieHome: string;
  let pointerFile: string;
  let orcaMarker: string;
  let binDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'codemie-postinstall-'));
    const pkg = join(root, 'pkg');
    home = join(root, 'home');
    codemieHome = join(root, 'codemie-home');
    binDir = join(root, 'stub-bin');
    orcaMarker = join(root, 'orca-called');
    pointerFile = join(codemieHome, 'versions', 'active.json');

    mkdirSync(join(pkg, 'scripts'), { recursive: true });
    mkdirSync(join(pkg, 'dist', 'utils', 'orca-plugin'), { recursive: true });
    mkdirSync(join(codemieHome, 'versions'), { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ type: 'module' }));
    script = join(pkg, 'scripts', 'postinstall.mjs');
    copyFileSync(SCRIPT_SOURCE, script);
    writeFileSync(
      join(pkg, 'dist', 'utils', 'orca-plugin', 'offer.js'),
      `import { writeFileSync } from 'node:fs';\nexport async function syncAfterInstall() { writeFileSync(${JSON.stringify(orcaMarker)}, 'called'); }\n`
    );

    // `npm config get prefix` answers with a folder that is not on PATH, so the PATH step would write the rc file.
    const npmStub = join(binDir, 'npm');
    writeFileSync(npmStub, `#!/bin/sh\necho ${JSON.stringify(join(root, 'npm-prefix'))}\n`);
    chmodSync(npmStub, 0o755);

    writeFileSync(
      pointerFile,
      JSON.stringify({ schema: 1, version: '1.2.3', globalDir: join(root, 'global'), installedOver: '1.0.0' })
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function runPostinstall(extraEnv: Record<string, string>): void {
    const result = spawnSync(process.execPath, [script], {
      env: {
        PATH: `${binDir}:/usr/bin:/bin`,
        HOME: home,
        USERPROFILE: home,
        SHELL: '/bin/zsh',
        CODEMIE_HOME: codemieHome,
        ...extraEnv,
      },
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
  }

  it('deletes the pointer on a global install', () => {
    runPostinstall({ npm_config_global: 'true' });
    expect(existsSync(pointerFile)).toBe(false);
  });

  it('deletes the pointer when the global location flag is set', () => {
    runPostinstall({ npm_config_location: 'global' });
    expect(existsSync(pointerFile)).toBe(false);
  });

  it('deletes the pointer even when the installed version equals installedOver', () => {
    writeFileSync(
      pointerFile,
      JSON.stringify({ schema: 1, version: '1.2.3', globalDir: join(root, 'global'), installedOver: '1.1.0' })
    );
    runPostinstall({ npm_config_global: 'true', npm_package_version: '1.1.0' });
    expect(existsSync(pointerFile)).toBe(false);
  });

  it('does not fail a global install when there is no pointer', () => {
    rmSync(pointerFile);
    runPostinstall({ npm_config_global: 'true' });
    expect(existsSync(pointerFile)).toBe(false);
  });

  it('keeps the pointer, the shell rc and Orca untouched in the versioned installer run', () => {
    runPostinstall({ CODEMIE_VERSIONED_INSTALL: '1' });
    expect(existsSync(pointerFile)).toBe(true);
    expect(existsSync(join(home, '.zshrc'))).toBe(false);
    expect(existsSync(orcaMarker)).toBe(false);
  });

  it('still runs the Orca sync on a plain global install', () => {
    runPostinstall({ npm_config_global: 'true' });
    expect(existsSync(orcaMarker)).toBe(true);
  });

  // The npm stub is a shell script, and the step edits a POSIX shell's rc file
  it.skipIf(process.platform === 'win32')('still runs the PATH step on a plain global install', () => {
    runPostinstall({ npm_config_global: 'true' });
    expect(existsSync(join(home, '.zshrc'))).toBe(true);
  });
});
