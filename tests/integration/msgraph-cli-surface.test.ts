/**
 * `codemie msgraph` cross-cutting acceptance: the whole command surface (AC1) and secret hygiene with debug
 * logging on (AC23). Real CLI (`bin/codemie.js` against `dist/`) against a loopback fake Graph. Run `npm run build` first.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMsgraphHome, spawnMsgraph, startFakeGraph, type FakeGraph } from '../helpers/fake-graph.js';

const GROUPS: Record<string, { commands: string[]; flags: string[] }> = {
  auth: { commands: ['login', 'logout', 'status', 'claims'], flags: [] },
  me: { commands: [], flags: ['--json', '--fields'] },
  mail: { commands: ['list', 'read', 'send', 'reply', 'draft'], flags: [] },
  calendar: { commands: ['events', 'event', 'availability', 'create', 'respond'], flags: [] },
  people: { commands: ['find', 'org'], flags: [] },
  meetings: { commands: ['list', 'transcript', 'insights'], flags: [] },
  teams: { commands: ['chats', 'read', 'send', 'list', 'channel', 'replies', 'post', 'members', 'user'], flags: [] },
  drive: { commands: ['list', 'info', 'download', 'upload'], flags: [] },
  sharepoint: { commands: ['sites', 'site', 'drives', 'list', 'download'], flags: [] },
  onenote: { commands: ['notebooks', 'sections', 'pages', 'read', 'search', 'create'], flags: [] },
  planner: { commands: ['plans', 'tasks', 'buckets', 'task', 'create', 'complete'], flags: [] },
  todo: { commands: ['lists', 'tasks', 'create', 'complete'], flags: [] },
  search: { commands: [], flags: ['--json', '--kinds', '--from', '--days', '--limit'] },
  graph: { commands: ['get'], flags: [] },
};

const SUBCOMMAND_FLAGS: Array<[string[], string[]]> = [
  [['mail', 'list'], ['--json', '--limit']],
  [['mail', 'read'], ['--thread']],
  [['mail', 'send'], ['--yes']],
  [['mail', 'reply'], ['--yes']],
  [['calendar', 'create'], ['--yes']],
  [['teams', 'send'], ['--yes']],
  [['auth', 'status'], ['--json']],
];

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...listFiles(path));
    else out.push(path);
  }
  return out;
}

describe('msgraph command surface (AC1)', () => {
  it('lists all fourteen groups under `msgraph --help`', async () => {
    const result = await spawnMsgraph({ args: ['--help'] });
    expect(result.code).toBe(0);
    expect(Object.keys(GROUPS)).toHaveLength(14);
    for (const group of Object.keys(GROUPS)) expect(result.stdout).toMatch(new RegExp(`^\\s{2}${group}\\b`, 'm'));
  });

  it('every command and flag the skill shows appears in that command\'s --help', async () => {
    const skill = readFileSync(join(process.cwd(), 'src/agents/plugins/claude/plugin/skills/msgraph/SKILL.md'), 'utf8');
    const wanted = new Map<string, Set<string>>();
    for (const line of skill.split('\n')) {
      if (!line.startsWith('codemie msgraph ')) continue;
      const tokens = line.replace(/"[^"]*"/g, '""').split(/\s+/).slice(2);
      const group = tokens[0];
      expect(Object.keys(GROUPS), line).toContain(group);
      const path = [group];
      if (tokens[1] && GROUPS[group].commands.includes(tokens[1])) path.push(tokens[1]);
      const key = path.join(' ');
      const flags = wanted.get(key) ?? new Set<string>();
      for (const token of tokens) if (token.startsWith('--')) flags.add(token);
      wanted.set(key, flags);
    }
    expect(wanted.size).toBeGreaterThan(30);
    for (const [key, flags] of wanted) {
      const result = await spawnMsgraph({ args: [...key.split(' '), '--help'] });
      expect(result.code, key).toBe(0);
      for (const flag of flags) expect(result.stdout, `${key} ${flag}`).toContain(flag);
    }
  }, 120_000);

  it.each(Object.entries(GROUPS))('`%s --help` lists its commands and flags', async (group, expected) => {
    const result = await spawnMsgraph({ args: [group, '--help'] });
    expect(result.code).toBe(0);
    for (const command of expected.commands) expect(result.stdout).toMatch(new RegExp(`^\\s{2}${command}\\b`, 'm'));
    for (const flag of expected.flags) expect(result.stdout).toContain(flag);
  });

  it.each(SUBCOMMAND_FLAGS)('`%j --help` lists its flags', async (path, flags) => {
    const result = await spawnMsgraph({ args: [...path, '--help'] });
    expect(result.code).toBe(0);
    for (const flag of flags) expect(result.stdout).toContain(flag);
  });

  it.each(['bash', 'zsh', 'fish'])('%s completion offers msgraph and its groups', async (shell) => {
    const home = createMsgraphHome({ cache: false });
    try {
      const { spawn } = await import('node:child_process');
      const { join: j, resolve } = await import('node:path');
      const bin = resolve(process.cwd(), 'bin', 'codemie.js');
      const script = await new Promise<string>((done, fail) => {
        const child = spawn(process.execPath, [bin, 'completion', shell], {
          env: { ...process.env, HOME: home.home, CODEMIE_HOME: j(home.home, '.codemie') },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        child.stdout.on('data', (d: Buffer) => (out += d));
        child.on('error', fail);
        child.on('close', () => done(out));
      });
      expect(script).toContain('msgraph');
      for (const group of Object.keys(GROUPS)) expect(script).toContain(group);
    } finally {
      home.cleanup();
    }
  });
});

describe('msgraph secrets with debug logging (AC23)', () => {
  let graph: FakeGraph;
  beforeAll(async () => {
    graph = await startFakeGraph();
    graph.on('GET', '/v1.0/me', { json: { id: 'u1', displayName: 'Fake User', mail: 'fake.user@example.com' } });
  });
  afterAll(async () => {
    await graph.close();
  });

  it.each(['true', '1'])('CODEMIE_DEBUG=%s: no token anywhere in output, argv or debug logs', async (debug) => {
    const home = createMsgraphHome();
    try {
      const secrets = [home.token ?? '', 'fake-refresh-token'];
      expect(secrets[0]).not.toBe('');
      const runs = [['me', '--json'], ['me'], ['auth', 'status'], ['auth', 'claims'], ['mail', 'list']];
      for (const args of runs) {
        const result = await spawnMsgraph({ graph, home, args, env: { CODEMIE_DEBUG: debug } });
        for (const secret of secrets) {
          expect(result.stdout).not.toContain(secret);
          expect(result.stderr).not.toContain(secret);
          expect(result.argv.join(' ')).not.toContain(secret);
        }
      }
      // Every file the runs left under the temp HOME (debug logs included) except the token cache itself.
      const files = listFiles(home.home).filter((f) => f !== home.cachePath);
      for (const file of files) {
        const text = readFileSync(file, 'utf8');
        for (const secret of secrets) expect(text, file).not.toContain(secret);
      }
    } finally {
      home.cleanup();
    }
  });
});
