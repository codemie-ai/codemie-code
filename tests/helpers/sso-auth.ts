import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stripNodeModulesBin, getCodemieTestUrl, getCodemieTestModel, getCodemieTestProject } from './test-env.js';

const SSO_PROFILE_NAME = 'sso-autotest';

function getCodemieConfigDir(): string {
  return join(homedir(), '.codemie');
}

/**
 * Write-temp-then-rename so a concurrent reader of this shared, real config file (another
 * `agent` project worker running setupSsoAutotestProfile()/teardownSsoAutotestProfile() in
 * parallel against the same ~/.codemie/codemie-cli.config.json — vitest's agent project
 * defaults to 2 workers) always sees either the complete old file or the complete new one,
 * never a truncated/partial write from writeFileSync's open-with-truncate step. It does not
 * serialize read-modify-write cycles; teardownSsoAutotestProfile() guards the one that matters.
 */
function writeConfigAtomic(configFilePath: string, config: unknown): void {
  const tmpPath = `${configFilePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(config, null, 2));
  renameSync(tmpPath, configFilePath);
}

function buildSsoProfile(): Record<string, unknown> {
  const ciCodemieUrl = getCodemieTestUrl();
  return {
    name: SSO_PROFILE_NAME,
    provider: 'ai-run-sso',
    authMethod: 'sso',
    codeMieUrl: ciCodemieUrl,
    baseUrl: `${ciCodemieUrl}/code-assistant-api`,
    apiKey: 'sso-authenticated',
    model: getCodemieTestModel(),
    timeout: 300,
    debug: false,
    ...withTestProject(),
  };
}

/**
 * `{ codeMieProject }` for a generated test profile, or `{}` when no project is
 * known — see getCodemieTestProject(). Spread into every SSO test profile.
 */
export function withTestProject(): { codeMieProject?: string } {
  const project = getCodemieTestProject();
  return project ? { codeMieProject: project } : {};
}

/**
 * Write a fresh SSO profile config to the given codemieHome directory.
 * Mirrors writeJwtProfile but for SSO auth — writes an sso-autotest profile
 * so subprocesses can authenticate via the OS keychain using codeMieUrl.
 */
export function writeSsoProfile(codemieHome: string): void {
  const config = {
    version: 2,
    activeProfile: SSO_PROFILE_NAME,
    profiles: { [SSO_PROFILE_NAME]: buildSsoProfile() },
    // An undefined workspace makes migration 007 treat this fresh home as a legacy config and move
    // the profile's CodeMie project out of it, reopening the interactive project picker.
    workspace: {},
  };
  mkdirSync(codemieHome, { recursive: true });
  writeFileSync(join(codemieHome, 'codemie-cli.config.json'), JSON.stringify(config, null, 2), 'utf-8');
}

/**
 * Strip CODEMIE_* vars from the process environment for SSO subprocess spawns.
 * Uses a denylist (vs jwtCleanEnv's allowlist) to preserve HOME, proxy settings,
 * and other vars that the OS keychain and network calls depend on.
 *
 * Also strips node_modules/.bin entries from PATH so locally-installed package
 * shims (e.g. @codemieai/codemie-opencode's `codemie` bin) don't shadow the
 * globally npm-linked `codemie` binary that provides the `hook` subcommand.
 */
export function ssoCleanEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('CODEMIE_') && !key.startsWith('CI_CODEMIE_')),
  ) as NodeJS.ProcessEnv;
  if (env.PATH) env.PATH = stripNodeModulesBin(env.PATH);
  return env;
}

/**
 * Upsert the sso-autotest profile into ~/.codemie/codemie-cli.config.json and
 * set it as the active profile. All existing profiles are preserved.
 *
 * Returns the previous activeProfile value for later restoration via
 * teardownSsoAutotestProfile().
 */
export function setupSsoAutotestProfile(): string | undefined {
  const configDir = getCodemieConfigDir();
  const configFilePath = join(configDir, 'codemie-cli.config.json');

  let originalActiveProfile: string | undefined;
  let existingProject: string | undefined;
  if (existsSync(configFilePath)) {
    try {
      const existing = JSON.parse(readFileSync(configFilePath, 'utf-8')) as Record<string, unknown>;
      originalActiveProfile = existing.activeProfile as string | undefined;
      const existingProfile = (existing.profiles as Record<string, Record<string, unknown>> | undefined)?.[
        SSO_PROFILE_NAME
      ];
      if (typeof existingProfile?.codeMieProject === 'string') existingProject = existingProfile.codeMieProject;
    } catch { /* ignore parse errors */ }
  }

  mkdirSync(configDir, { recursive: true });

  let config: Record<string, unknown> = { version: 2, activeProfile: SSO_PROFILE_NAME, profiles: {} };
  if (existsSync(configFilePath)) {
    try { config = JSON.parse(readFileSync(configFilePath, 'utf-8')) as Record<string, unknown>; } catch { /* use defaults */ }
  }
  const profile = buildSsoProfile();
  // Profiles own their project (EPMCDME-16519) and that binding is meant to stick across
  // relaunches. withTestProject() only supplies one when CI_CODEMIE_PROJECT/CODEMIE_PROJECT is
  // set or the legacy workspace.codeMieProject fallback resolves — when neither does, don't
  // reset an already-bound project back to none and reopen the interactive project picker.
  if (!('codeMieProject' in profile) && existingProject) profile.codeMieProject = existingProject;
  (config.profiles as Record<string, unknown>)[SSO_PROFILE_NAME] = profile;
  config.activeProfile = SSO_PROFILE_NAME;
  writeConfigAtomic(configFilePath, config);

  return originalActiveProfile;
}

/**
 * Restore the ~/.codemie active profile to the value saved by
 * setupSsoAutotestProfile(). No-op if originalActiveProfile is undefined or is the
 * test profile itself (another parallel worker had already switched to it), and when
 * the active profile is no longer the test profile (someone already restored it).
 */
export function teardownSsoAutotestProfile(originalActiveProfile: string | undefined): void {
  const configFilePath = join(getCodemieConfigDir(), 'codemie-cli.config.json');
  if (originalActiveProfile !== undefined && originalActiveProfile !== SSO_PROFILE_NAME && existsSync(configFilePath)) {
    try {
      const config = JSON.parse(readFileSync(configFilePath, 'utf-8')) as Record<string, unknown>;
      if (config.activeProfile !== SSO_PROFILE_NAME) return;
      config.activeProfile = originalActiveProfile;
      writeConfigAtomic(configFilePath, config);
    } catch { /* ignore restore errors */ }
  }
}

/**
 * Copy SSO credential files from ~/.codemie/credentials/ into testHome/credentials/.
 *
 * The encryption key is machine-specific (hostname+platform+arch), not path-specific,
 * so the copied files are decryptable by any subprocess running on the same machine.
 * Call this after writeSsoProfile() so the subprocess finds credentials at the
 * CODEMIE_HOME-relative path it derives from CREDENTIALS_DIR at startup.
 */
export function copySsoCredentials(testHome: string): void {
  const realCredsDir = join(getCodemieConfigDir(), 'credentials');
  if (!existsSync(realCredsDir)) return;
  const testCredsDir = join(testHome, 'credentials');
  mkdirSync(testCredsDir, { recursive: true });
  for (const file of readdirSync(realCredsDir)) {
    copyFileSync(join(realCredsDir, file), join(testCredsDir, file));
  }
}
