import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { LocalFolderDeps } from '../local-install.js';
import type { LocalClient, LocalPlanRun, StepOutcome } from '../local-plan.js';

// The local daemon's process is never spawned: its start fails as a daemon that never wrote its state does.
vi.mock('@/cli/commands/proxy/daemon-process.js', () => ({
  launchDaemonProcess: vi.fn(async () => {
    throw new Error('Daemon failed to start within 5 seconds. Check logs: ~/.codemie/logs/');
  }),
  daemonEntry: vi.fn(),
}));

const PROJECT = { kind: 'project' as const, value: { project: 'Proj-A', environmentUrl: 'https://env.example.com/api', owner: 'o@example.com', loginUrl: 'https://env.example.com', savedAt: 1 } };
const PROJECT_DESTINATION = { kind: 'project' as const, project: 'Proj-A', environmentUrl: 'https://env.example.com/api' };
const DONE: StepOutcome[] = [{ name: 'claude-code', state: 'done' }, { name: 'copilot-cli', state: 'absent' }, { name: 'copilot-chat', state: 'absent' }];
const NONE: StepOutcome[] = [{ name: 'claude-code', state: 'absent' }, { name: 'copilot-cli', state: 'absent' }, { name: 'copilot-chat', state: 'absent' }];

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'local-install-'));
  vi.stubEnv('CODEMIE_HOME', join(home, '.codemie'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('COPILOT_HOME', join(home, '.copilot'));
  mkdirSync(join(home, '.codemie'), { recursive: true });
  vi.resetModules();
});

afterEach(async () => {
  await (await import('@/utils/logger.js')).logger.close();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

interface Harness {
  deps: LocalFolderDeps;
  printed: string[];
  runPlan: ReturnType<typeof vi.fn>;
  undo: ReturnType<typeof vi.fn>;
  confirm: ReturnType<typeof vi.fn>;
  disconnected: string[];
}

function harness(over: Partial<LocalFolderDeps> & { clients?: StepOutcome[] } = {}): Harness {
  const printed: string[] = [];
  const undo = vi.fn(async () => {});
  const disconnected: string[] = [];
  const runPlan = vi.fn(async (): Promise<LocalPlanRun> => ({ clients: over.clients ?? DONE, undo }));
  const confirm = vi.fn(async () => true);
  const deps: LocalFolderDeps = {
    readChoice: async () => ({ kind: 'none' }),
    destination: async () => null,
    isTTY: true,
    print: (line) => printed.push(line),
    confirm,
    anyClientCanBeSetUp: async () => true,
    proxyApps: async () => [{
      label: 'Claude Desktop', check: 'routed', disconnect: async () => { disconnected.push('Claude Desktop'); }, isConnected: async () => false,
    }],
    runPlan,
    ...over,
  };
  return { deps, printed, runPlan, undo, confirm, disconnected };
}

describe('installLocalFolder', () => {
  it('a record that is the local folder: the plan again, no question, the mode and clients in the summary', async () => {
    const { installLocalFolder } = await import('../local-install.js');
    const h = harness({ readChoice: async () => ({ kind: 'local-folder' }) });

    const outcome = await installLocalFolder(h.deps);

    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.runPlan).toHaveBeenCalledWith({ replace: false });
    expect(outcome.kind).toBe('local');
    expect(outcome.kind === 'local' && outcome.summary).toEqual([
      `  Mode:             local — delivers the OTLP files of ${join(home, '.codemie', 'analytics', 'sessions')} beside the JSON report`,
      '  Clients set up:   Claude Code',
      '  Not found:        Copilot CLI, Copilot Chat',
    ]);
  });

  it('a record that is the local folder and no client set up: the install fails, the plan undone', async () => {
    const { installLocalFolder } = await import('../local-install.js');
    const h = harness({ readChoice: async () => ({ kind: 'local-folder' }), clients: NONE });

    expect(await installLocalFolder(h.deps)).toEqual({
      kind: 'failed',
      lines: ['Install failed: no supported client could be set up (Claude Code, Copilot CLI, Copilot Chat).', '  Not found:        Claude Code, Copilot CLI, Copilot Chat'],
    });
    expect(h.undo).toHaveBeenCalled();
  });

  it('no CodeMie destination and no client set up: the plan undone, the JSON report alone, the summary saying so', async () => {
    const { installLocalFolder } = await import('../local-install.js');
    const h = harness({ clients: NONE });

    expect(await installLocalFolder(h.deps)).toEqual({
      kind: 'json',
      summary: [
        '  Local folder:     not turned on — no supported client could be set up (Claude Code, Copilot CLI, Copilot Chat); the JSON report is delivered',
        '  Not found:        Claude Code, Copilot CLI, Copilot Chat',
      ],
    });
    expect(h.undo).toHaveBeenCalled();
  });

  it('a plan that fails on a machine not local yet: the JSON report alone, the reason in the summary', async () => {
    const { installLocalFolder } = await import('../local-install.js');
    const h = harness({ runPlan: vi.fn(async () => { throw new Error('the lock is held'); }) });

    expect(await installLocalFolder(h.deps)).toEqual({
      kind: 'json',
      summary: ['  Local folder:     not turned on — the lock is held; the JSON report is delivered'],
    });
  });

  it('an unreadable record: no plan, the JSON report, the summary naming the record\'s file', async () => {
    const { installLocalFolder } = await import('../local-install.js');
    const { readBackgroundChoice } = await import('../stored-destination.js');
    const record = join(home, '.codemie', 'background-destination.json');
    writeFileSync(record, '{ not json');
    const h = harness({ readChoice: readBackgroundChoice });

    expect(await installLocalFolder(h.deps)).toEqual({
      kind: 'json',
      summary: [
        `  Local folder:     not turned on — The background destination record is unreadable and was not changed: ${record}. Fix or delete it, then retry.`,
      ],
    });
    expect(h.runPlan).not.toHaveBeenCalled();
    expect(existsSync(join(home, '.codemie', 'proxy-daemon.json'))).toBe(false);
  });

  it('a project destination with no terminal: the one line, no plan', async () => {
    const { installLocalFolder } = await import('../local-install.js');
    const h = harness({ isTTY: false, readChoice: async () => PROJECT, destination: async () => PROJECT_DESTINATION });

    expect(await installLocalFolder(h.deps)).toEqual({
      kind: 'json',
      summary: [
        'Local folder not turned on: the background proxy sends to project `Proj-A`. To replace it, run the `codemie analytics sync install` line your team lead shared in a terminal.',
      ],
    });
    expect(h.runPlan).not.toHaveBeenCalled();
  });

  it('a project destination and no client that can be set up: no question, nothing of the proxy changed', async () => {
    const { installLocalFolder } = await import('../local-install.js');
    const h = harness({ readChoice: async () => PROJECT, destination: async () => PROJECT_DESTINATION, anyClientCanBeSetUp: async () => false });

    const outcome = await installLocalFolder(h.deps);

    expect(outcome.kind).toBe('json');
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.runPlan).not.toHaveBeenCalled();
    expect(h.disconnected).toEqual([]);
  });

  it('a project destination answered No: the JSON report alone, no application disconnected', async () => {
    const { installLocalFolder } = await import('../local-install.js');
    const h = harness({ readChoice: async () => PROJECT, destination: async () => PROJECT_DESTINATION, confirm: vi.fn(async () => false) });

    expect(await installLocalFolder(h.deps)).toEqual({
      kind: 'json',
      summary: ['  Local folder:     not turned on — the background proxy still sends to project `Proj-A`'],
    });
    expect(h.printed).toEqual([
      'The local folder replaces project `Proj-A` (`https://env.example.com/api`).',
      'This removes the CodeMie proxy route from:',
      '  - Claude Desktop',
      'What the proxy has not sent to project `Proj-A` yet is sent only by a CodeMie launcher on that login.',
    ]);
    expect(h.runPlan).not.toHaveBeenCalled();
    expect(h.disconnected).toEqual([]);
  });

  it('a project destination answered yes: the applications given back their login, then the replacing plan', async () => {
    const { installLocalFolder } = await import('../local-install.js');
    const h = harness({ readChoice: async () => PROJECT, destination: async () => PROJECT_DESTINATION });

    const outcome = await installLocalFolder(h.deps);

    expect(h.disconnected).toEqual(['Claude Desktop']);
    expect(h.runPlan).toHaveBeenCalledWith({ replace: true });
    expect(outcome.kind === 'local' && outcome.summary.at(-1)).toBe('  Given back their own login: Claude Desktop');
    expect(outcome.kind === 'local' && outcome.givenBack).toBe('Given back their own login: Claude Desktop');
  });

  it('an application still connected after its disconnect: no plan, the project stays, the summary naming it, exit 1', async () => {
    const { installLocalFolder } = await import('../local-install.js');
    const { readBackgroundChoice } = await import('../stored-destination.js');
    const record = join(home, '.codemie', 'background-destination.json');
    const before = JSON.stringify({ version: 1, ...PROJECT.value });
    writeFileSync(record, before);
    const h = harness({
      readChoice: readBackgroundChoice,
      destination: async () => PROJECT_DESTINATION,
      proxyApps: async () => [
        { label: 'Claude Desktop', check: 'routed', disconnect: async () => undefined, isConnected: async () => false },
        { label: 'Codex Desktop', check: 'routed', disconnect: async () => undefined, isConnected: async () => true },
      ],
    });

    expect(await installLocalFolder(h.deps)).toEqual({
      kind: 'json',
      exitCode: 1,
      summary: [
        '  Local folder:     not turned on — Codex Desktop kept its CodeMie proxy route; the background proxy still sends to project `Proj-A`',
        '  Given back their own login: Claude Desktop',
      ],
      givenBack: 'Given back their own login: Claude Desktop',
    });
    expect(h.runPlan).not.toHaveBeenCalled();
    expect(readFileSync(record, 'utf-8')).toBe(before);
  });

  it('an application whose route check throws after its disconnect: no plan, the summary saying its route could not be checked, exit 1', async () => {
    const { installLocalFolder } = await import('../local-install.js');
    const h = harness({
      readChoice: async () => PROJECT,
      destination: async () => PROJECT_DESTINATION,
      proxyApps: async () => [
        { label: 'Codex Desktop', check: 'routed', disconnect: async () => undefined, isConnected: async () => { throw new Error('config.toml: EACCES'); } },
      ],
    });

    expect(await installLocalFolder(h.deps)).toEqual({
      kind: 'json',
      exitCode: 1,
      summary: [
        '  Local folder:     not turned on — Codex Desktop\'s CodeMie proxy route could not be checked (config.toml: EACCES); the background proxy still sends to project `Proj-A`',
      ],
    });
    expect(h.runPlan).not.toHaveBeenCalled();
  });

  it('a replacement whose plan sets no client up: undone, the applications already given back named', async () => {
    const { installLocalFolder } = await import('../local-install.js');
    const h = harness({ readChoice: async () => PROJECT, destination: async () => PROJECT_DESTINATION, clients: NONE });

    const outcome = await installLocalFolder(h.deps);

    expect(h.undo).toHaveBeenCalled();
    expect(outcome.kind).toBe('json');
    expect(outcome.kind === 'json' && outcome.summary.at(-1)).toBe('  Given back their own login: Claude Desktop');
    expect(outcome.kind === 'json' && outcome.givenBack).toBe('Given back their own login: Claude Desktop');
  });

  describe.each([
    ['a machine that was local', { readChoice: async () => ({ kind: 'local-folder' as const }) }],
    ['a machine that was not', {}],
  ])('an undo that rejects, on %s', (_name, over: Partial<LocalFolderDeps>) => {
    it('the plan\'s own: the install fails with the plan\'s reason and the undo\'s', async () => {
      const { installLocalFolder } = await import('../local-install.js');
      const { LocalPlanUndoError } = await import('../local-plan.js');
      const h = harness({
        ...over,
        runPlan: vi.fn(async () => { throw new LocalPlanUndoError(['EACCES: permission denied'], new Error('the lock is held')); }),
      });

      expect(await installLocalFolder(h.deps)).toEqual({
        kind: 'failed',
        lines: ['Install failed: the lock is held; what the plan changed could not be undone: EACCES: permission denied'],
      });
    });

    it('the one of a plan that set no client up: the install fails naming it, with the client lines', async () => {
      const { installLocalFolder } = await import('../local-install.js');
      const { LocalPlanUndoError } = await import('../local-plan.js');
      const h = harness({
        ...over,
        runPlan: vi.fn(async () => ({ clients: NONE, undo: async () => { throw new LocalPlanUndoError(['EACCES: permission denied']); } })),
      });

      expect(await installLocalFolder(h.deps)).toEqual({
        kind: 'failed',
        lines: [
          'Install failed: no supported client could be set up (Claude Code, Copilot CLI, Copilot Chat); '
            + 'what the plan changed could not be undone: EACCES: permission denied',
          '  Not found:        Claude Code, Copilot CLI, Copilot Chat',
        ],
      });
    });
  });
});

describe('runLocalPlan', () => {
  const recordPath = (): string => join(home, '.codemie', 'background-destination.json');
  const copilotHookFile = (): string => join(home, '.copilot', 'hooks', 'codemie-copilot-cli-hooks.json');

  it('writes the local-folder record and sets a client up with the runtime; its undo puts the record and the client back', async () => {
    const { runLocalPlan } = await import('../local-plan.js');
    const before = JSON.stringify({ version: 1, project: 'P', environmentUrl: 'https://e', owner: 'o@example.com', loginUrl: 'https://e', savedAt: 1 });
    writeFileSync(recordPath(), before);
    const found = async (client: LocalClient): Promise<boolean> => client.name === 'copilot-cli';

    const run = await runLocalPlan({ replace: false, startDaemon: false, found });

    expect(run.clients.map((c) => c.state)).toEqual(['absent', 'done', 'absent']);
    expect(JSON.parse(readFileSync(recordPath(), 'utf-8'))).toMatchObject({ version: 2, kind: 'local-folder' });
    const entry = JSON.parse(readFileSync(copilotHookFile(), 'utf-8')).hooks.sessionStart[0];
    expect(entry.env).toEqual({ CODEMIE_HOME: join(home, '.codemie') });
    expect(existsSync(join(home, '.codemie', 'analytics', 'sessions'))).toBe(true);
    // The plan of a scheduled run starts no daemon: no daemon state is written.
    expect(existsSync(join(home, '.codemie', 'proxy-daemon.json'))).toBe(false);

    await run.undo();

    expect(readFileSync(recordPath(), 'utf-8')).toBe(before);
    expect(existsSync(copilotHookFile())).toBe(false);
  });

  it('an undone plan puts back the bytes of each file a client step changed; a file the plan created is gone', async () => {
    const settings = join(home, '.claude', 'settings.json');
    mkdirSync(join(home, '.claude'), { recursive: true });
    const wired = JSON.stringify({
      hooks: { SessionStart: [{ matcher: '', hooks: [{ type: 'command', command: '/usr/local/bin/codemie hook --agent claude-code-otlp', timeout: 30 }] }] },
      env: {
        OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4001/v1/analytics/otlp',
        OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer codemie-proxy',
        CODEMIE_ANALYTICS_PROJECT_FILTER_ENV: '[]',
      },
    }, null, 2);
    writeFileSync(settings, wired);
    mkdirSync(join(home, '.copilot', 'hooks'), { recursive: true });
    const hooks = JSON.stringify({ version: 1, hooks: { sessionStart: [{ type: 'command', bash: 'codemie hook --agent copilot-cli-otlp' }] } });
    writeFileSync(copilotHookFile(), hooks);
    const { runLocalPlan } = await import('../local-plan.js');

    const run = await runLocalPlan({ replace: false, startDaemon: false, found: async (client) => client.name !== 'copilot-chat' });
    expect(run.clients.map((c) => c.state)).toEqual(['done', 'done', 'absent']);
    expect(readFileSync(settings, 'utf-8')).not.toBe(wired);
    expect(readFileSync(copilotHookFile(), 'utf-8')).not.toBe(hooks);

    await run.undo();

    expect(readFileSync(settings, 'utf-8')).toBe(wired);
    expect(readFileSync(copilotHookFile(), 'utf-8')).toBe(hooks);
    expect(existsSync(`${settings}.codemie-backup`)).toBe(false);
    expect(existsSync(join(home, '.codemie', 'copilot-connectors.json'))).toBe(false);
  });

  it('a client whose files cannot be read: skipped with the error code, the next client set up, the plan kept', async () => {
    // A folder where Claude Code's backup file would be: its read fails with a filesystem error.
    mkdirSync(join(home, '.claude', 'settings.json.codemie-backup'), { recursive: true });
    const { runLocalPlan } = await import('../local-plan.js');

    const run = await runLocalPlan({ replace: false, startDaemon: false, found: async (client) => client.name !== 'copilot-chat' });

    expect(run.clients).toEqual([
      { name: 'claude-code', state: 'skipped', note: 'its files could not be read (EISDIR)' },
      { name: 'copilot-cli', state: 'done' },
      { name: 'copilot-chat', state: 'absent' },
    ]);
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false);
    expect(JSON.parse(readFileSync(recordPath(), 'utf-8'))).toMatchObject({ version: 2, kind: 'local-folder' });
    expect(existsSync(copilotHookFile())).toBe(true);
  });

  it('a client set up before whose write fails after its first file changed: both files hold their earlier bytes, skipped', async () => {
    mkdirSync(join(home, '.copilot', 'hooks'), { recursive: true });
    const hooks = JSON.stringify({ version: 1, hooks: { sessionStart: [{ type: 'command', bash: 'codemie hook --agent copilot-cli-otlp' }] } });
    writeFileSync(copilotHookFile(), hooks);
    const connectors = join(home, '.codemie', 'copilot-connectors.json');
    writeFileSync(connectors, '{ not json');
    const { runLocalPlan } = await import('../local-plan.js');

    const run = await runLocalPlan({ replace: false, startDaemon: false, found: async (client) => client.name === 'copilot-cli' });

    expect(run.clients).toEqual([
      { name: 'claude-code', state: 'absent' },
      { name: 'copilot-cli', state: 'skipped', note: `Copilot connector config is corrupt and was not changed: ${connectors}. Fix or delete it, then retry.` },
      { name: 'copilot-chat', state: 'absent' },
    ]);
    expect(readFileSync(copilotHookFile(), 'utf-8')).toBe(hooks);
    expect(readFileSync(connectors, 'utf-8')).toBe('{ not json');
  });

  it('an undo whose record cannot be put back still puts the connection file back, and names the failure', async () => {
    const connection = join(home, '.codemie', 'proxy-connection.json');
    const raw = JSON.stringify({ version: 1, profile: 'work', updatedAt: '2026-12-01T00:00:00.000Z' });
    writeFileSync(connection, raw);
    const { runLocalPlan, LocalPlanUndoError } = await import('../local-plan.js');
    const run = await runLocalPlan({ replace: true, startDaemon: false, found: async () => false });
    expect(existsSync(connection)).toBe(false);
    // A folder that is not empty where the record was: it cannot be removed as a file.
    rmSync(recordPath());
    mkdirSync(join(recordPath(), 'kept'), { recursive: true });

    const error = await run.undo().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(LocalPlanUndoError);
    expect((error as Error).message).toMatch(/^what the plan changed could not be undone: /);
    expect(readFileSync(connection, 'utf-8')).toBe(raw);
  });

  // A folder's mode keeps no write out on Windows, nor for root.
  describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a client whose folder cannot be written', () => {
    const claude = (): string => join(home, '.claude');
    const settings = (): string => join(claude(), 'settings.json');
    const backup = (): string => `${settings()}.codemie-backup`;
    const userSettings = JSON.stringify({ theme: 'dark' });

    beforeEach(() => {
      mkdirSync(claude(), { recursive: true });
      writeFileSync(settings(), userSettings);
    });

    afterEach(() => {
      chmodSync(claude(), 0o700);
    });

    it('its write fails before any of its files changed: skipped, the next client set up, the plan kept', async () => {
      chmodSync(claude(), 0o500);
      const { runLocalPlan } = await import('../local-plan.js');

      const run = await runLocalPlan({ replace: false, startDaemon: false, found: async (client) => client.name !== 'copilot-chat' });

      expect(run.clients).toEqual([
        { name: 'claude-code', state: 'skipped', note: 'its files could not be written (EACCES)' },
        { name: 'copilot-cli', state: 'done' },
        { name: 'copilot-chat', state: 'absent' },
      ]);
      expect(JSON.parse(readFileSync(recordPath(), 'utf-8'))).toMatchObject({ version: 2, kind: 'local-folder' });
      expect(readFileSync(settings(), 'utf-8')).toBe(userSettings);
      expect(existsSync(backup())).toBe(false);
    });

    it('its write fails after its first file changed and its put-back fails: skipped naming both, the plan kept', async () => {
      // The backup file is written in place, the folder is not: the backup changes, the settings and the put-back fail.
      writeFileSync(backup(), '{}');
      chmodSync(claude(), 0o500);
      const { runLocalPlan } = await import('../local-plan.js');

      const run = await runLocalPlan({ replace: false, startDaemon: false, found: async (client) => client.name !== 'copilot-chat' });

      expect(run.clients).toEqual([
        { name: 'claude-code', state: 'skipped', note: 'its files could not be written (EACCES); its files could not be put back (EACCES)' },
        { name: 'copilot-cli', state: 'done' },
        { name: 'copilot-chat', state: 'absent' },
      ]);
      expect(JSON.parse(readFileSync(recordPath(), 'utf-8'))).toMatchObject({ version: 2, kind: 'local-folder' });
      expect(existsSync(copilotHookFile())).toBe(true);
      expect(readFileSync(backup(), 'utf-8')).not.toBe('{}');

      // The plan's undo tries the skipped client's files again.
      chmodSync(claude(), 0o700);
      await run.undo();

      expect(readFileSync(backup(), 'utf-8')).toBe('{}');
    });

    it('an undo whose first file cannot be put back still tries the next: both failures named', async () => {
      const { runLocalPlan, LocalPlanUndoError } = await import('../local-plan.js');
      const run = await runLocalPlan({ replace: false, startDaemon: false, found: async (client) => client.name === 'claude-code' });
      expect(run.clients.map((c) => c.state)).toEqual(['done', 'absent', 'absent']);
      chmodSync(claude(), 0o500);

      const error = await run.undo().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LocalPlanUndoError);
      const { failures } = error as InstanceType<typeof LocalPlanUndoError>;
      expect(failures).toHaveLength(2);
      expect(failures[1]).toBe(`EACCES: permission denied, unlink '${backup()}'`);
    });

    it('a step that throws while the undo of an earlier client rejects: both reasons, the record and the connection file put back', async () => {
      rmSync(settings());
      const before = JSON.stringify({ version: 1, project: 'P', environmentUrl: 'https://e', owner: 'o@example.com', loginUrl: 'https://e', savedAt: 1 });
      writeFileSync(recordPath(), before);
      const connection = join(home, '.codemie', 'proxy-connection.json');
      const raw = JSON.stringify({ version: 1, profile: 'work', updatedAt: '2026-12-01T00:00:00.000Z' });
      writeFileSync(connection, raw);
      const { runLocalPlan, LocalPlanUndoError } = await import('../local-plan.js');
      // Claude Code is set up; then its folder turns read-only and the next client's lookup throws.
      const found = async (client: LocalClient): Promise<boolean> => {
        if (client.name !== 'copilot-cli') return client.name === 'claude-code';
        chmodSync(claude(), 0o500);
        throw new Error('the lookup failed');
      };

      const error = await runLocalPlan({ replace: true, startDaemon: false, found }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(LocalPlanUndoError);
      expect((error as Error).message).toBe(
        `the lookup failed; what the plan changed could not be undone: EACCES: permission denied, unlink '${join(claude(), 'settings.json')}'`
      );
      expect(readFileSync(recordPath(), 'utf-8')).toBe(before);
      expect(readFileSync(connection, 'utf-8')).toBe(raw);
    });
  });

  it('a profile in the global CLI config does not change the outcome of the plan', async () => {
    writeFileSync(join(home, '.codemie', 'codemie-cli.config.json'), JSON.stringify({
      version: 2, activeProfile: 'work', profiles: { work: { name: 'work', provider: 'ai-run-sso', codeMieUrl: 'https://env.example.com' } },
    }));
    const { runLocalPlan } = await import('../local-plan.js');

    const run = await runLocalPlan({ replace: false, startDaemon: false, found: async (client) => client.name === 'copilot-cli' });

    expect(run.clients.map((c) => c.state)).toEqual(['absent', 'done', 'absent']);
    expect(JSON.parse(readFileSync(recordPath(), 'utf-8'))).toMatchObject({ version: 2, kind: 'local-folder' });
  });

  it('the local daemon gone between the lock hold and Claude Code\'s step: that step fails with its one line, the plan undone', async () => {
    const { launchDaemonProcess } = await import('@/cli/commands/proxy/daemon-process.js');
    // The daemon answers its state and is gone before Claude Code's step: no state file is left behind.
    vi.mocked(launchDaemonProcess).mockResolvedValueOnce({
      pid: 999_999, port: 4999, url: 'http://127.0.0.1:4999', profile: '', gatewayKey: 'codemie-proxy', mode: 'local', startedAt: '2026-12-09T00:00:00.000Z',
    } as Awaited<ReturnType<typeof launchDaemonProcess>>);
    const { runLocalPlan } = await import('../local-plan.js');

    const error = await runLocalPlan({ replace: false, startDaemon: true, found: async (client) => client.name === 'claude-code' })
      .catch((e: unknown) => e);

    expect((error as Error).message).toBe('The local analytics proxy stopped before Claude Code was set up.');
    expect(existsSync(recordPath())).toBe(false);
    expect(existsSync(join(home, '.codemie', 'analytics'))).toBe(false);
    expect(existsSync(join(home, '.claude', 'settings.json'))).toBe(false);
  });

  it('under a PATH with no Node the hooks record the Node this process runs on', async () => {
    vi.stubEnv('PATH', join(home, 'no-node'));
    const { runLocalPlan } = await import('../local-plan.js');

    await runLocalPlan({ replace: false, startDaemon: false, found: async (client) => client.name === 'copilot-cli' });

    expect(JSON.parse(readFileSync(copilotHookFile(), 'utf-8')).hooks.sessionStart[0].exec).toBe(process.execPath);
  });

  it('the local daemon\'s start failing inside the hold: its own error, the records as before, the folder gone, the lock free', async () => {
    const before = JSON.stringify({ version: 1, project: 'P', environmentUrl: 'https://e', owner: 'o@example.com', loginUrl: 'https://e', savedAt: 1 });
    writeFileSync(recordPath(), before);
    const connection = join(home, '.codemie', 'proxy-connection.json');
    const raw = JSON.stringify({ version: 1, profile: 'work', updatedAt: '2026-12-01T00:00:00.000Z' });
    writeFileSync(connection, raw);
    const { runLocalPlan } = await import('../local-plan.js');
    const { withDaemonLock } = await import('@/cli/commands/proxy/daemon-lock.js');

    const error = await runLocalPlan({ replace: true, startDaemon: true, found: async () => true }).catch((e: unknown) => e);

    expect((error as Error).message).toBe('Daemon failed to start within 5 seconds. Check logs: ~/.codemie/logs/');
    expect(readFileSync(recordPath(), 'utf-8')).toBe(before);
    expect(readFileSync(connection, 'utf-8')).toBe(raw);
    expect(existsSync(join(home, '.codemie', 'analytics'))).toBe(false);
    expect(await withDaemonLock(1_000, async () => 'free')).toBe('free');
  }, 60_000);

  it('on Windows, a replacement whose stop cannot prove the daemon: the stop\'s own error, not asked again by the undo', async () => {
    const standIn = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const hostPlatform = process.platform;
    try {
      writeFileSync(join(home, '.codemie', 'proxy-daemon.json'), JSON.stringify({
        pid: standIn.pid, port: 47132, url: 'http://127.0.0.1:47132', profile: 'work', gatewayKey: 'codemie-proxy',
        startedAt: new Date().toISOString(),
      }));
      const connection = join(home, '.codemie', 'proxy-connection.json');
      const raw = JSON.stringify({ version: 1, profile: 'work', updatedAt: '2026-12-01T00:00:00.000Z' });
      writeFileSync(connection, raw);
      // The daemon's port takes the request and gives no answer within the deadline.
      vi.stubGlobal('fetch', vi.fn(async () => {
        throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      }));
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const { runLocalPlan, LocalPlanUndoError } = await import('../local-plan.js');

      const error = await runLocalPlan({ replace: true, startDaemon: false, found: async () => true }).catch((e: unknown) => e);

      expect(error).not.toBeInstanceOf(LocalPlanUndoError);
      expect((error as Error).message).toBe(
        `Tool proxy-daemon failed: the process at pid ${standIn.pid} could not be confirmed as the proxy daemon (no answer on port 47132 within 5 s), ` +
          'so it was not stopped; if Task Manager shows it as node.exe running CodeMie, end it, else restart Windows; then run the command again'
      );
      expect(readFileSync(connection, 'utf-8')).toBe(raw);
      expect(existsSync(recordPath())).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', { value: hostPlatform });
      vi.unstubAllGlobals();
      standIn.kill('SIGKILL');
    }
  });

  it('a replacement removes the connection record and its undo puts it back', async () => {
    const connection = join(home, '.codemie', 'proxy-connection.json');
    const raw = JSON.stringify({ version: 1, profile: 'work', updatedAt: '2026-12-01T00:00:00.000Z' });
    writeFileSync(connection, raw);
    const { runLocalPlan } = await import('../local-plan.js');

    const run = await runLocalPlan({ replace: true, startDaemon: false, found: async (client) => client.name === 'copilot-cli' });
    expect(existsSync(connection)).toBe(false);

    await run.undo();
    expect(readFileSync(connection, 'utf-8')).toBe(raw);
    expect(existsSync(recordPath())).toBe(false);
  });
});
