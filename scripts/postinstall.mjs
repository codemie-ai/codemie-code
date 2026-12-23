#!/usr/bin/env node
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, appendFileSync, chmodSync, writeFileSync } from 'node:fs';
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

// The CLI updater installs into a work folder and runs this script again once the package is in its final
// place (src/utils/cli-install.ts). Everything below records the package path, so it has to wait for that.
// The file tells the updater that npm is allowed to run this script (no `ignore-scripts`).
if (process.env.CODEMIE_STAGED_INSTALL) {
  writeFileSync(process.env.CODEMIE_STAGED_INSTALL, '');
  process.exit(0);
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

// Global installs include self-update. Local development installs must not
// change the user's registered plugin. Missing Orca never fails npm.
if (process.env.npm_config_global === 'true' || process.env.npm_config_location === 'global') {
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
