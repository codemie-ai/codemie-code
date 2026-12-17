import { describe, it, expect, afterEach, vi } from 'vitest';
import { writeFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { extractGeneratedConfig, hasUserSuppliedOpenCodeConfig } from '../print-config.js';
import { redactSecrets } from '../config-redaction.js';
import { emitNotices } from '../opencode-notices.js';

const BASE = { CODEMIE_BASE_URL: 'http://localhost:3000' };

describe('extractGeneratedConfig', () => {
  const tempFiles: string[] = [];

  afterEach(() => {
    while (tempFiles.length) {
      const f = tempFiles.pop();
      if (f) {
        try { unlinkSync(f); } catch { /* already removed */ }
      }
    }
  });

  it('parses env.OPENCODE_CONFIG_CONTENT when present', () => {
    const env = { ...BASE, OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'gpt-5' }) } as NodeJS.ProcessEnv;
    expect(extractGeneratedConfig(env)).toEqual({ model: 'gpt-5' });
  });

  it('reads and parses the file at env.OPENCODE_CONFIG when CONTENT is absent', () => {
    const path = join(tmpdir(), `print-config-test-${Date.now()}.json`);
    writeFileSync(path, JSON.stringify({ model: 'from-file' }), 'utf-8');
    tempFiles.push(path);

    const env = { ...BASE, OPENCODE_CONFIG: path } as NodeJS.ProcessEnv;
    expect(extractGeneratedConfig(env)).toEqual({ model: 'from-file' });
  });

  it('prefers OPENCODE_CONFIG_CONTENT over OPENCODE_CONFIG when both are set', () => {
    const path = join(tmpdir(), `print-config-test-${Date.now()}-b.json`);
    writeFileSync(path, JSON.stringify({ model: 'from-file' }), 'utf-8');
    tempFiles.push(path);

    const env = {
      ...BASE,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'inline' }),
      OPENCODE_CONFIG: path,
    } as NodeJS.ProcessEnv;
    expect(extractGeneratedConfig(env)).toEqual({ model: 'inline' });
  });

  it('throws a descriptive error when neither env var is set', () => {
    expect(() => extractGeneratedConfig({} as NodeJS.ProcessEnv)).toThrow(
      'Could not generate opencode config: CODEMIE_BASE_URL is missing or invalid',
    );
  });

  it('still throws without a base URL when only an inline experimental is present', () => {
    const env = { OPENCODE_CONFIG_CONTENT: '{"experimental":{"subagent_depth":2}}' } as NodeJS.ProcessEnv;
    expect(() => extractGeneratedConfig(env)).toThrow('CODEMIE_BASE_URL is missing or invalid');
  });

  it('prints a user-exported OPENCODE_CONFIG_CONTENT when there is no base URL (pre-fix behavior)', () => {
    const env = { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'gpt-5' }) } as NodeJS.ProcessEnv;
    expect(extractGeneratedConfig(env, true)).toEqual({ model: 'gpt-5' });
  });

  it('prints a user config file named by OPENCODE_CONFIG when there is no base URL (pre-fix behavior)', () => {
    const path = join(tmpdir(), `print-config-test-${Date.now()}-d.json`);
    writeFileSync(path, JSON.stringify({ model: 'from-file' }), 'utf-8');
    tempFiles.push(path);
    const env = { OPENCODE_CONFIG: path } as NodeJS.ProcessEnv;
    expect(extractGeneratedConfig(env, true)).toEqual({ model: 'from-file' });
  });

  it('prints user config next to the injected depth when there is no base URL', () => {
    const env = {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'gpt-5', experimental: { subagent_depth: 2 } }),
    } as NodeJS.ProcessEnv;
    expect(extractGeneratedConfig(env, true)).toEqual({ model: 'gpt-5', experimental: { subagent_depth: 2 } });
  });

  it('prints a user config that holds only an experimental block when there is no base URL', () => {
    const env = { OPENCODE_CONFIG_CONTENT: '{"experimental":{"subagent_depth":2,"batch_tool":true}}' } as NodeJS.ProcessEnv;
    expect(extractGeneratedConfig(env, true)).toEqual({ experimental: { subagent_depth: 2, batch_tool: true } });
  });

  it('reports whether the user already had an OpenCode config channel set', () => {
    expect(hasUserSuppliedOpenCodeConfig({} as NodeJS.ProcessEnv)).toBe(false);
    expect(hasUserSuppliedOpenCodeConfig({ OPENCODE_CONFIG_CONTENT: '{}' } as NodeJS.ProcessEnv)).toBe(true);
    expect(hasUserSuppliedOpenCodeConfig({ OPENCODE_CONFIG: '/tmp/x.json' } as NodeJS.ProcessEnv)).toBe(true);
  });

  it('throws for a non-http base URL', () => {
    const env = { CODEMIE_BASE_URL: 'ftp://x', OPENCODE_CONFIG_CONTENT: '{}' } as NodeJS.ProcessEnv;
    expect(() => extractGeneratedConfig(env)).toThrow('CODEMIE_BASE_URL is missing or invalid');
  });

  it('combines file and inline with inline experimental replacing whole', () => {
    const path = join(tmpdir(), `print-config-test-${Date.now()}-c.json`);
    writeFileSync(path, JSON.stringify({ model: 'f', experimental: { a: 1 } }), 'utf-8');
    tempFiles.push(path);
    const env = {
      ...BASE,
      OPENCODE_CONFIG: path,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ experimental: { subagent_depth: 2 } }),
    } as NodeJS.ProcessEnv;
    expect(extractGeneratedConfig(env)).toEqual({ model: 'f', experimental: { subagent_depth: 2 } });
  });

  it('parses JSONC user inline', () => {
    const env = { ...BASE, OPENCODE_CONFIG_CONTENT: '{ // c\n "model": "x", }' } as NodeJS.ProcessEnv;
    expect(extractGeneratedConfig(env)).toEqual({ model: 'x' });
  });

  it('dry-run view redacts user-supplied secret-like keys without writing stdout notices', () => {
    const env = { ...BASE, OPENCODE_CONFIG_CONTENT: '{"myApiKey":"s3cr3t","nested":{"token":"t"}}' } as NodeJS.ProcessEnv;
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      emitNotices(
        [{ path: '/x/opencode.json', kind: 'malformed', code: 'CloseBraceExpected', offset: 7 }],
        1,
        false,
      );
      const printed = JSON.stringify(redactSecrets(extractGeneratedConfig(env)));
      expect(printed).not.toContain('s3cr3t');
      expect(JSON.parse(printed)).toEqual({
        myApiKey: '***REDACTED***',
        nested: { token: '***REDACTED***' },
      });
      expect(errorSpy).toHaveBeenCalledWith(
        '[codemie] OpenCode config malformed: /x/opencode.json (CloseBraceExpected at offset 7); ignored',
      );
      expect(errorSpy).toHaveBeenCalledWith('[codemie] OpenCode experimental.subagent_depth 1 raised to 2');
      expect(stdoutSpy).not.toHaveBeenCalled();
      expect(logSpy).not.toHaveBeenCalled();
      expect(infoSpy).not.toHaveBeenCalled();
    } finally {
      stdoutSpy.mockRestore();
      logSpy.mockRestore();
      infoSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
