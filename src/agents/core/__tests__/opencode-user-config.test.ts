import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { readUserConfigLayers } from '../opencode-user-config.js';

describe('readUserConfigLayers', () => {
  let root: string;
  let home: string;
  let proj: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'oc-user-config-'));
    home = join(root, 'home');
    proj = join(root, 'a', 'b');
    mkdirSync(home, { recursive: true });
    mkdirSync(proj, { recursive: true });
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('parses JSONC with comments and trailing commas', () => {
    writeFileSync(join(proj, 'opencode.json'), '{ // c\n "experimental": { "subagent_depth": 3, }, }');
    const { layers, problems } = readUserConfigLayers({}, proj, home);
    expect(problems).toEqual([]);
    const l = layers.find((x) => x.layer === 'project');
    expect(l?.config).toEqual({ experimental: { subagent_depth: 3 } });
  });

  it('reports malformed files with code and offset and omits the layer', () => {
    writeFileSync(join(proj, 'opencode.json'), '{ "a": ');
    const { layers, problems } = readUserConfigLayers({}, proj, home);
    expect(layers.find((x) => x.layer === 'project')).toBeUndefined();
    expect(problems).toHaveLength(1);
    expect(problems[0].kind).toBe('malformed');
    expect(problems[0].code).toBeTruthy();
    expect(typeof problems[0].offset).toBe('number');
  });

  it('reports files over 1 MB as oversized', () => {
    writeFileSync(join(proj, 'opencode.json'), JSON.stringify({ pad: 'x'.repeat(1024 * 1024 + 10) }));
    const { layers, problems } = readUserConfigLayers({}, proj, home);
    expect(layers).toEqual([]);
    expect(problems[0].kind).toBe('oversized');
  });

  it.skipIf(process.platform === 'win32')('skips a FIFO without blocking', () => {
    execFileSync('mkfifo', [join(proj, 'opencode.json')]);
    const { layers, problems } = readUserConfigLayers({}, proj, home);
    expect(layers).toEqual([]);
    expect(problems).toEqual([]);
  });

  it('finds project config in an ancestor, nearer ranking higher', () => {
    writeFileSync(join(root, 'a', 'opencode.json'), '{"m":"far"}');
    writeFileSync(join(proj, 'opencode.jsonc'), '{"m":"near"}');
    const { layers } = readUserConfigLayers({}, proj, home);
    const projects = layers.filter((x) => x.layer === 'project');
    expect(projects.map((p) => p.config.m)).toEqual(['far', 'near']);
  });

  it('OPENCODE_CONFIG_DIR replaces the global dir', () => {
    mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
    writeFileSync(join(home, '.config', 'opencode', 'opencode.json'), '{"m":"g"}');
    const dir = join(root, 'cfgdir');
    mkdirSync(dir);
    writeFileSync(join(dir, 'opencode.json'), '{"m":"dir"}');
    const { layers } = readUserConfigLayers({ OPENCODE_CONFIG_DIR: dir }, proj, home);
    expect(layers.map((l) => [l.layer, l.config.m])).toEqual([['configDir', 'dir']]);
  });

  it('reads both opencode.json and opencode.jsonc in one directory, .jsonc ranking higher', () => {
    writeFileSync(join(proj, 'opencode.json'), '{"m":"json"}');
    writeFileSync(join(proj, 'opencode.jsonc'), '{"m":"jsonc"}');
    const { layers } = readUserConfigLayers({}, proj, home);
    expect(layers.map((l) => l.config.m)).toEqual(['json', 'jsonc']);
  });

  it('walks project config up to the filesystem root', () => {
    const { layers } = readUserConfigLayers({}, proj, home);
    expect(layers).toEqual([]);
    writeFileSync(join(root, 'opencode.json'), '{"m":"top"}');
    const again = readUserConfigLayers({}, proj, home);
    expect(again.layers.map((l) => l.config.m)).toEqual(['top']);
  });

  it('honors OPENCODE_CONFIG_DIR and OPENCODE_CONFIG', () => {
    const dir = join(root, 'cfgdir');
    mkdirSync(dir);
    writeFileSync(join(dir, 'opencode.json'), '{"m":"dir"}');
    const f = join(root, 'file.json');
    writeFileSync(f, '{"m":"file"}');
    const { layers } = readUserConfigLayers({ OPENCODE_CONFIG_DIR: dir, OPENCODE_CONFIG: f }, proj, home);
    expect(layers.map((l) => [l.layer, l.config.m])).toEqual([
      ['configDir', 'dir'],
      ['envFile', 'file']
    ]);
  });

  it('reads global and .opencode layers in rank order', () => {
    mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
    writeFileSync(join(home, '.config', 'opencode', 'opencode.json'), '{"m":"g"}');
    mkdirSync(join(proj, '.opencode'));
    writeFileSync(join(proj, '.opencode', 'opencode.json'), '{"m":"d"}');
    writeFileSync(join(proj, 'opencode.json'), '{"m":"p"}');
    const { layers } = readUserConfigLayers({}, proj, home);
    expect(layers.map((l) => l.layer)).toEqual(['global', 'project', 'dotOpencode']);
  });

  it('parses inline OPENCODE_CONFIG_CONTENT as the top layer and reports malformed inline', () => {
    const ok = readUserConfigLayers({ OPENCODE_CONFIG_CONTENT: '{ "m": "i", }' }, proj, home);
    expect(ok.layers[ok.layers.length - 1]).toMatchObject({ layer: 'inline', config: { m: 'i' } });
    const bad = readUserConfigLayers({ OPENCODE_CONFIG_CONTENT: '{ nope' }, proj, home);
    expect(bad.layers).toEqual([]);
    expect(bad.problems[0].kind).toBe('malformed');
  });
});
