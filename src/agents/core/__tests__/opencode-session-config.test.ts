import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, statSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { applyOpenCodeSessionConfig, readEffectiveOpenCodeConfig } from '../opencode-session-config.js';
import { MAX_ENV_SIZE } from '../temp-config.js';

const HOOKS = 'file:///hooks/plugin';

function inline(env: NodeJS.ProcessEnv): Record<string, any> {
  return JSON.parse(env.OPENCODE_CONFIG_CONTENT as string);
}

describe('applyOpenCodeSessionConfig', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'oc-session-'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const opts = () => ({ agentTag: 'opencode' as const, silent: false, cwd: dir });

  it('supplies only experimental when there is no generated config', () => {
    const env: NodeJS.ProcessEnv = {};
    applyOpenCodeSessionConfig(env, undefined, opts());
    expect(inline(env)).toEqual({ experimental: { subagent_depth: 2 } });
    expect(env.OPENCODE_CONFIG).toBeUndefined();
  });

  it('merges user inline config rather than replacing it', () => {
    const env: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: '{"theme":"dark","model":"user"}' };
    applyOpenCodeSessionConfig(env, { model: 'gen', share: 'disabled' }, opts());
    expect(inline(env)).toMatchObject({ theme: 'dark', model: 'gen', share: 'disabled', experimental: { subagent_depth: 2 } });
  });

  it('keeps tuple plugin entries and dedupes by name', () => {
    const env: NodeJS.ProcessEnv = {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugin: [['user-plug', { a: 1 }], 'dup'] })
    };
    applyOpenCodeSessionConfig(env, { plugin: ['dup', HOOKS] }, opts());
    expect(inline(env).plugin).toEqual([['user-plug', { a: 1 }], 'dup', HOOKS]);
  });

  it('concatenates and dedupes plugin arrays', () => {
    const env: NodeJS.ProcessEnv = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ plugin: ['user-p', HOOKS] }) };
    applyOpenCodeSessionConfig(env, { plugin: [HOOKS] }, opts());
    expect(inline(env).plugin).toEqual(['user-p', HOOKS]);
  });

  it('is idempotent on a nested launch', () => {
    const env: NodeJS.ProcessEnv = {};
    applyOpenCodeSessionConfig(env, { plugin: [HOOKS], model: 'm' }, opts());
    const first = env.OPENCODE_CONFIG_CONTENT;
    applyOpenCodeSessionConfig(env, { plugin: [HOOKS], model: 'm' }, opts());
    expect(env.OPENCODE_CONFIG_CONTENT).toBe(first);
    expect(inline(env).plugin.filter((p: string) => p === HOOKS)).toHaveLength(1);
  });

  it('splits to a 0600 temp file for large generated config, keeping user keys inline only', () => {
    const big = { provider: { x: 'y'.repeat(MAX_ENV_SIZE + 10) } };
    const env: NodeJS.ProcessEnv = {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ secretKey: 'USER-SECRET', experimental: { foo: 1 } })
    };
    applyOpenCodeSessionConfig(env, big, opts());
    const file = env.OPENCODE_CONFIG as string;
    expect(file).toBeTruthy();
    const text = readFileSync(file, 'utf-8');
    expect(text).not.toContain('USER-SECRET');
    expect(JSON.parse(text).provider).toBeDefined();
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(inline(env)).toEqual({ secretKey: 'USER-SECRET', experimental: { foo: 1, subagent_depth: 2 } });
    rmSync(file, { force: true });
  });

  it('computes the threshold after merge', () => {
    const pad = (n: number): Record<string, unknown> => ({ pad: 'z'.repeat(n) });
    const base = JSON.stringify({ ...pad(0), experimental: { subagent_depth: 2 } }).length;
    const under = MAX_ENV_SIZE - base;
    const envA: NodeJS.ProcessEnv = {};
    applyOpenCodeSessionConfig(envA, pad(under), opts());
    expect(envA.OPENCODE_CONFIG_CONTENT).toBeDefined();
    expect(envA.OPENCODE_CONFIG).toBeUndefined();
    const envB: NodeJS.ProcessEnv = {};
    applyOpenCodeSessionConfig(envB, pad(under + 1), opts());
    expect(envB.OPENCODE_CONFIG).toBeDefined();
    rmSync(envB.OPENCODE_CONFIG as string, { force: true });
  });

  it('keeps project experimental semantics when the config is large', () => {
    writeFileSync(join(dir, 'opencode.json'), '{"experimental":{"subagent_depth":4}}');
    const env: NodeJS.ProcessEnv = {};
    applyOpenCodeSessionConfig(env, { provider: 'q'.repeat(MAX_ENV_SIZE + 5) }, opts());
    expect(inline(env).experimental.subagent_depth).toBe(4);
    rmSync(env.OPENCODE_CONFIG as string, { force: true });
  });

  it('survives a malformed project config with a stderr notice', () => {
    writeFileSync(join(dir, 'opencode.json'), '{ bad');
    const env: NodeJS.ProcessEnv = {};
    applyOpenCodeSessionConfig(env, undefined, opts());
    expect(inline(env).experimental.subagent_depth).toBe(2);
    expect(console.error).toHaveBeenCalled();
  });
});

describe('readEffectiveOpenCodeConfig', () => {
  it('overlays inline on the file, inline experimental replacing whole, tolerating JSONC', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-reader-'));
    const f = join(dir, 'c.json');
    writeFileSync(f, '{ // c\n "model": "file", "experimental": { "a": 1 }, }');
    const env: NodeJS.ProcessEnv = {
      OPENCODE_CONFIG: f,
      OPENCODE_CONFIG_CONTENT: '{ "experimental": { "subagent_depth": 3 }, }'
    };
    expect(readEffectiveOpenCodeConfig(env)).toEqual({ model: 'file', experimental: { subagent_depth: 3 } });
    rmSync(dir, { recursive: true, force: true });
  });
});
