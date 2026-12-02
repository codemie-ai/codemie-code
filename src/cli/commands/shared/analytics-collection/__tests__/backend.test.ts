import { describe, expect, it, vi } from 'vitest';
import { backendCollection } from '../backend.js';
import { BackendPolicy } from '@/agents/core/collection-policy.js';
import { FolderReportSource } from '../export-source.js';
import { dailyWindow } from '../../../analytics/sync/window.js';
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach } from 'vitest';
import { setUpHome, tearDownHome } from './stand.js';
import { ensureOtlpProxy } from '../../../proxy/otlp-cold-start.js';
import { startProxy } from '../../../proxy/start.js';
import { restartProxy } from '../../../proxy/restart.js';
import { PROXY_DOCTOR_GROUPS } from '../../../proxy/doctor/groups.js';
import type { DaemonState } from '../../../proxy/daemon-manager.js';
import { defaultSchedulerName, type JobCommand, type Scheduler } from '../../../analytics/sync/scheduler/index.js';
import type { SyncSettings } from '../../../analytics/sync/types.js';

// The session lines read the spool of the machine; the tests name what the queue holds.
const queue = vi.hoisted(() => ({ lines: [] as unknown[] }));
vi.mock('../../../proxy/session-lines.js', async (importActual) => ({
  ...(await importActual<typeof import('../../../proxy/session-lines.js')>()),
  projectSessionLines: async () => ({ lines: queue.lines, olderDaemon: false }),
}));

const STATE = { pid: 1, port: 4001, url: 'http://127.0.0.1:4001', profile: 'work', gatewayKey: 'gk' } as DaemonState;

describe('backendCollection', () => {
  const collection = backendCollection();

  it('collects under BackendPolicy and launches with ensureOtlpProxy', () => {
    expect(collection.hookPolicy()).toBeInstanceOf(BackendPolicy);
    expect(collection.launcher).toBe(ensureOtlpProxy);
  });

  it('exports the analytics folder beside the JSON report', () => {
    expect(collection.exportSource()).toBeInstanceOf(FolderReportSource);
  });

  describe('with an old analytics folder', () => {
    const NOW = new Date('2026-10-29T12:00:00.000Z');
    const input = () => ({ window: dailyWindow(NOW, null, 7), email: 'Jane.Doe@x.com', includeExternal: false, now: NOW });
    let home: string;
    beforeEach(() => {
      home = setUpHome();
      vi.resetModules();
    });
    afterEach(async () => {
      await tearDownHome(home);
    });

    it('yields the folder\'s OTLP file for a session in the window', async () => {
      const folder = join(home, 'analytics', 'sessions');
      mkdirSync(folder, { recursive: true });
      const file = join(folder, 's1.hooks.jsonl');
      writeFileSync(file, `${JSON.stringify({ resourceLogs: [] })}\n`);
      const written = new Date(NOW.getTime() - 24 * 60 * 60 * 1000);
      utimesSync(file, written, written);

      const { backendCollection: fresh } = await import('../backend.js');
      const files = await fresh().exportSource().build(input());

      expect(files?.some((f) => f.fileName.endsWith('.otlp.jsonl.gz'))).toBe(true);
    });

    it('yields nothing for an absent folder and no session', async () => {
      const { backendCollection: fresh } = await import('../backend.js');
      const files = await fresh().exportSource().build(input());

      expect((files ?? []).some((f) => f.fileName.endsWith('.otlp.jsonl.gz'))).toBe(false);
    });
  });

  it('installs no step, no settings field and no summary line', () => {
    const resolveNode = async (): Promise<string> => {
      throw new Error('the backend plan resolves no Node');
    };
    expect(collection.install.steps({ webhookUrl: 'https://x', format: 'json', includeExternal: 'never', at: '03:00' }, resolveNode)).toEqual([]);
    expect(collection.install.settingsExtras({ node: '/usr/bin/node', entry: '/opt/codemie.js' }, false)).toEqual({});
    expect(collection.install.settingsExtras({ node: '/usr/bin/node', entry: '/opt/codemie.js' }, true)).toEqual({});
    expect(collection.install.conclude([])).toEqual({ summary: [] });
  });

  it('registers the install\'s own command, resolving no Node', async () => {
    const cmd: JobCommand = { node: '/usr/bin/node', entry: '/opt/bin/codemie.js', args: ['analytics', 'sync', 'run', '--scheduled'], env: {} };
    const resolveNode = vi.fn(async () => '/other/node');
    await expect(collection.install.jobCommand(cmd, resolveNode, false)).resolves.toEqual(cmd);
    await expect(collection.install.jobCommand(cmd, resolveNode, true)).resolves.toEqual(cmd);
    expect(resolveNode).not.toHaveBeenCalled();
  });

  it('uninstalls the saved or default job name without a search, and prints base\'s one line', async () => {
    const find = async (): Promise<never> => {
      throw new Error('the backend plan searches no job');
    };
    await expect(collection.uninstall.jobNames({ webhookUrl: 'https://x', format: 'json', includeExternal: 'never', at: '03:00', taskName: 'mine' }, find))
      .resolves.toEqual([{ name: 'mine', seen: false }]);
    await expect(collection.uninstall.jobNames(null, find)).resolves.toEqual([{ name: defaultSchedulerName(process.platform), seen: false }]);
    const asked = [{ name: 'mine', seen: false }];
    expect(collection.uninstall.summary({ asked, jobs: ['mine'], settings: false })).toEqual(['  The OS job and the sync settings were removed.']);
    expect(collection.uninstall.summary({ asked, jobs: [], settings: true })).toEqual(['  The OS job and the sync settings were removed.']);
    expect(collection.uninstall.summary({ asked, jobs: [], settings: false })).toEqual([]);
  });

  it('tears down by the uninstall removal alone, prints no status line, guards nothing and leaves nothing before a connect', async () => {
    const removeInstall = vi.fn(async () => undefined);
    await collection.teardown(removeInstall);
    expect(removeInstall).toHaveBeenCalledOnce();
    expect(collection.statusLines({ job: {} as Scheduler, settings: {} as SyncSettings, resolveIdentity: async () => 'jane.doe@x.com' })).toEqual([]);
    expect(() => collection.guardProxyCommand('disconnect')).not.toThrow();
    const leave = await collection.beforeConnect({ targets: ['vscode'], yes: false });
    expect(leave).not.toBeNull();
    await expect(leave?.finish()).resolves.toBeUndefined();
    await expect(leave?.restore()).resolves.toBeUndefined();
  });

  it('starts and restarts the daemon with the proxy commands', () => {
    expect(collection.daemon.start).toBe(startProxy);
    expect(collection.daemon.restart).toBe(restartProxy);
  });

  it('diagnoses with the proxy commands as remedies and every display group', async () => {
    const { doctor } = collection;
    expect(doctor.remedies.connect()).toBe('codemie proxy connect');
    expect(doctor.remedies.connect('--claude-desktop')).toBe('codemie proxy connect --claude-desktop');
    expect(doctor.remedies.disconnect('--vscode-claude-code')).toBe('codemie proxy disconnect --vscode-claude-code');
    expect(doctor.remedies.start).toBe('codemie proxy start');
    expect(doctor.remedies.restart).toBe('codemie proxy restart');
    expect(doctor.groups).toBe(PROXY_DOCTOR_GROUPS);
    // The extra sections are the analytics-project report's and one `sessions` section per queued session.
    queue.lines = [];
    expect((await doctor.extraSections()).every((section) => section.id === 'analytics-project')).toBe(true);
    queue.lines = [{ id: 's1', mode: 'project', project: 'acme', environment: null, lastDeliveryAt: null, state: 'not_sent' }];
    const sections = await doctor.extraSections();
    expect(sections.filter((section) => section.id === 'sessions')).toHaveLength(1);
    expect(sections.every((section) => section.id === 'analytics-project' || section.id === 'sessions')).toBe(true);
    queue.lines = [];
    expect(doctor.daemonLabel(STATE)).toBe('profile work');
    expect(doctor.nextSteps('stop')).toEqual(['codemie proxy start']);
    expect(doctor.nextSteps('status')).toEqual(['codemie proxy start']);
    expect(doctor.authProbe(true)).toBe(true);
    expect(doctor.authProbe(false)).toBe(false);
    expect(doctor.statusLines(STATE)).toEqual([
      '  Client keys: gk.<client> — written by codemie proxy connect',
      '  Profile: work',
    ]);
    await expect(doctor.deliveryHealth({ json: false })).resolves.toEqual({
      lines: ['Delivery health — run: codemie proxy doctor'],
    });
  });
});
