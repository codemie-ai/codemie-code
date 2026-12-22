#!/usr/bin/env node
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, appendFileSync, chmodSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// npm strips execute bits on macOS when unpacking prebuilt binaries
if (process.platform === 'darwin') {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  for (const arch of ['darwin-arm64', 'darwin-x64']) {
    const helper = join(root, 'node_modules', 'node-pty', 'prebuilds', arch, 'spawn-helper');
    if (existsSync(helper)) {
      try { chmodSync(helper, 0o755); } catch (e) { console.warn(`[postinstall] chmod failed for ${helper}: ${e.message}`); }
    }
  }
}

function getNpmBinDir() {
  try {
    const prefix = execSync('npm config get prefix', { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] }).trim();
    return join(prefix, 'bin');
  } catch {
    return null;
  }
}

function getShellRcFile() {
  const shell = process.env.SHELL ?? '';
  const home = homedir();
  if (shell.includes('zsh')) return join(home, '.zshrc');
  if (shell.includes('bash')) {
    const bashProfile = join(home, '.bash_profile');
    return existsSync(bashProfile) ? bashProfile : join(home, '.bashrc');
  }
  return null;
}

function isInPath(dir) {
  return (process.env.PATH ?? '').split(':').includes(dir);
}

function alreadyInRcFile(rcFile, dir) {
  if (!existsSync(rcFile)) return false;
  return readFileSync(rcFile, 'utf8').includes(dir);
}

// Same rule as getCodemieHome() in src/utils/paths.ts (node: built-ins only, no dist or src import).
function codemieHome() {
  return process.env.CODEMIE_HOME ? process.env.CODEMIE_HOME : join(homedir(), '.codemie');
}

// A hand-installed global package wins over any versioned install: drop the active-version pointer.
// Never fails the install.
function dropActiveVersionPointer() {
  try {
    unlinkSync(join(codemieHome(), 'versions', 'active.json'));
  } catch {
    // No pointer, or it cannot be removed: nothing to do.
  }
}

const isGlobalInstall = process.env.npm_config_global === 'true' || process.env.npm_config_location === 'global';

// The installer's own `npm install --prefix` run (CODEMIE_VERSIONED_INSTALL=1) touches neither the pointer,
// the user's PATH setup nor the Orca plugin. A global install always wins, whatever else is set.
if (process.env.CODEMIE_VERSIONED_INSTALL === '1' && !isGlobalInstall) process.exit(0);

// Global installs include self-update. Local development installs must not
// change the user's registered plugin. Missing Orca never fails npm.
if (isGlobalInstall) {
  dropActiveVersionPointer();
  try {
    const { syncAfterInstall } = await import('../dist/utils/orca-plugin/offer.js');
    await syncAfterInstall();
  } catch {
    // The CLI installation can still complete when Orca is unavailable.
  }
}

const npmBin = getNpmBinDir();
if (!npmBin) process.exit(0);

if (isInPath(npmBin)) process.exit(0);

const rcFile = getShellRcFile();
if (!rcFile) {
  console.log(`\n⚠️  Add to PATH manually:\n   export PATH="${npmBin}:$PATH"\n`);
  process.exit(0);
}

if (alreadyInRcFile(rcFile, npmBin)) process.exit(0);

appendFileSync(rcFile, `\n# Added by @codemieai/code\nexport PATH="${npmBin}:$PATH"\n`);

console.log(`\n✓ Added ${npmBin} to PATH in ${rcFile}`);
console.log(`  Run: source ${rcFile}\n`);
