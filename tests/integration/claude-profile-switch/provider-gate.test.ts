/**
 * Terminal switching only works where the codemie plugin loads: this guards the provider list against the
 * templates and checks the launcher and the switch server against it.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/provider-gate.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MIN_SWITCH_PLUGIN_VERSION, PLUGIN_LOADING_PROVIDERS, installedPluginSupportsSwitching, providerLoadsPlugin,
} from '../../../bin/claude-profile-terminal.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const LAUNCHER = join(REPO_ROOT, 'bin', 'claude-profile-switch.js');
const built = existsSync(join(REPO_ROOT, 'dist', 'utils', 'config.js'));
const PROVIDERS = ['sso', 'jwt', 'anthropic-subscription', 'bedrock', 'ollama', 'moonshot-subscription'];

// A template installs the codemie plugin when it spreads defaultAgentHooks or calls an installer itself.
function reachesInstall(provider: string): boolean {
  const source = readFileSync(
    join(REPO_ROOT, 'src', 'providers', 'plugins', provider, provider + '.template.ts'), 'utf8');
  return /agentHooks:\s*defaultAgentHooks\b/.test(source) || /\.install\(\)/.test(source);
}

describe('plugin-loading providers', () => {
  it('lists exactly the providers whose templates reach install()', () => {
    const reaching = PROVIDERS.filter(reachesInstall).sort();
    expect(reaching).toEqual([...PLUGIN_LOADING_PROVIDERS].sort());
    for (const provider of PROVIDERS) expect(providerLoadsPlugin(provider)).toBe(reaching.includes(provider));
    expect(providerLoadsPlugin(undefined)).toBe(false);
  });

  it('knows the names profiles store for the SSO and JWT providers', () => {
    expect(providerLoadsPlugin('ai-run-sso')).toBe(true);
    expect(providerLoadsPlugin('bearer-auth')).toBe(true);
    expect(providerLoadsPlugin('litellm')).toBe(false);
  });

  it('finds the installed plugin that answers the switch command', () => {
    const home = mkdtempSync(join('/tmp', 'cmg-'));
    const manifest = join(home, '.codemie', 'claude-plugin', '.claude-plugin', 'plugin.json');
    try {
      expect(MIN_SWITCH_PLUGIN_VERSION).toBe('1.0.37');
      expect(installedPluginSupportsSwitching(home)).toBe(false);
      mkdirSync(dirname(manifest), { recursive: true });
      writeFileSync(manifest, JSON.stringify({ name: 'codemie', version: '1.0.36' }));
      expect(installedPluginSupportsSwitching(home)).toBe(false);
      writeFileSync(manifest, JSON.stringify({ name: 'codemie', version: '1.0.37' }));
      expect(installedPluginSupportsSwitching(home)).toBe(true);
      writeFileSync(manifest, JSON.stringify({ name: 'codemie', version: '1.1.0' }));
      expect(installedPluginSupportsSwitching(home)).toBe(true);
      writeFileSync(manifest, JSON.stringify({ name: 'codemie', version: '1.0.100' }));
      expect(installedPluginSupportsSwitching(home)).toBe(true);
      writeFileSync(manifest, 'not json');
      expect(installedPluginSupportsSwitching(home)).toBe(false);
      writeFileSync(manifest, JSON.stringify({ name: 'codemie' }));
      expect(installedPluginSupportsSwitching(home)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// Asks for a switch to profile b and records the server's answer, then exits.
const ASKING_ENTRY = `
const { appendFileSync } = require('node:fs');
const { createConnection } = require('node:net');
const note = entry => appendFileSync(process.env.TEST_RECORD, JSON.stringify(entry) + '\\n');
const socketPath = process.env.CODEMIE_CLAUDE_SWITCH_SOCKET;
if (!socketPath) { note({ socket: null }); process.exit(0); }
const socket = createConnection(socketPath);
let answer = '';
socket.on('connect', () => socket.write(JSON.stringify({ id: 'x', profile: 'b', transcript: '/none' }) + '\\n'));
socket.on('data', chunk => { answer += chunk; });
socket.on('close', () => { note({ socket: socketPath, answer }); process.exit(0); });
setTimeout(() => process.exit(4), 15000);
`;

const DRIVER = `
for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
const { handleClaudeProfileSwitch } = await import(process.env.DRIVER_LAUNCHER);
await handleClaudeProfileSwitch(process.env.DRIVER_ENTRY, process.env.DRIVER_ARGS ? JSON.parse(process.env.DRIVER_ARGS) : []);
`;

describe.skipIf(!built || process.platform === 'win32')('terminal launcher provider gate', () => {
  let base: string;
  let counter = 0;

  beforeAll(() => {
    base = mkdtempSync(join('/tmp', 'cmp-'));
    writeFileSync(join(base, 'entry.cjs'), ASKING_ENTRY);
    writeFileSync(join(base, 'driver.mjs'), DRIVER);
  });

  afterAll(() => rmSync(base, { recursive: true, force: true }));

  async function launch(profiles: Record<string, string>, active: string, options: { script: boolean; args?: string[] }) {
    counter += 1;
    const home = join(base, 'home' + counter);
    mkdirSync(home);
    writeFileSync(join(home, 'codemie-cli.config.json'), JSON.stringify({
      version: 2, activeProfile: active,
      profiles: Object.fromEntries(Object.entries(profiles).map(([name, provider]) => [name, { name, provider }])),
    }));
    if (options.script) {
      mkdirSync(join(home, '.codemie', 'claude-plugin', '.claude-plugin'), { recursive: true });
      writeFileSync(join(home, '.codemie', 'claude-plugin', '.claude-plugin', 'plugin.json'), JSON.stringify({ version: '1.0.37' }));
    }
    const record = join(base, 'record' + counter + '.jsonl');
    const env: NodeJS.ProcessEnv = {
      ...process.env, CODEMIE_HOME: home, HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude'), TEST_RECORD: record,
      DRIVER_LAUNCHER: pathToFileURL(LAUNCHER).href, DRIVER_ENTRY: join(base, 'entry.cjs'),
      ...(options.args ? { DRIVER_ARGS: JSON.stringify(options.args) } : {}),
    };
    delete env.CODEMIE_CLAUDE_SWITCH_SOCKET;
    const child = spawn(process.execPath, [join(base, 'driver.mjs')], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout!.on('data', chunk => { stdout += chunk; });
    await new Promise(done => child.on('close', done));
    const runs = existsSync(record) ? readFileSync(record, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
    return { runs, stdout };
  }

  const refusal = (detail: string) =>
    'Cannot switch to profile "b" (' + detail + '): it would not load the codemie plugin, ' +
    'so switching back from that session would be impossible. ' +
    'Working providers: ' + PLUGIN_LOADING_PROVIDERS.join(', ') + '.';

  it('refuses a target profile whose provider does not load the codemie plugin', async () => {
    const { runs } = await launch({ a: 'ai-run-sso', b: 'bedrock' }, 'a', { script: true });
    expect(runs).toHaveLength(1);
    expect(JSON.parse(runs[0].answer).reason).toBe(refusal('provider "bedrock"'));
  }, 60000);

  it('refuses a target profile with no provider set, with the same wording', async () => {
    const { runs } = await launch({ a: 'ai-run-sso', b: '' }, 'a', { script: true });
    expect(runs).toHaveLength(1);
    expect(JSON.parse(runs[0].answer).reason).toBe(refusal('no provider set'));
  }, 60000);

  it('gives no socket and no hint without the installed script', async () => {
    const { runs, stdout } = await launch({ a: 'ai-run-sso', b: 'ai-run-sso' }, 'a', { script: false });
    expect(runs).toEqual([{ socket: null }]);
    expect(stdout).not.toContain('/codemie:switch-profile');
  }, 60000);

  it('gives no socket and no hint when the launch profile is on a non-loading provider', async () => {
    const named = await launch({ a: 'ai-run-sso', b: 'bedrock' }, 'a', { script: true, args: ['--profile', 'b'] });
    expect(named.runs).toEqual([{ socket: null }]);
    expect(named.stdout).not.toContain('/codemie:switch-profile');
    const active = await launch({ a: 'ollama', b: 'ai-run-sso' }, 'a', { script: true });
    expect(active.runs).toEqual([{ socket: null }]);
    expect(active.stdout).not.toContain('/codemie:switch-profile');
  }, 60000);

  it('sets the socket and prints the hint for a loading provider with the script present', async () => {
    for (const args of [undefined, ['--profile', 'b']]) {
      const { runs, stdout } = await launch({ a: 'ai-run-sso', b: 'bearer-auth' }, 'a', { script: true, args });
      expect(typeof runs[0].socket).toBe('string');
      expect(stdout).toContain('type /codemie:switch-profile');
    }
  }, 60000);

  it('forwards SIGTERM to the child on a launch that cannot switch', async () => {
    counter += 1;
    const home = join(base, 'home' + counter);
    mkdirSync(home);
    writeFileSync(join(home, 'codemie-cli.config.json'), JSON.stringify({
      version: 2, activeProfile: 'a', profiles: { a: { name: 'a', provider: 'ai-run-sso' } },
    }));
    const marker = join(base, 'term' + counter);
    writeFileSync(join(base, 'waiting.cjs'), `
const fs = require('node:fs');
process.on('SIGTERM', () => { fs.writeFileSync(${JSON.stringify(marker)}, 'got'); process.exit(0); });
fs.writeFileSync(${JSON.stringify(marker + '.ready')}, '1');
setTimeout(() => process.exit(3), 20000);
`);
    const env: NodeJS.ProcessEnv = {
      ...process.env, CODEMIE_HOME: home, HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude'),
      DRIVER_LAUNCHER: pathToFileURL(LAUNCHER).href, DRIVER_ENTRY: join(base, 'waiting.cjs'),
    };
    delete env.CODEMIE_CLAUDE_SWITCH_SOCKET;
    const child = spawn(process.execPath, [join(base, 'driver.mjs')], { cwd: home, env, stdio: 'ignore' });
    const closed = new Promise(done => child.on('close', done));
    for (let i = 0; i < 200 && !existsSync(marker + '.ready'); i += 1) await new Promise(r => setTimeout(r, 50));
    child.kill('SIGTERM');
    await closed;
    expect(existsSync(marker)).toBe(true);
  }, 60000);
});
