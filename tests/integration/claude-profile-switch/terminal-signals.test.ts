/**
 * Terminal launcher signals: a signal during setup cancels the pending launch, and a terminal interrupt is left to the
 * foreground process group instead of being forwarded a second time. Runs runTerminal in-process with a fake entry and
 * calls the handlers it registered, so no signal ever reaches the Vitest process.
 * Run: npx vitest run --project cli tests/integration/claude-profile-switch/terminal-signals.test.ts
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const built = existsSync(join(REPO_ROOT, 'dist', 'utils', 'config.js'));
const NAMES = ['SIGTERM', 'SIGHUP', 'SIGINT'] as const;
const KEYS = ['TMPDIR', 'HOME', 'CODEMIE_HOME', 'CLAUDE_CONFIG_DIR', 'TEST_RECORD', 'CODEMIE_CLAUDE_SWITCH_SOCKET'];

// Records its start and every signal; exits 7 after a short while, or at once on SIGTERM.
const ENTRY = `
const { appendFileSync } = require('node:fs');
const note = entry => appendFileSync(process.env.TEST_RECORD, JSON.stringify(entry) + '\\n');
note({ start: true });
process.on('SIGINT', () => note({ signal: 'SIGINT' }));
process.on('SIGTERM', () => { note({ signal: 'SIGTERM' }); process.exit(0); });
setTimeout(() => process.exit(7), 600);
`;

describe.skipIf(!built || process.platform === 'win32')('terminal launcher signals', () => {
  let base: string;
  beforeAll(() => {
    base = mkdtempSync(join('/tmp', 'cts-'));
    writeFileSync(join(base, 'entry.cjs'), ENTRY);
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  async function run(withHook: boolean, during: (handlers: Record<string, (signal: string) => void>, records: () => any[]) => Promise<void>,
    deps: Record<string, unknown> = {}) {
    const tmp = mkdtempSync(join(base, 't-'));
    const record = join(tmp, 'record.jsonl');
    const saved = KEYS.map(key => [key, process.env[key]] as const);
    Object.assign(process.env, { TMPDIR: tmp, HOME: tmp, CODEMIE_HOME: join(tmp, 'home'), CLAUDE_CONFIG_DIR: join(tmp, 'claude'), TEST_RECORD: record });
    delete process.env.CODEMIE_CLAUDE_SWITCH_SOCKET;
    mkdirSync(process.env.CODEMIE_HOME!);
    writeFileSync(join(process.env.CODEMIE_HOME!, 'codemie-cli.config.json'), JSON.stringify({
      version: 2, activeProfile: 'a', profiles: { a: { name: 'a', provider: 'ai-run-sso' } },
    }));
    if (withHook) {
      mkdirSync(join(tmp, '.codemie', 'claude-plugin', '.claude-plugin'), { recursive: true });
      writeFileSync(join(tmp, '.codemie', 'claude-plugin', '.claude-plugin', 'plugin.json'), JSON.stringify({ version: '1.0.37' }));
    }
    const records = () => existsSync(record) ? readFileSync(record, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
    const known = NAMES.map(name => process.listeners(name));
    const handlers = () => Object.fromEntries(NAMES.map((name, i) => [name, process.listeners(name).find(l => !known[i].includes(l)) as (signal: string) => void]));
    const log = console.log;
    console.log = () => {};
    try {
      const { runTerminal } = await import(pathToFileURL(join(REPO_ROOT, 'bin', 'claude-profile-terminal.js')).href);
      const result = runTerminal(join(base, 'entry.cjs'), ['--profile', 'a'], {
        ...deps,
        ...(deps.listen ? { listen: async (...a: unknown[]) => { await during(handlers(), records); return (deps.listen as any)(...a); } } : {}),
      });
      if (!deps.listen) await during(handlers(), records);
      return { code: await result, records: records(), dirs: readdirSync(tmp).filter(n => n.startsWith('cm-')) };
    } finally {
      console.log = log;
      for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
  }

  const started = (records: () => any[]) => new Promise<void>((done) => {
    const timer = setInterval(() => { if (records().length) { clearInterval(timer); done(); } }, 20);
  });

  it('cancels the pending launch when a signal arrives while the switch socket is set up', async () => {
    const result = await run(true, async (handlers) => { handlers.SIGINT('SIGINT'); }, { listen: async () => undefined });
    expect(result.records).toEqual([]);
    expect(result.code).toBe(130);
    expect(result.dirs).toEqual([]);
  });

  it('does not forward a terminal interrupt: the foreground group already delivers it', async () => {
    const result = await run(false, async (handlers, records) => { await started(records); handlers.SIGINT('SIGINT'); });
    expect(result.records).toEqual([{ start: true }]);
    expect(result.code).toBe(7);
  });

  it('still forwards a termination signal to the child', async () => {
    const result = await run(false, async (handlers, records) => { await started(records); handlers.SIGTERM('SIGTERM'); });
    expect(result.records).toEqual([{ start: true }, { signal: 'SIGTERM' }]);
  });
});
