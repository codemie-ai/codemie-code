import { resolve } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const RECORDED_NODE = resolve('recorded', 'bin', 'node');
const { resolveRecordedNode } = vi.hoisted(() => ({ resolveRecordedNode: vi.fn() }));
vi.mock('@/utils/recorded-node.js', () => ({ resolveRecordedNode }));
beforeEach(() => {
  resolveRecordedNode.mockReset().mockResolvedValue(RECORDED_NODE);
});

import { SyncGitError, SyncIdentityMissingError, SyncSchedulerUnsupportedError } from '@/utils/errors.js';
import { getCodemiePath } from '@/utils/paths.js';

import { runInstall } from '../install.js';
import type { InstallDeps } from '../install.js';
import { defaultSchedulerName, manualRemoveCommand } from '../scheduler/index.js';
import type { JobCommand, RegisterResult, SavedJobDefinition, Scheduler } from '../scheduler/index.js';
import { gitHint } from '../targets/git-client.js';
import type { InstallOptions } from '../types.js';

const FAKE_WEBHOOK = 'https://hooks.example.invalid/abc?sig=SUPERSECRET123';
const FAKE_GIT_REPO = 'https://example.invalid/team/repo.git';

function makeScheduler(overrides: Partial<Scheduler> = {}): Scheduler {
  return {
    preflight: vi.fn(async () => {}),
    register: vi.fn(async (): Promise<RegisterResult> => ({})),
    unregister: vi.fn(async () => ({ removed: false })),
    query: vi.fn(async () => 'disabled' as const),
    exists: vi.fn(async () => 'absent' as const),
    saveDefinition: vi.fn(async () => null),
    restoreDefinition: vi.fn(async () => {}),
    command: vi.fn(async () => null),
    ...overrides,
  };
}

/** The command of a job whose argv is `[node, entry, ...args]`; `null` stays unreadable. */
function asCommand(argv: string[] | null): JobCommand | null {
  return argv === null ? null : { node: argv[0], entry: argv[1], args: argv.slice(2), env: {} };
}

const CLI_ARGS = ['/usr/bin/node', '/home/dev/.codemie/bin/codemie.js', 'analytics', 'sync', 'run', '--scheduled'];
const FOREIGN_ARGS = ['/usr/bin/node', 'other.exe'];
const COLLECTOR_ARGS = ['/usr/bin/node', 'collect.js'];

/** A scheduler job that exists, is enabled and runs the CLI's scheduled sync. */
const CLI_JOB: Partial<Scheduler> = {
  exists: vi.fn(async () => 'present' as const),
  command: vi.fn(async () => asCommand(CLI_ARGS)),
  query: vi.fn(async () => 'enabled' as const),
};

/** A scheduler job that exists and runs something else. */
function foreignJob(args: string[] | null = FOREIGN_ARGS, extra: Partial<Scheduler> = {}): Partial<Scheduler> {
  return { exists: vi.fn(async () => 'present' as const), command: vi.fn(async () => asCommand(args)), query: vi.fn(async () => 'enabled' as const), ...extra };
}

interface Harness {
  deps: InstallDeps;
  printed: string[];
  scheduler: Scheduler;
  writeSettings: ReturnType<typeof vi.fn>;
  deleteSettings: ReturnType<typeof vi.fn>;
  restoreSettingsRaw: ReturnType<typeof vi.fn>;
  saveUserEmail: ReturnType<typeof vi.fn>;
  promptEmail: ReturnType<typeof vi.fn>;
  testGitPush: ReturnType<typeof vi.fn>;
  removeWorkingCopy: ReturnType<typeof vi.fn>;
}

function makeDeps(overrides: Partial<InstallDeps> & { scheduler?: Scheduler } = {}): Harness {
  const printed: string[] = [];
  const scheduler = overrides.scheduler ?? makeScheduler();
  const writeSettings = vi.fn(async () => {});
  const deleteSettings = vi.fn(async () => true);
  const restoreSettingsRaw = vi.fn(async () => {});
  const saveUserEmail = vi.fn(async () => {});
  const promptEmail = vi.fn(async () => 'dev@example.com');
  const testGitPush = vi.fn(async () => {});
  const removeWorkingCopy = vi.fn(async () => {});

  const deps: InstallDeps = {
    schedulerFor: () => scheduler,
    writeSettings,
    deleteSettings,
    readSettingsRaw: async () => null,
    restoreSettingsRaw,
    resolveIdentity: async () => 'dev@example.com',
    isTTY: false,
    promptEmail,
    promptTaskName: async () => '',
    confirmOverwrite: async () => false,
    saveUserEmail,
    collectorDirExists: () => false,
    resolveJobCommand: async () => ({
      node: '/usr/bin/node',
      entry: '/home/dev/.codemie/bin/codemie.js',
      args: ['analytics', 'sync', 'run', '--scheduled'],
      env: {},
    }),
    testGitPush,
    removeWorkingCopy,
    print: (line: string): void => {
      printed.push(line);
    },
    localFolder: async () => ({ kind: 'json', summary: [] }),
    ...overrides,
  };

  return { deps, printed, scheduler, writeSettings, deleteSettings, restoreSettingsRaw, saveUserEmail, promptEmail, testGitPush, removeWorkingCopy };
}

const VALID_OPTS: InstallOptions = { webhook: FAKE_WEBHOOK };
const VALID_GIT_OPTS: InstallOptions = { gitRepo: FAKE_GIT_REPO };

describe('runInstall', () => {
  it('fails before any scheduler call on a bad option', async () => {
    const { deps, scheduler, writeSettings } = makeDeps();

    const code = await runInstall({}, deps);

    expect(code).toBe(1);
    expect(scheduler.preflight).not.toHaveBeenCalled();
    expect(scheduler.register).not.toHaveBeenCalled();
    expect(writeSettings).not.toHaveBeenCalled();
  });

  it('writes nothing when the platform is unsupported', async () => {
    const scheduler = makeScheduler({
      preflight: vi.fn(async () => {
        throw new SyncSchedulerUnsupportedError('codemie analytics sync install is not supported on platform "freebsd".');
      }),
    });
    const { deps, writeSettings, deleteSettings } = makeDeps({ scheduler });

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(1);
    expect(scheduler.register).not.toHaveBeenCalled();
    expect(writeSettings).not.toHaveBeenCalled();
    expect(deleteSettings).not.toHaveBeenCalled();
  });

  it('fails with instructions and registers nothing when no email and no TTY', async () => {
    const { deps, scheduler, writeSettings, promptEmail, printed } = makeDeps({
      resolveIdentity: async () => {
        throw new SyncIdentityMissingError();
      },
      isTTY: false,
    });

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(1);
    expect(promptEmail).not.toHaveBeenCalled();
    expect(scheduler.register).not.toHaveBeenCalled();
    expect(writeSettings).not.toHaveBeenCalled();
    expect(printed.join('\n')).toMatch(/email/i);
  });

  it('prompts for email, validates and saves it, then registers when TTY and no email configured', async () => {
    const { deps, scheduler, writeSettings, promptEmail, saveUserEmail } = makeDeps({
      resolveIdentity: async () => {
        throw new SyncIdentityMissingError();
      },
      isTTY: true,
    });

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(0);
    expect(promptEmail).toHaveBeenCalledTimes(1);
    expect(saveUserEmail).toHaveBeenCalledWith('dev@example.com');
    expect(scheduler.register).toHaveBeenCalledTimes(1);
    expect(writeSettings).toHaveBeenCalledTimes(1);
  });

  it('deletes the just-written settings and exits 1 when register throws', async () => {
    const scheduler = makeScheduler({
      register: vi.fn(async () => {
        throw new Error('launchctl bootstrap failed: boom');
      }),
    });
    const { deps, writeSettings, deleteSettings } = makeDeps({ scheduler });

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(1);
    expect(writeSettings).toHaveBeenCalledTimes(1);
    expect(deleteSettings).toHaveBeenCalledTimes(1);
  });

  it('restores the previous settings and re-registers the previous job when register throws', async () => {
    const previousRaw = JSON.stringify({ webhookUrl: 'https://old.example.invalid/x?sig=OLD', at: '05:30' });
    const register = vi
      .fn<Scheduler['register']>()
      .mockRejectedValueOnce(new Error('schtasks /Create failed: access denied'))
      .mockResolvedValueOnce({});
    const scheduler = makeScheduler({ register, ...CLI_JOB });
    const { deps, deleteSettings, restoreSettingsRaw, printed } = makeDeps({
      scheduler,
      readSettingsRaw: async () => previousRaw,
    });

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(1);
    expect(restoreSettingsRaw).toHaveBeenCalledWith(previousRaw);
    expect(deleteSettings).not.toHaveBeenCalled();
    expect(register).toHaveBeenLastCalledWith(expect.anything(), '05:30');
    const output = printed.join('\n');
    expect(output).toContain('Install failed: schtasks /Create failed: access denied');
    expect(output).toContain(`previous settings and daily job (${defaultSchedulerName(process.platform)} at 05:30 local) were restored`);
  });

  it('says delivery is stopped when the previous job cannot be registered again', async () => {
    const scheduler = makeScheduler({
      register: vi.fn(async () => {
        throw new Error('systemctl --user enable --now failed: boom');
      }),
      ...CLI_JOB,
    });
    const { deps, restoreSettingsRaw, printed } = makeDeps({
      scheduler,
      readSettingsRaw: async () => JSON.stringify({ webhookUrl: 'https://old.example.invalid/x' }),
    });

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(1);
    expect(restoreSettingsRaw).toHaveBeenCalledTimes(1);
    expect(printed.join('\n')).toContain('Daily delivery may be stopped on this machine until install succeeds.');
  });

  it('restores the previous settings and also the job when writing the new settings fails', async () => {
    const scheduler = makeScheduler({ ...CLI_JOB });
    const previousRaw = JSON.stringify({ webhookUrl: 'https://old.example.invalid/x' });
    const { deps, restoreSettingsRaw } = makeDeps({
      scheduler,
      readSettingsRaw: async () => previousRaw,
      writeSettings: vi.fn(async () => {
        throw new Error('EACCES: permission denied');
      }),
    });

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(1);
    expect(restoreSettingsRaw).toHaveBeenCalledWith(previousRaw);
    expect(scheduler.register).toHaveBeenCalledWith(expect.anything(), '03:00');
  });

  it('removes the half-registered job files when register throws', async () => {
    const scheduler = makeScheduler({
      register: vi.fn(async () => {
        throw new Error('systemctl --user enable --now failed: boom');
      }),
      ...CLI_JOB,
    });
    const { deps } = makeDeps({ scheduler });

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(1);
    // Once before register (replace any old job), once in the rollback.
    expect(scheduler.unregister).toHaveBeenCalledTimes(2);
  });

  it('reports the register error even when the rollback itself fails', async () => {
    const scheduler = makeScheduler({
      register: vi.fn(async () => {
        throw new Error('launchctl bootstrap failed: boom');
      }),
    });
    const { deps, printed } = makeDeps({
      scheduler,
      deleteSettings: vi.fn(async () => {
        throw new Error('EACCES: settings');
      }),
    });

    await expect(runInstall(VALID_OPTS, deps)).resolves.toBe(1);
    expect(printed.join('\n')).toContain('launchctl bootstrap failed: boom');
  });

  it('fails with a redacted message and registers nothing when writing settings fails', async () => {
    const { deps, scheduler, printed } = makeDeps({
      writeSettings: vi.fn(async () => {
        throw new Error('ENOSPC writing settings for https://hooks.example.invalid/abc?sig=SUPERSECRET123');
      }),
    });

    await expect(runInstall(VALID_OPTS, deps)).resolves.toBe(1);
    expect(scheduler.register).not.toHaveBeenCalled();
    const output = printed.join('\n');
    expect(output).toMatch(/Install failed/);
    expect(output).not.toContain('SUPERSECRET123');
  });

  it('fails without writing settings when removing the previous job throws', async () => {
    const scheduler = makeScheduler({
      unregister: vi.fn(async () => {
        throw new Error('EACCES: LaunchAgents');
      }),
      ...CLI_JOB,
    });
    const { deps, writeSettings, printed } = makeDeps({ scheduler });

    await expect(runInstall(VALID_OPTS, deps)).resolves.toBe(1);
    expect(writeSettings).not.toHaveBeenCalled();
    expect(printed.join('\n')).toMatch(/Install failed: EACCES: LaunchAgents/);
  });

  it('says the standalone collector job was taken over and its folder can be deleted, without touching the marker', async () => {
    const { schedulerFor } = makeNamedSchedulers({ [DEFAULT_NAME]: foreignJob(COLLECTOR_ARGS) });
    const { deps, printed } = makeDeps({ schedulerFor, collectorDirExists: () => true });

    const code = await runInstall({ ...VALID_OPTS, force: true }, deps);

    expect(code).toBe(0);
    const output = printed.join('\n');
    expect(output).toMatch(/taken over/i);
    expect(output).toMatch(/can be deleted/i);
    expect(output).toContain(getCodemiePath('codemie-onboarding'));
  });

  it('prints a summary with defaults, the webhook host only, email, and the run/status hints, and masks the signature', async () => {
    const { deps, printed } = makeDeps();

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(0);
    const output = printed.join('\n');
    expect(output).toContain('03:00');
    expect(output).toContain('7 days (default)');
    expect(output).toContain('never');
    expect(output).toContain('hooks.example.invalid');
    expect(output).toContain('dev@example.com');
    expect(output).toContain('sync run');
    expect(output).toContain('sync status');
    expect(output).not.toContain('sig=');
    expect(output).not.toContain('SUPERSECRET123');
  });

  it('prints the explicit lookback (not "default") when --lookback-days is given', async () => {
    const { deps, printed } = makeDeps();

    const code = await runInstall({ webhook: FAKE_WEBHOOK, lookbackDays: '14' }, deps);

    expect(code).toBe(0);
    const output = printed.join('\n');
    expect(output).toContain('14 days');
    expect(output).not.toContain('14 days (default)');
  });

  it('prints the linger warning when register reports one', async () => {
    const scheduler = makeScheduler({
      register: vi.fn(async (): Promise<RegisterResult> => ({ lingerWarning: 'loginctl enable-linger failed: boom' })),
    });
    const { deps, printed } = makeDeps({ scheduler });

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(0);
    expect(printed.join('\n')).toMatch(/loginctl enable-linger failed/);
  });

  it('prints the variable warning when register reports one', async () => {
    const scheduler = makeScheduler({
      register: vi.fn(async (): Promise<RegisterResult> => ({ envWarning: 'CODEMIE_HOME is not passed to the Windows job; the job runs without it' })),
    });
    const { deps, printed } = makeDeps({ scheduler });

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(0);
    expect(printed.slice(-2)).toEqual(['', 'Warning: CODEMIE_HOME is not passed to the Windows job; the job runs without it']);
  });
});

describe('runInstall — git target test push', () => {
  it('test-pushes the git target with the resolved email before touching the scheduler, then registers', async () => {
    const { deps, scheduler, testGitPush, writeSettings } = makeDeps({ scheduler: makeScheduler({ ...CLI_JOB }) });

    const code = await runInstall(VALID_GIT_OPTS, deps);

    expect(code).toBe(0);
    expect(testGitPush).toHaveBeenCalledTimes(1);
    expect(testGitPush).toHaveBeenCalledWith({ repoUrl: FAKE_GIT_REPO }, 'dev@example.com');
    expect(scheduler.unregister).toHaveBeenCalled();
    expect(writeSettings).toHaveBeenCalledTimes(1);
    expect(scheduler.register).toHaveBeenCalledTimes(1);
  });

  it('fails with the auth hint, removes the working copy, and registers nothing when the test push rejects with an auth SyncGitError', async () => {
    const testGitPush = vi.fn(async () => {
      throw new SyncGitError('Authentication failed for repo', 'auth');
    });
    const { deps, scheduler, writeSettings, removeWorkingCopy, printed } = makeDeps({ testGitPush });

    const code = await runInstall(VALID_GIT_OPTS, deps);

    expect(code).toBe(1);
    const output = printed.join('\n');
    expect(output).toContain(gitHint('auth'));
    expect(scheduler.unregister).not.toHaveBeenCalled();
    expect(writeSettings).not.toHaveBeenCalled();
    expect(scheduler.register).not.toHaveBeenCalled();
    expect(removeWorkingCopy).toHaveBeenCalledTimes(1);
    expect(testGitPush).toHaveBeenCalledTimes(1);
  });

  it('never calls testGitPush or removeWorkingCopy for a webhook-only install', async () => {
    const { deps, testGitPush, removeWorkingCopy } = makeDeps();

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(0);
    expect(testGitPush).not.toHaveBeenCalled();
    expect(removeWorkingCopy).not.toHaveBeenCalled();
  });

  it('prints the redacted repository, branch and path in the summary on a successful git install', async () => {
    const { deps, printed } = makeDeps();

    const code = await runInstall({ gitRepo: FAKE_GIT_REPO, gitBranch: 'reports', gitPath: 'analytics' }, deps);

    expect(code).toBe(0);
    const output = printed.join('\n');
    expect(output).toContain('Repository:');
    expect(output).toContain(FAKE_GIT_REPO);
    expect(output).toContain('reports');
    expect(output).toContain('analytics');
  });
});

/** Name-aware scheduler stub: one scheduler per job name, created on first use. */
function makeNamedSchedulers(configure: Record<string, Partial<Scheduler>> = {}): {
  schedulerFor: (name: string) => Scheduler;
  byName: Map<string, Scheduler>;
} {
  const byName = new Map<string, Scheduler>();
  const schedulerFor = (name: string): Scheduler => {
    let scheduler = byName.get(name);
    if (scheduler === undefined) {
      scheduler = makeScheduler(configure[name]);
      byName.set(name, scheduler);
    }
    return scheduler;
  };
  return { schedulerFor, byName };
}

const CUSTOM_NAME = 'my-custom-task';
const OLD_CUSTOM_NAME = 'old-custom-task';
const DEFAULT_NAME = defaultSchedulerName(process.platform);

function expectNothingChanged(harness: Harness, byName: Map<string, Scheduler>): void {
  expect(harness.writeSettings).not.toHaveBeenCalled();
  expect(harness.deleteSettings).not.toHaveBeenCalled();
  expect(harness.restoreSettingsRaw).not.toHaveBeenCalled();
  for (const scheduler of byName.values()) {
    expect(scheduler.unregister).not.toHaveBeenCalled();
    expect(scheduler.register).not.toHaveBeenCalled();
  }
}

describe('runInstall — overwrite guard for --task-name', () => {
  it('refuses without --force, prints the warning and changes nothing when a foreign task exists', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers({ [CUSTOM_NAME]: foreignJob() });
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(1);
    const output = harness.printed.join('\n');
    expect(output).toContain(`The following task already exists and will be deleted and overwritten by this one: ${CUSTOM_NAME}`);
    expect(output).toContain('Re-run with --force');
    expectNothingChanged(harness, byName);
  });

  it('refuses without --force when the presence check is unknown', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers({ [CUSTOM_NAME]: { exists: vi.fn(async () => 'unknown' as const) } });
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(1);
    expect(harness.printed.join('\n')).toContain(`Could not check whether a scheduler task named "${CUSTOM_NAME}" already exists`);
    expectNothingChanged(harness, byName);
  });

  it('treats a throwing presence check like unknown', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers({
      [CUSTOM_NAME]: {
        exists: vi.fn(async () => {
          throw new Error('probe failed');
        })
      }
    });
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(1);
    expectNothingChanged(harness, byName);
  });

  it('goes ahead with --force, still printing the warning, and saves the custom name', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers({ [CUSTOM_NAME]: { exists: vi.fn(async () => 'present' as const) } });
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME, force: true }, harness.deps);

    expect(code).toBe(0);
    expect(harness.printed.join('\n')).toContain('will be deleted and overwritten');
    expect(harness.writeSettings).toHaveBeenCalledWith(expect.objectContaining({ taskName: CUSTOM_NAME }));
    expect(byName.get(CUSTOM_NAME)?.register).toHaveBeenCalledTimes(1);
  });

  it('proceeds silently when no task with that name exists', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers();
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(0);
    expect(harness.printed.join('\n')).not.toContain('overwritten');
    expect(byName.get(CUSTOM_NAME)?.register).toHaveBeenCalledTimes(1);
  });

  it('does not ask when --task-name is given on a terminal: the flag needs --force', async () => {
    const confirmOverwrite = vi.fn(async () => true);
    const { schedulerFor, byName } = makeNamedSchedulers({ [CUSTOM_NAME]: { exists: vi.fn(async () => 'present' as const) } });
    const harness = makeDeps({ schedulerFor, isTTY: true, confirmOverwrite });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(1);
    expect(confirmOverwrite).not.toHaveBeenCalled();
    expectNothingChanged(harness, byName);
  });

  it('overwrites a foreign task when a name typed at the prompt is confirmed', async () => {
    const confirmOverwrite = vi.fn(async () => true);
    const { schedulerFor, byName } = makeNamedSchedulers({ [CUSTOM_NAME]: { exists: vi.fn(async () => 'present' as const) } });
    const harness = makeDeps({ schedulerFor, isTTY: true, promptTaskName: async () => CUSTOM_NAME, confirmOverwrite });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(0);
    expect(confirmOverwrite).toHaveBeenCalledWith(CUSTOM_NAME);
    expect(byName.get(CUSTOM_NAME)?.register).toHaveBeenCalledTimes(1);
  });

  it('cancels and changes nothing when the prompted overwrite is declined', async () => {
    const confirmOverwrite = vi.fn(async () => false);
    const { schedulerFor, byName } = makeNamedSchedulers({ [CUSTOM_NAME]: { exists: vi.fn(async () => 'present' as const) } });
    const harness = makeDeps({ schedulerFor, isTTY: true, promptTaskName: async () => CUSTOM_NAME, confirmOverwrite });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(1);
    expect(confirmOverwrite).toHaveBeenCalledTimes(1);
    expect(harness.printed.join('\n')).toContain('Install cancelled');
    expectNothingChanged(harness, byName);
  });

  it('skips the presence check when the name equals the saved name', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers({ [CUSTOM_NAME]: { ...CLI_JOB } });
    const harness = makeDeps({
      schedulerFor,
      readSettingsRaw: async () => JSON.stringify({ webhookUrl: 'https://old.example.invalid/x', taskName: CUSTOM_NAME })
    });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(0);
    expect(harness.printed.join('\n')).not.toContain('overwritten');
    expect(byName.get(CUSTOM_NAME)?.register).toHaveBeenCalledTimes(1);
  });

  it('still checks presence when the saved name differs from the chosen one', async () => {
    const exists = vi.fn(async () => 'present' as const);
    const { schedulerFor, byName } = makeNamedSchedulers({ [CUSTOM_NAME]: { exists } });
    const harness = makeDeps({
      schedulerFor,
      readSettingsRaw: async () => JSON.stringify({ webhookUrl: 'https://old.example.invalid/x', taskName: OLD_CUSTOM_NAME })
    });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(1);
    expect(exists).toHaveBeenCalled();
    expectNothingChanged(harness, byName);
  });

  it('rejects an invalid --task-name before touching anything', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers();
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall({ ...VALID_OPTS, taskName: '../evil' }, harness.deps);

    expect(code).toBe(1);
    expect(harness.printed.join('\n')).toContain('Install failed');
    expectNothingChanged(harness, byName);
  });
});

describe('runInstall — default name is not saved', () => {
  it('does not store taskName when --task-name equals the platform default and it is a CLI job', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers({ [DEFAULT_NAME]: { ...CLI_JOB } });
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall({ ...VALID_OPTS, taskName: DEFAULT_NAME }, harness.deps);

    expect(code).toBe(0);
    expect(harness.printed.join('\n')).not.toContain('overwritten');
    const written = harness.writeSettings.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(written).not.toHaveProperty('taskName');
    expect(byName.get(DEFAULT_NAME)?.register).toHaveBeenCalledTimes(1);
  });

  it('keeps the default and stores no name when the prompt answer is empty', async () => {
    const promptTaskName = vi.fn(async () => '');
    const { schedulerFor } = makeNamedSchedulers();
    const harness = makeDeps({ schedulerFor, isTTY: true, promptTaskName });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(0);
    expect(promptTaskName).toHaveBeenCalledWith(DEFAULT_NAME);
    expect(harness.writeSettings.mock.calls[0]?.[0] as Record<string, unknown>).not.toHaveProperty('taskName');
  });

  it('never prompts when --task-name is given', async () => {
    const promptTaskName = vi.fn(async () => '');
    const { schedulerFor } = makeNamedSchedulers();
    const harness = makeDeps({ schedulerFor, isTTY: true, promptTaskName });

    await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(promptTaskName).not.toHaveBeenCalled();
  });
});

describe('runInstall — replacing and restoring jobs under saved names', () => {
  const previousRaw = JSON.stringify({
    webhookUrl: 'https://old.example.invalid/x?sig=OLD',
    at: '05:30',
    taskName: OLD_CUSTOM_NAME
  });
  const enabled = CLI_JOB;

  it('unregisters both owned names before registering the new name', async () => {
    const calls: string[] = [];
    const track = (name: string): Partial<Scheduler> => ({
      ...CLI_JOB,
      unregister: vi.fn(async () => {
        calls.push(`unregister:${name}`);
        return { removed: true };
      }),
      register: vi.fn(async (): Promise<RegisterResult> => {
        calls.push(`register:${name}`);
        return {};
      })
    });
    const { schedulerFor } = makeNamedSchedulers({
      [OLD_CUSTOM_NAME]: track(OLD_CUSTOM_NAME),
      [DEFAULT_NAME]: track(DEFAULT_NAME),
      [CUSTOM_NAME]: { ...track(CUSTOM_NAME), exists: vi.fn(async () => 'absent' as const) }
    });
    const harness = makeDeps({ schedulerFor, readSettingsRaw: async () => previousRaw });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME, force: true }, harness.deps);

    expect(code).toBe(0);
    expect(calls).toEqual([`unregister:${OLD_CUSTOM_NAME}`, `unregister:${DEFAULT_NAME}`, `register:${CUSTOM_NAME}`]);
  });

  it('re-registers every previously enabled job under its own name and schedule when registration fails', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers({
      [OLD_CUSTOM_NAME]: { ...enabled },
      [DEFAULT_NAME]: { ...enabled },
      [CUSTOM_NAME]: {
        register: vi.fn(async () => {
          throw new Error('launchctl bootstrap failed: boom');
        })
      }
    });
    const harness = makeDeps({ schedulerFor, readSettingsRaw: async () => previousRaw });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME, force: true }, harness.deps);

    expect(code).toBe(1);
    expect(byName.get(CUSTOM_NAME)?.unregister).toHaveBeenCalledTimes(1); // rollback of the new name
    expect(harness.restoreSettingsRaw).toHaveBeenCalledWith(previousRaw);
    expect(byName.get(OLD_CUSTOM_NAME)?.register).toHaveBeenCalledWith(expect.anything(), '05:30');
    expect(byName.get(DEFAULT_NAME)?.register).toHaveBeenCalledWith(expect.anything(), '05:30');
    const output = harness.printed.join('\n');
    expect(output).toContain(`${OLD_CUSTOM_NAME} at 05:30 local`);
    expect(output).toContain(`${DEFAULT_NAME} at 05:30 local`);
  });

  it('restores only the jobs that were enabled', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers({
      [OLD_CUSTOM_NAME]: { ...enabled },
      [CUSTOM_NAME]: {
        register: vi.fn(async () => {
          throw new Error('boom');
        })
      }
    });
    const harness = makeDeps({ schedulerFor, readSettingsRaw: async () => previousRaw });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME, force: true }, harness.deps);

    expect(code).toBe(1);
    expect(byName.get(OLD_CUSTOM_NAME)?.register).toHaveBeenCalledTimes(1);
    expect(byName.get(DEFAULT_NAME)?.register).not.toHaveBeenCalled();
  });

  it('ignores an invalid saved name: candidates are the chosen and default names, and a foreign default is kept', async () => {
    const calls: string[] = [];
    const { schedulerFor, byName } = makeNamedSchedulers({
      [DEFAULT_NAME]: foreignJob(FOREIGN_ARGS, {
        unregister: vi.fn(async () => {
          calls.push(`unregister:${DEFAULT_NAME}`);
          return true;
        })
      })
    });
    const harness = makeDeps({
      schedulerFor,
      readSettingsRaw: async () => JSON.stringify({ webhookUrl: 'https://old.example.invalid/x', taskName: '../../etc/evil' })
    });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(0);
    expect([...byName.keys()].sort()).toEqual([CUSTOM_NAME, DEFAULT_NAME].sort());
    expect(calls).toEqual([]);
    expect(byName.get(DEFAULT_NAME)?.register).not.toHaveBeenCalled();
  });
});

describe('runInstall — classifying jobs by what they run', () => {
  const recordRaw = JSON.stringify({ webhookUrl: 'https://old.example.invalid/x' });

  function trackUnregister(calls: string[], name: string, base: Partial<Scheduler>): Partial<Scheduler> {
    return {
      ...base,
      unregister: vi.fn(async () => {
        calls.push(`unregister:${name}`);
        return { removed: true };
      })
    };
  }

  it('keeps a foreign default when a flag name is installed, and exits 0', async () => {
    const calls: string[] = [];
    const { schedulerFor, byName } = makeNamedSchedulers({ [DEFAULT_NAME]: trackUnregister(calls, DEFAULT_NAME, foreignJob()) });
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(0);
    expect(calls).not.toContain(`unregister:${DEFAULT_NAME}`);
    expect(byName.get(CUSTOM_NAME)?.register).toHaveBeenCalledTimes(1);
  });

  it('keeps a foreign default when the name is typed at the prompt', async () => {
    const calls: string[] = [];
    const { schedulerFor, byName } = makeNamedSchedulers({ [DEFAULT_NAME]: trackUnregister(calls, DEFAULT_NAME, foreignJob()) });
    const harness = makeDeps({ schedulerFor, isTTY: true, promptTaskName: async () => CUSTOM_NAME });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(0);
    expect(calls).not.toContain(`unregister:${DEFAULT_NAME}`);
    expect(byName.get(CUSTOM_NAME)?.register).toHaveBeenCalledTimes(1);
  });

  it('keeps a collector default (it runs collect.js, not the scheduled sync)', async () => {
    const calls: string[] = [];
    const { schedulerFor } = makeNamedSchedulers({ [DEFAULT_NAME]: trackUnregister(calls, DEFAULT_NAME, foreignJob(COLLECTOR_ARGS)) });
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(0);
    expect(calls).toEqual([]);
  });

  it('unregisters an unreadable default when the settings record has no taskName', async () => {
    const calls: string[] = [];
    const { schedulerFor } = makeNamedSchedulers({ [DEFAULT_NAME]: trackUnregister(calls, DEFAULT_NAME, foreignJob(null)) });
    const harness = makeDeps({ schedulerFor, readSettingsRaw: async () => recordRaw });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(0);
    expect(calls).toEqual([`unregister:${DEFAULT_NAME}`]);
  });

  it('unregisters an unreadable job under the saved custom taskName and does not report it kept', async () => {
    const calls: string[] = [];
    const { schedulerFor } = makeNamedSchedulers({
      [OLD_CUSTOM_NAME]: trackUnregister(calls, OLD_CUSTOM_NAME, foreignJob(null)),
    });
    const harness = makeDeps({
      schedulerFor,
      readSettingsRaw: async () => JSON.stringify({ webhookUrl: 'https://old.example.invalid/x', taskName: OLD_CUSTOM_NAME }),
    });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(0);
    expect(calls).toEqual([`unregister:${OLD_CUSTOM_NAME}`]);
    expect(harness.printed.join('\n')).not.toContain(`Kept existing task "${OLD_CUSTOM_NAME}"`);
  });

  it('unregisters an unreadable default when the settings record has only a git target', async () => {
    const calls: string[] = [];
    const { schedulerFor } = makeNamedSchedulers({ [DEFAULT_NAME]: trackUnregister(calls, DEFAULT_NAME, foreignJob(null)) });
    const harness = makeDeps({ schedulerFor, readSettingsRaw: async () => JSON.stringify({ git: { repoUrl: FAKE_GIT_REPO } }) });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(0);
    expect(calls).toEqual([`unregister:${DEFAULT_NAME}`]);
  });

  describe('a sync job and CodeMie homes', () => {
    const syncOf = (env: Record<string, string>): JobCommand => ({ ...asCommand(CLI_ARGS)!, env });
    const installCustom = async (name: string, command: JobCommand, raw: string | null): Promise<{ calls: string[]; output: string }> => {
      const calls: string[] = [];
      const job = trackUnregister(calls, name, foreignJob(null, { command: vi.fn(async () => command) }));
      const harness = makeDeps({ schedulerFor: makeNamedSchedulers({ [name]: job }).schedulerFor, readSettingsRaw: async () => raw });
      vi.stubEnv('CODEMIE_HOME', '/homes/a/.codemie');
      try {
        expect(await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps)).toBe(0);
      } finally {
        vi.unstubAllEnvs();
      }
      return { calls, output: harness.printed.join('\n') };
    };

    it("keeps another home's job under the default name and says whose it is", async () => {
      const { calls, output } = await installCustom(DEFAULT_NAME, syncOf({ CODEMIE_HOME: '/homes/b/.codemie' }), recordRaw);
      expect(calls).toEqual([]);
      expect(output).toContain(`Kept existing task "${DEFAULT_NAME}": it is the sync job of another CodeMie home.`);
    });

    it("replaces this home's job", async () => {
      const { calls } = await installCustom(DEFAULT_NAME, syncOf({ CODEMIE_HOME: '/homes/a/.codemie' }), null);
      expect(calls).toEqual([`unregister:${DEFAULT_NAME}`]);
    });

    it('replaces a job that carries no CODEMIE_HOME when the settings of this home name it', async () => {
      const raw = JSON.stringify({ webhookUrl: 'https://old.example.invalid/x', taskName: OLD_CUSTOM_NAME });
      const { calls } = await installCustom(OLD_CUSTOM_NAME, syncOf({}), raw);
      expect(calls).toEqual([`unregister:${OLD_CUSTOM_NAME}`]);
    });
  });

  it('keeps an unreadable default when there is no settings record', async () => {
    const calls: string[] = [];
    const { schedulerFor } = makeNamedSchedulers({ [DEFAULT_NAME]: trackUnregister(calls, DEFAULT_NAME, foreignJob(null)) });
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(0);
    expect(calls).toEqual([]);
  });

  it('does not classify a readable non-CLI job under the saved name as the CLI, whatever the record says', async () => {
    const calls: string[] = [];
    const { schedulerFor } = makeNamedSchedulers({
      [OLD_CUSTOM_NAME]: trackUnregister(calls, OLD_CUSTOM_NAME, foreignJob())
    });
    const harness = makeDeps({
      schedulerFor,
      readSettingsRaw: async () => JSON.stringify({ webhookUrl: 'https://old.example.invalid/x', taskName: OLD_CUSTOM_NAME })
    });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(0);
    expect(calls).toEqual([]);
  });

  it('never registers a kept foreign default when the register fails and rolls back', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers({
      [DEFAULT_NAME]: foreignJob(),
      [OLD_CUSTOM_NAME]: { ...CLI_JOB },
      [CUSTOM_NAME]: {
        register: vi.fn(async () => {
          throw new Error('schtasks failed');
        })
      }
    });
    const harness = makeDeps({
      schedulerFor,
      readSettingsRaw: async () =>
        JSON.stringify({ webhookUrl: 'https://old.example.invalid/x', at: '05:30', taskName: OLD_CUSTOM_NAME })
    });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME, force: true }, harness.deps);

    expect(code).toBe(1);
    expect(byName.get(DEFAULT_NAME)?.register).not.toHaveBeenCalled();
    expect(byName.get(DEFAULT_NAME)?.unregister).not.toHaveBeenCalled();
    expect(byName.get(OLD_CUSTOM_NAME)?.register).toHaveBeenCalledWith(expect.anything(), '05:30');
  });
});

describe('runInstall — guarding a foreign default and noticing kept jobs', () => {
  const foreignDefault = (): Record<string, Partial<Scheduler>> => ({ [DEFAULT_NAME]: foreignJob() });

  it('refuses a plain non-TTY install over a foreign default and changes nothing', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers(foreignDefault());
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(1);
    const output = harness.printed.join('\n');
    expect(output).toContain(`The following task already exists and will be deleted and overwritten by this one: ${DEFAULT_NAME}`);
    expect(output).toContain('Re-run with --force');
    expectNothingChanged(harness, byName);
  });

  it('registers the default over a foreign default with --force', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers(foreignDefault());
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall({ ...VALID_OPTS, force: true }, harness.deps);

    expect(code).toBe(0);
    expect(byName.get(DEFAULT_NAME)?.register).toHaveBeenCalledTimes(1);
  });

  it('asks at a terminal over a foreign default, and false cancels', async () => {
    const confirmOverwrite = vi.fn(async () => false);
    const { schedulerFor, byName } = makeNamedSchedulers(foreignDefault());
    const harness = makeDeps({ schedulerFor, isTTY: true, confirmOverwrite });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(1);
    expect(confirmOverwrite).toHaveBeenCalledWith(DEFAULT_NAME);
    expectNothingChanged(harness, byName);
  });

  it('prints the kept notice for a readable foreign default', async () => {
    const { schedulerFor } = makeNamedSchedulers(foreignDefault());
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(0);
    expect(harness.printed).toContain(`Kept existing task "${DEFAULT_NAME}": it is not a CodeMie CLI job.`);
  });

  it('prints the could-not-read notice with the manual remove command for an unreadable foreign default', async () => {
    const { schedulerFor } = makeNamedSchedulers({ [DEFAULT_NAME]: foreignJob(null) });
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(0);
    expect(harness.printed).toContain(
      `Kept existing task "${DEFAULT_NAME}": could not read what it runs. If it is CodeMie's, remove it by hand: ` +
        manualRemoveCommand(DEFAULT_NAME, process.platform)
    );
  });

  it('prints the collector takeover only after a confirmed replace of a foreign default', async () => {
    const { schedulerFor } = makeNamedSchedulers(foreignDefault());
    const harness = makeDeps({ schedulerFor, collectorDirExists: () => true });

    const code = await runInstall({ ...VALID_OPTS, force: true }, harness.deps);

    expect(code).toBe(0);
    expect(harness.printed.join('\n')).toMatch(/taken over/i);
  });

  it('does not print the collector takeover when the foreign default was kept', async () => {
    const { schedulerFor } = makeNamedSchedulers(foreignDefault());
    const harness = makeDeps({ schedulerFor, collectorDirExists: () => true });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(0);
    expect(harness.printed.join('\n')).not.toMatch(/taken over/i);
  });

  it('does not print the collector takeover when the default was a CLI job', async () => {
    const { schedulerFor } = makeNamedSchedulers({ [DEFAULT_NAME]: { ...CLI_JOB } });
    const harness = makeDeps({ schedulerFor, collectorDirExists: () => true });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(0);
    expect(harness.printed.join('\n')).not.toMatch(/taken over/i);
  });
});

describe('runInstall — the classification is rechecked before replacing', () => {
  /** A job that is absent on the first probe and a foreign task on every later one. */
  function appearsLater(): Partial<Scheduler> {
    let probes = 0;
    return {
      exists: vi.fn(async () => (probes++ === 0 ? ('absent' as const) : ('present' as const))),
      command: vi.fn(async () => asCommand(FOREIGN_ARGS)),
      query: vi.fn(async () => 'enabled' as const),
    };
  }

  it('stops without changing anything when a foreign task appeared after the first check', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers({ [DEFAULT_NAME]: appearsLater() });
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(1);
    expect(harness.printed.join('\n')).toMatch(/changed while installing.*re-run/i);
    expectNothingChanged(harness, byName);
  });

  it('stops without changing anything when a CLI job disappeared after the first check', async () => {
    let probes = 0;
    const { schedulerFor, byName } = makeNamedSchedulers({
      [DEFAULT_NAME]: {
        ...CLI_JOB,
        exists: vi.fn(async () => (probes++ === 0 ? ('present' as const) : ('absent' as const))),
      },
    });
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(1);
    expect(harness.printed.join('\n')).toMatch(/changed while installing/i);
    expectNothingChanged(harness, byName);
  });

  it('proceeds when nothing changed between the two checks', async () => {
    const { schedulerFor } = makeNamedSchedulers({ [DEFAULT_NAME]: { ...CLI_JOB } });
    const harness = makeDeps({ schedulerFor });

    expect(await runInstall(VALID_OPTS, harness.deps)).toBe(0);
  });
});

describe('runInstall — restoring an overwritten foreign task', () => {
  const SAVED: SavedJobDefinition = { files: [{ path: '/home/dev/foreign.plist', content: Buffer.from('<plist/>') }], enabled: true };
  /** A `register` that throws. Given the args of the job it replaces, it removes that job before
   * it throws (the usual case), or with `removedFirst: false` throws before touching it, so a probe
   * after the failure sees what a real scheduler would. */
  const failingRegister = (replaced?: string[], removedFirst = true): Partial<Scheduler> => {
    let removed = false;
    const register = vi.fn(async (): Promise<RegisterResult> => {
      removed = removedFirst;
      throw new Error('register boom');
    });
    if (replaced === undefined) return { register };
    return {
      exists: vi.fn(async () => (removed ? ('absent' as const) : ('present' as const))),
      command: vi.fn(async () => asCommand(removed ? null : replaced)),
      register,
    };
  };

  it('puts the foreign task back when register fails after a confirmed overwrite and the definition was saved', async () => {
    const extra = { ...failingRegister(FOREIGN_ARGS), saveDefinition: vi.fn(async () => SAVED) };
    const { schedulerFor, byName } = makeNamedSchedulers({ [DEFAULT_NAME]: foreignJob(FOREIGN_ARGS, extra) });
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall({ ...VALID_OPTS, force: true }, harness.deps);

    expect(code).toBe(1);
    const scheduler = byName.get(DEFAULT_NAME)!;
    expect(scheduler.restoreDefinition).toHaveBeenCalledWith(SAVED);
    expect(harness.printed.join('\n')).toMatch(new RegExp(`task "${DEFAULT_NAME}".*(was|were) restored`, 'i'));
    expect(harness.printed.join('\n')).not.toMatch(/cannot be restored/i);
  });

  it('win32-shaped save: restores the task from its saved XML and says it was restored', async () => {
    const savedXml: SavedJobDefinition = { files: [], enabled: true, windowsTaskXml: Buffer.from([0xff, 0xfe, 0x3c, 0x00]) };
    const extra = { ...failingRegister(FOREIGN_ARGS), saveDefinition: vi.fn(async () => savedXml) };
    const { schedulerFor, byName } = makeNamedSchedulers({ [DEFAULT_NAME]: foreignJob(FOREIGN_ARGS, extra) });
    const harness = makeDeps({ schedulerFor });

    expect(await runInstall({ ...VALID_OPTS, force: true }, harness.deps)).toBe(1);

    expect(byName.get(DEFAULT_NAME)!.restoreDefinition).toHaveBeenCalledWith(savedXml);
    expect(harness.printed.join('\n')).toMatch(new RegExp(`task "${DEFAULT_NAME}".*was restored`, 'i'));
  });

  it('prints why the task could not be restored when the restore throws', async () => {
    const extra = {
      ...failingRegister(FOREIGN_ARGS),
      saveDefinition: vi.fn(async () => SAVED),
      restoreDefinition: vi.fn(async () => {
        throw new Error('schtasks /Create failed: needs a password');
      }),
    };
    const { schedulerFor } = makeNamedSchedulers({ [DEFAULT_NAME]: foreignJob(FOREIGN_ARGS, extra) });
    const harness = makeDeps({ schedulerFor });

    expect(await runInstall({ ...VALID_OPTS, force: true }, harness.deps)).toBe(1);

    expect(harness.printed.join('\n')).toMatch(/could not be restored: schtasks \/Create failed: needs a password/);
  });

  it('says the task is back once and not "Nothing was installed" after a restored overwrite with no previous settings', async () => {
    const extra = { ...failingRegister(FOREIGN_ARGS), saveDefinition: vi.fn(async () => SAVED) };
    const { schedulerFor } = makeNamedSchedulers({ [DEFAULT_NAME]: foreignJob(FOREIGN_ARGS, extra) });
    const harness = makeDeps({ schedulerFor });

    await runInstall({ ...VALID_OPTS, force: true }, harness.deps);

    const output = harness.printed.join('\n');
    expect(output.match(/was restored/g)).toHaveLength(1);
    expect(output).not.toMatch(/Nothing was installed/);
  });

  it('says the confirmed task was removed and could not be restored, not "Nothing was installed"', async () => {
    const { schedulerFor } = makeNamedSchedulers({ [DEFAULT_NAME]: foreignJob(FOREIGN_ARGS, failingRegister(FOREIGN_ARGS)) });
    const harness = makeDeps({ schedulerFor });

    await runInstall({ ...VALID_OPTS, force: true }, harness.deps);

    const output = harness.printed.join('\n');
    expect(output).toContain(`The task "${DEFAULT_NAME}" you chose to overwrite was removed and could not be restored.`);
    expect(output).not.toMatch(/Nothing was installed/);
  });

  it('does not say "Nothing was installed" when the restore itself failed', async () => {
    const extra = {
      ...failingRegister(FOREIGN_ARGS),
      saveDefinition: vi.fn(async () => SAVED),
      restoreDefinition: vi.fn(async () => {
        throw new Error('nope');
      }),
    };
    const { schedulerFor } = makeNamedSchedulers({ [DEFAULT_NAME]: foreignJob(FOREIGN_ARGS, extra) });
    const harness = makeDeps({ schedulerFor });

    await runInstall({ ...VALID_OPTS, force: true }, harness.deps);

    expect(harness.printed.join('\n')).not.toMatch(/Nothing was installed/);
  });

  it('still says "Nothing was installed" when no foreign task was overwritten', async () => {
    const harness = makeDeps({
      writeSettings: vi.fn(async () => {
        throw new Error('disk full');
      }),
    });

    expect(await runInstall(VALID_OPTS, harness.deps)).toBe(1);

    expect(harness.printed.join('\n')).toContain('Nothing was installed.');
  });

  it('leaves the foreign task alone when writing the settings fails: register was never reached', async () => {
    const extra = { saveDefinition: vi.fn(async () => SAVED) };
    const { schedulerFor, byName } = makeNamedSchedulers({ [DEFAULT_NAME]: foreignJob(FOREIGN_ARGS, extra) });
    const harness = makeDeps({
      schedulerFor,
      writeSettings: vi.fn(async () => {
        throw new Error('disk full');
      }),
    });

    expect(await runInstall({ ...VALID_OPTS, force: true }, harness.deps)).toBe(1);

    const scheduler = byName.get(DEFAULT_NAME)!;
    expect(scheduler.unregister).not.toHaveBeenCalled();
    expect(scheduler.register).not.toHaveBeenCalled();
    expect(scheduler.restoreDefinition).not.toHaveBeenCalled();
    const output = harness.printed.join('\n');
    expect(output).toContain(`The task "${DEFAULT_NAME}" was not changed.`);
    expect(output).toContain('Nothing was installed.');
  });

  it('does not say an unsaved foreign task was removed when writing the settings fails', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers({ [DEFAULT_NAME]: foreignJob() });
    const harness = makeDeps({
      schedulerFor,
      writeSettings: vi.fn(async () => {
        throw new Error('disk full');
      }),
    });

    expect(await runInstall({ ...VALID_OPTS, force: true }, harness.deps)).toBe(1);

    expect(byName.get(DEFAULT_NAME)!.unregister).not.toHaveBeenCalled();
    const output = harness.printed.join('\n');
    expect(output).not.toMatch(/was removed and could not be restored/);
    expect(output).toContain(`The task "${DEFAULT_NAME}" was not changed.`);
  });

  it('leaves the foreign task alone when removing a previous CLI job fails', async () => {
    const previousRaw = JSON.stringify({ webhookUrl: 'https://old.example.invalid/x', taskName: OLD_CUSTOM_NAME });
    const { schedulerFor, byName } = makeNamedSchedulers({
      [CUSTOM_NAME]: foreignJob(FOREIGN_ARGS, { saveDefinition: vi.fn(async () => SAVED) }),
      [OLD_CUSTOM_NAME]: {
        ...CLI_JOB,
        unregister: vi.fn(async () => {
          throw new Error('EACCES: LaunchAgents');
        }),
      },
    });
    const harness = makeDeps({ schedulerFor, readSettingsRaw: async () => previousRaw });

    expect(await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME, force: true }, harness.deps)).toBe(1);

    const foreign = byName.get(CUSTOM_NAME)!;
    expect(foreign.unregister).not.toHaveBeenCalled();
    expect(foreign.restoreDefinition).not.toHaveBeenCalled();
    expect(harness.printed.join('\n')).toContain(`The task "${CUSTOM_NAME}" was not changed.`);
    // The CLI job that was enabled before is registered again under its own name.
    expect(byName.get(OLD_CUSTOM_NAME)!.register).toHaveBeenCalledTimes(1);
  });

  it('says a task cannot be restored before asking to overwrite it', async () => {
    const events: string[] = [];
    const { schedulerFor } = makeNamedSchedulers({ [CUSTOM_NAME]: foreignJob() });
    const harness = makeDeps({
      schedulerFor,
      isTTY: true,
      promptTaskName: async () => CUSTOM_NAME,
      confirmOverwrite: vi.fn(async () => {
        events.push('asked');
        return false;
      }),
      print: (line: string): void => {
        events.push(line);
      },
    });

    expect(await runInstall(VALID_OPTS, harness.deps)).toBe(1);

    const warned = events.indexOf(`The task "${CUSTOM_NAME}" cannot be restored if the install fails.`);
    expect(warned).toBeGreaterThanOrEqual(0);
    expect(warned).toBeLessThan(events.indexOf('asked'));
  });

  it('does not say a task cannot be restored when a copy was made before asking', async () => {
    const saveDefinition = vi.fn(async () => SAVED);
    const { schedulerFor } = makeNamedSchedulers({ [CUSTOM_NAME]: foreignJob(FOREIGN_ARGS, { saveDefinition }) });
    const confirmOverwrite = vi.fn(async () => {
      expect(saveDefinition).toHaveBeenCalledTimes(1);
      return false;
    });
    const harness = makeDeps({ schedulerFor, isTTY: true, promptTaskName: async () => CUSTOM_NAME, confirmOverwrite });

    expect(await runInstall(VALID_OPTS, harness.deps)).toBe(1);

    expect(confirmOverwrite).toHaveBeenCalledTimes(1);
    expect(harness.printed.join('\n')).not.toMatch(/cannot be restored/i);
  });

  it('restores the copy taken right before replacing, not the one taken before the answer', async () => {
    const fresh: SavedJobDefinition = { files: [{ path: '/home/dev/foreign.plist', content: Buffer.from('<plist>edited</plist>') }], enabled: true };
    const saveDefinition = vi.fn(async () => fresh).mockImplementationOnce(async () => SAVED);
    const extra = { ...failingRegister(FOREIGN_ARGS), saveDefinition };
    const { schedulerFor, byName } = makeNamedSchedulers({ [DEFAULT_NAME]: foreignJob(FOREIGN_ARGS, extra) });

    expect(await runInstall({ ...VALID_OPTS, force: true }, makeDeps({ schedulerFor }).deps)).toBe(1);

    expect(byName.get(DEFAULT_NAME)!.restoreDefinition).toHaveBeenCalledWith(fresh);
  });

  it('falls back to the copy taken before the answer when the task cannot be read again', async () => {
    const saveDefinition = vi.fn(async (): Promise<SavedJobDefinition | null> => null).mockImplementationOnce(async () => SAVED);
    const extra = { ...failingRegister(FOREIGN_ARGS), saveDefinition };
    const { schedulerFor, byName } = makeNamedSchedulers({ [DEFAULT_NAME]: foreignJob(FOREIGN_ARGS, extra) });
    const harness = makeDeps({ schedulerFor });

    expect(await runInstall({ ...VALID_OPTS, force: true }, harness.deps)).toBe(1);

    expect(byName.get(DEFAULT_NAME)!.restoreDefinition).toHaveBeenCalledWith(SAVED);
    expect(harness.printed.join('\n')).not.toMatch(/cannot be restored/i);
  });

  it('warns before overwriting and restores nothing when the definition could not be saved', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers({ [DEFAULT_NAME]: foreignJob(FOREIGN_ARGS, failingRegister(FOREIGN_ARGS)) });
    const harness = makeDeps({ schedulerFor });

    const code = await runInstall({ ...VALID_OPTS, force: true }, harness.deps);

    expect(code).toBe(1);
    const scheduler = byName.get(DEFAULT_NAME)!;
    expect(scheduler.restoreDefinition).not.toHaveBeenCalled();
    const output = harness.printed.join('\n');
    expect(output).toMatch(new RegExp(`"${DEFAULT_NAME}" cannot be restored if the install fails`, 'i'));
    expect(output.indexOf('cannot be restored')).toBeLessThan(output.indexOf('Install failed'));
  });

  it('leaves a confirmed foreign task alone when register fails before removing it, even with no copy', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers({
      [DEFAULT_NAME]: foreignJob(FOREIGN_ARGS, failingRegister(FOREIGN_ARGS, false)),
    });
    const harness = makeDeps({ schedulerFor });

    expect(await runInstall({ ...VALID_OPTS, force: true }, harness.deps)).toBe(1);

    const scheduler = byName.get(DEFAULT_NAME)!;
    expect(scheduler.unregister).not.toHaveBeenCalled();
    expect(scheduler.restoreDefinition).not.toHaveBeenCalled();
    const output = harness.printed.join('\n');
    expect(output).toContain(`The task "${DEFAULT_NAME}" was not changed.`);
    expect(output).not.toMatch(/was removed and could not be restored/);
  });

  it('does not delete and re-import a saved foreign task that register never removed', async () => {
    const extra = { ...failingRegister(FOREIGN_ARGS, false), saveDefinition: vi.fn(async () => SAVED) };
    const { schedulerFor, byName } = makeNamedSchedulers({ [DEFAULT_NAME]: foreignJob(FOREIGN_ARGS, extra) });
    const harness = makeDeps({ schedulerFor });

    expect(await runInstall({ ...VALID_OPTS, force: true }, harness.deps)).toBe(1);

    expect(byName.get(DEFAULT_NAME)!.unregister).not.toHaveBeenCalled();
    expect(byName.get(DEFAULT_NAME)!.restoreDefinition).not.toHaveBeenCalled();
    expect(harness.printed.join('\n')).toContain(`The task "${DEFAULT_NAME}" was not changed.`);
  });

  it('does not save or restore anything for a CLI job or a successful overwrite', async () => {
    const cli = makeNamedSchedulers({ [DEFAULT_NAME]: { ...CLI_JOB, ...failingRegister() } });
    await runInstall(VALID_OPTS, makeDeps({ schedulerFor: cli.schedulerFor }).deps);
    expect(cli.byName.get(DEFAULT_NAME)!.saveDefinition).not.toHaveBeenCalled();
    expect(cli.byName.get(DEFAULT_NAME)!.restoreDefinition).not.toHaveBeenCalled();

    const ok = makeNamedSchedulers({ [DEFAULT_NAME]: foreignJob(FOREIGN_ARGS, { saveDefinition: vi.fn(async () => SAVED) }) });
    expect(await runInstall({ ...VALID_OPTS, force: true }, makeDeps({ schedulerFor: ok.schedulerFor }).deps)).toBe(0);
    expect(ok.byName.get(DEFAULT_NAME)!.restoreDefinition).not.toHaveBeenCalled();
  });
});

describe('runInstall — over a job a refused uninstall left', () => {
  const KEPT = 'team-sync';
  const nameOnlyRaw = JSON.stringify({ taskName: KEPT, taskNames: [KEPT] });
  const refused = { removed: false, reason: 'Boot-out failed: 5: Input/output error\nmore', command: 'launchctl' };
  const STOPPED =
    'Install failed: the OS job team-sync could not be removed (Boot-out failed: 5: Input/output error); run `codemie analytics sync uninstall` again';
  const STOPPED_UNCHECKED =
    'Install failed: the OS job team-sync could not be removed or checked (Boot-out failed: 5: Input/output error); run `codemie analytics sync uninstall` again';
  const KEPT_AGAIN = "The sync settings file keeps the job's name again; run `codemie analytics sync uninstall` to remove the job.";
  const failingRegister = (): Partial<Scheduler> => ({
    register: vi.fn(async () => {
      throw new Error('launchctl bootstrap failed: boom');
    })
  });

  it('a kept job the OS refuses again: stops before the settings are written, names it, puts the file back, exit 1', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers({
      [KEPT]: { unregister: vi.fn(async () => refused), exists: vi.fn(async () => 'present' as const) }
    });
    const harness = makeDeps({ schedulerFor, readSettingsRaw: async () => nameOnlyRaw });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(1);
    expect(harness.writeSettings).not.toHaveBeenCalled();
    expect(harness.printed).toContain(STOPPED);
    expect(harness.printed).toContain(KEPT_AGAIN);
    expect(harness.restoreSettingsRaw).toHaveBeenCalledWith(nameOnlyRaw);
    expect(byName.get(KEPT)?.register).not.toHaveBeenCalled();
  });

  it('a kept job removed: the install as usual', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers({ [KEPT]: { unregister: vi.fn(async () => ({ removed: true })) } });
    const harness = makeDeps({ schedulerFor, readSettingsRaw: async () => nameOnlyRaw });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(0);
    expect(byName.get(KEPT)?.unregister).toHaveBeenCalledTimes(1);
    expect(harness.writeSettings).toHaveBeenCalledTimes(1);
    expect(byName.get(DEFAULT_NAME)?.register).toHaveBeenCalledTimes(1);
  });

  it('a kept job removed whose query answers enabled and a register that fails: the file deleted, nothing re-registered', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers({
      [KEPT]: { query: vi.fn(async () => 'enabled' as const), unregister: vi.fn(async () => ({ removed: true })) },
      [DEFAULT_NAME]: {
        register: vi.fn(async () => {
          throw new Error('launchctl bootstrap failed: boom');
        })
      }
    });
    const harness = makeDeps({ schedulerFor, readSettingsRaw: async () => nameOnlyRaw });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(1);
    expect(harness.deleteSettings).toHaveBeenCalled();
    expect(harness.restoreSettingsRaw).not.toHaveBeenCalledWith(nameOnlyRaw);
    expect(harness.printed).not.toContain(KEPT_AGAIN);
    expect(harness.printed.join('\n')).not.toContain('No daily job was enabled before this install');
    expect(byName.get(KEPT)?.register).not.toHaveBeenCalled();
  });

  it('a kept job the OS refuses whose presence cannot be checked: stops before the settings are written, the file back, exit 1', async () => {
    const { schedulerFor } = makeNamedSchedulers({
      [KEPT]: { unregister: vi.fn(async () => refused), exists: vi.fn(async () => 'unknown' as const) }
    });
    const harness = makeDeps({ schedulerFor, readSettingsRaw: async () => nameOnlyRaw });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(1);
    expect(harness.writeSettings).not.toHaveBeenCalled();
    expect(harness.printed).toContain(STOPPED_UNCHECKED);
    expect(harness.restoreSettingsRaw).toHaveBeenCalledWith(nameOnlyRaw);
  });

  it('a kept job refused and then gone, and a register that fails: counted as removed, the file deleted, exit 1', async () => {
    const { schedulerFor } = makeNamedSchedulers({
      [KEPT]: { unregister: vi.fn(async () => refused), exists: vi.fn(async () => 'absent' as const) },
      [DEFAULT_NAME]: failingRegister()
    });
    const harness = makeDeps({ schedulerFor, readSettingsRaw: async () => nameOnlyRaw });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(1);
    expect(harness.deleteSettings).toHaveBeenCalled();
    expect(harness.restoreSettingsRaw).not.toHaveBeenCalled();
    expect(harness.printed).toContain('Install failed: launchctl bootstrap failed: boom');
    expect(harness.printed).not.toContain(KEPT_AGAIN);
  });

  it('two kept jobs, the first removed and the second refused and still there: stops, the file back, exit 1', async () => {
    const twoRaw = JSON.stringify({ taskName: CUSTOM_NAME, taskNames: [CUSTOM_NAME, OLD_CUSTOM_NAME] });
    const { schedulerFor } = makeNamedSchedulers({
      [CUSTOM_NAME]: { unregister: vi.fn(async () => ({ removed: true })) },
      [OLD_CUSTOM_NAME]: { unregister: vi.fn(async () => refused), exists: vi.fn(async () => 'present' as const) }
    });
    const harness = makeDeps({ schedulerFor, readSettingsRaw: async () => twoRaw });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(1);
    expect(harness.writeSettings).not.toHaveBeenCalled();
    expect(harness.printed).toContain(
      `Install failed: the OS job ${OLD_CUSTOM_NAME} could not be removed (Boot-out failed: 5: Input/output error); run \`codemie analytics sync uninstall\` again`
    );
    expect(harness.restoreSettingsRaw).toHaveBeenCalledWith(twoRaw);
    expect(harness.printed).toContain(
      "The sync settings file keeps the jobs' names again; run `codemie analytics sync uninstall` to remove the jobs."
    );
    expect(harness.deleteSettings).not.toHaveBeenCalled();
  });

  it('two kept jobs both removed and a register that fails: the file deleted', async () => {
    const twoRaw = JSON.stringify({ taskName: CUSTOM_NAME, taskNames: [CUSTOM_NAME, OLD_CUSTOM_NAME] });
    const { schedulerFor } = makeNamedSchedulers({
      [CUSTOM_NAME]: { unregister: vi.fn(async () => ({ removed: true })) },
      [OLD_CUSTOM_NAME]: { unregister: vi.fn(async () => ({ removed: true })) },
      [DEFAULT_NAME]: failingRegister()
    });
    const harness = makeDeps({ schedulerFor, readSettingsRaw: async () => twoRaw });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(1);
    expect(harness.deleteSettings).toHaveBeenCalled();
    expect(harness.restoreSettingsRaw).not.toHaveBeenCalled();
    expect(harness.printed).toContain('Install failed: launchctl bootstrap failed: boom');
    expect(harness.printed).not.toContain(KEPT_AGAIN);
  });

  it("the default-named job running another home's sync over a name-only file: never unregistered", async () => {
    vi.stubEnv('CODEMIE_HOME', '/homes/a/.codemie');
    try {
      const theirs = {
        node: '/n',
        entry: '/e/codemie.js',
        args: ['analytics', 'sync', 'run', '--scheduled'],
        env: { CODEMIE_HOME: '/homes/b/.codemie' }
      };
      const { schedulerFor, byName } = makeNamedSchedulers({
        [KEPT]: { unregister: vi.fn(async () => ({ removed: true })) },
        [DEFAULT_NAME]: { command: vi.fn(async () => theirs) }
      });
      const harness = makeDeps({ schedulerFor, readSettingsRaw: async () => nameOnlyRaw });

      expect(await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps)).toBe(0);
      expect(byName.get(KEPT)?.unregister).toHaveBeenCalledTimes(1);
      expect(byName.get(DEFAULT_NAME)?.unregister).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("every kept name another home's and a register that fails: the file put back, not deleted", async () => {
    vi.stubEnv('CODEMIE_HOME', '/homes/a/.codemie');
    try {
      const theirs = {
        node: '/n',
        entry: '/e/codemie.js',
        args: ['analytics', 'sync', 'run', '--scheduled'],
        env: { CODEMIE_HOME: '/homes/b/.codemie' }
      };
      const { schedulerFor } = makeNamedSchedulers({
        [KEPT]: { command: vi.fn(async () => theirs) },
        [DEFAULT_NAME]: failingRegister()
      });
      const harness = makeDeps({ schedulerFor, readSettingsRaw: async () => nameOnlyRaw });

      expect(await runInstall(VALID_OPTS, harness.deps)).toBe(1);
      expect(harness.restoreSettingsRaw).toHaveBeenCalledWith(nameOnlyRaw);
      expect(harness.deleteSettings).not.toHaveBeenCalled();
      expect(harness.printed).not.toContain(KEPT_AGAIN);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a name-only file that cannot be put back: one line about the kept names, none about the daily delivery', async () => {
    const { schedulerFor } = makeNamedSchedulers({
      [KEPT]: { unregister: vi.fn(async () => refused), exists: vi.fn(async () => 'present' as const) }
    });
    const harness = makeDeps({
      schedulerFor,
      readSettingsRaw: async () => nameOnlyRaw,
      restoreSettingsRaw: vi.fn(async () => {
        throw new Error('EACCES: permission denied');
      })
    });

    expect(await runInstall(VALID_OPTS, harness.deps)).toBe(1);
    expect(harness.printed).toContain('The job names kept for the uninstall retry could not be put back: EACCES: permission denied');
    expect(harness.printed.join('\n')).not.toContain('Daily delivery is stopped');
  });

  it('full settings with a refused removal: the install goes on and names the job left', async () => {
    const { schedulerFor } = makeNamedSchedulers({
      [KEPT]: { unregister: vi.fn(async () => refused), exists: vi.fn(async () => 'present' as const) }
    });
    const harness = makeDeps({
      schedulerFor,
      readSettingsRaw: async () => JSON.stringify({ webhookUrl: 'https://old.example.invalid/x', taskName: KEPT })
    });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(0);
    expect(harness.writeSettings).toHaveBeenCalledTimes(1);
    expect(harness.printed).toContain(
      `Warning: the OS job ${KEPT} could not be removed (Boot-out failed: 5: Input/output error) and may keep running. ` +
        `Remove it by hand: ${manualRemoveCommand(KEPT, process.platform)}`
    );
  });

  it('a refused removal of the job under the chosen name: no line of its own, register replaces it', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers({ [DEFAULT_NAME]: { ...CLI_JOB, unregister: vi.fn(async () => refused) } });
    const harness = makeDeps({ schedulerFor });

    expect(await runInstall(VALID_OPTS, harness.deps)).toBe(0);
    expect(byName.get(DEFAULT_NAME)?.register).toHaveBeenCalledTimes(1);
    expect(harness.printed.join('\n')).not.toContain('could not be removed');
  });

  it('an old job gone after a removal that answered not removed: no warning', async () => {
    let gone = false;
    const { schedulerFor } = makeNamedSchedulers({
      [DEFAULT_NAME]: {
        ...CLI_JOB,
        exists: vi.fn(async () => (gone ? ('absent' as const) : ('present' as const))),
        unregister: vi.fn(async () => {
          gone = true;
          return refused;
        })
      }
    });
    const harness = makeDeps({ schedulerFor });

    expect(await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps)).toBe(0);
    expect(harness.printed.join('\n')).not.toContain('could not be removed');
  });

  it('another home\'s job under a kept name: not unregistered, and --task-name equal to it gets the existing-task warning', async () => {
    vi.stubEnv('CODEMIE_HOME', '/homes/a/.codemie');
    try {
      const theirs = {
        node: '/n',
        entry: '/e/codemie.js',
        args: ['analytics', 'sync', 'run', '--scheduled'],
        env: { CODEMIE_HOME: '/homes/b/.codemie' }
      };
      const { schedulerFor, byName } = makeNamedSchedulers({
        [KEPT]: { command: vi.fn(async () => theirs), exists: vi.fn(async () => 'present' as const) }
      });
      const harness = makeDeps({ schedulerFor, readSettingsRaw: async () => nameOnlyRaw });

      expect(await runInstall(VALID_OPTS, harness.deps)).toBe(0);
      expect(byName.get(KEPT)?.unregister).not.toHaveBeenCalled();

      const second = makeDeps({ schedulerFor, readSettingsRaw: async () => nameOnlyRaw });
      expect(await runInstall({ ...VALID_OPTS, taskName: KEPT }, second.deps)).toBe(1);
      expect(second.printed).toContain(`The following task already exists and will be deleted and overwritten by this one: ${KEPT}`);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('--task-name equal to the second kept name: no existing-task warning', async () => {
    const exists = vi.fn(async () => 'present' as const);
    const { schedulerFor } = makeNamedSchedulers({ [CUSTOM_NAME]: { exists, unregister: vi.fn(async () => ({ removed: true })) } });
    const harness = makeDeps({
      schedulerFor,
      readSettingsRaw: async () => JSON.stringify({ taskName: OLD_CUSTOM_NAME, taskNames: [OLD_CUSTOM_NAME, CUSTOM_NAME] })
    });

    const code = await runInstall({ ...VALID_OPTS, taskName: CUSTOM_NAME }, harness.deps);

    expect(code).toBe(0);
    expect(harness.printed.join('\n')).not.toContain('already exists');
  });

  it('a malformed settings file: the install as today', async () => {
    const { schedulerFor, byName } = makeNamedSchedulers();
    const harness = makeDeps({ schedulerFor, readSettingsRaw: async () => '{not valid json' });

    const code = await runInstall(VALID_OPTS, harness.deps);

    expect(code).toBe(0);
    expect([...byName.keys()]).toContain(DEFAULT_NAME);
    expect(byName.get(DEFAULT_NAME)?.register).toHaveBeenCalledTimes(1);
  });
});

describe('runInstall — the local folder', () => {
  it('prints the plan\'s summary after the email and registers the job', async () => {
    const summary = ['  Mode:             local — delivers the OTLP files of /h/analytics/sessions beside the JSON report', '  Clients set up:   Claude Code'];
    const { deps, printed, scheduler } = makeDeps({ localFolder: async () => ({ kind: 'local', summary, undo: async () => {} }) });

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(0);
    expect(scheduler.register).toHaveBeenCalledTimes(1);
    const email = printed.indexOf('  Email:            dev@example.com');
    expect(printed.slice(email + 1, email + 3)).toEqual(summary);
  });

  it('a machine local already whose plan set no client up: the lines, exit 1, no job registered', async () => {
    const lines = ['Install failed: no supported client could be set up (Claude Code, Copilot CLI, Copilot Chat).'];
    const { deps, printed, scheduler, writeSettings } = makeDeps({ localFolder: async () => ({ kind: 'failed', lines }) });

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(1);
    expect(printed).toContain(lines[0]);
    expect(scheduler.register).not.toHaveBeenCalled();
    expect(writeSettings).not.toHaveBeenCalled();
  });

  it('a local folder whose replacement stopped with exit 1: the JSON-report job registered, the summary, exit 1', async () => {
    const summary = ['  Local folder:     not turned on — Codex Desktop kept its CodeMie proxy route; the background proxy still sends to project `P`'];
    const { deps, printed, scheduler } = makeDeps({ localFolder: async () => ({ kind: 'json', summary, exitCode: 1 }) });

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(1);
    expect(scheduler.register).toHaveBeenCalledTimes(1);
    expect(printed).toContain(summary[0]);
  });

  it('a local folder that rejects: the failure line and that nothing was changed, exit 1, no job registered', async () => {
    const { deps, printed, scheduler, writeSettings } = makeDeps({ localFolder: async () => { throw new Error('EACCES: permission denied'); } });

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(1);
    expect(printed.slice(-2)).toEqual(['Install failed: EACCES: permission denied', 'Nothing was changed.']);
    expect(scheduler.register).not.toHaveBeenCalled();
    expect(writeSettings).not.toHaveBeenCalled();
  });

  it('a job that cannot be registered undoes the local plan', async () => {
    const undo = vi.fn(async () => {});
    const scheduler = makeScheduler({ register: vi.fn(async () => { throw new Error('launchctl failed'); }) });
    const { deps } = makeDeps({ scheduler, localFolder: async () => ({ kind: 'local', summary: [], undo }) });

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(1);
    expect(undo).toHaveBeenCalled();
  });

  it('a job that cannot be registered after a JSON-report outcome: the applications given back named after the failure, exit 1', async () => {
    const scheduler = makeScheduler({ register: vi.fn(async () => { throw new Error('launchctl failed'); }) });
    const { deps, printed } = makeDeps({
      scheduler,
      localFolder: async () => ({ kind: 'json', summary: [], givenBack: 'Given back their own login: Claude Desktop' }),
    });

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(1);
    expect(printed.indexOf('Install failed: launchctl failed')).toBeGreaterThan(-1);
    expect(printed.indexOf('Install failed: launchctl failed')).toBeLessThan(printed.length - 1);
    expect(printed.at(-1)).toBe('Given back their own login: Claude Desktop');
  });

  it('a job that cannot be registered after a local outcome: the undo, then the applications given back named, exit 1', async () => {
    const scheduler = makeScheduler({ register: vi.fn(async () => { throw new Error('launchctl failed'); }) });
    const printed: string[] = [];
    const { deps } = makeDeps({
      scheduler,
      print: (line: string): void => {
        printed.push(line);
      },
      localFolder: async () => ({
        kind: 'local',
        summary: [],
        givenBack: 'Given back their own login: Claude Desktop',
        undo: async () => {
          printed.push('(the local plan undone)');
        },
      }),
    });

    const code = await runInstall(VALID_OPTS, deps);

    expect(code).toBe(1);
    expect(printed.indexOf('Install failed: launchctl failed')).toBeGreaterThan(-1);
    expect(printed.indexOf('Install failed: launchctl failed')).toBeLessThan(printed.length - 2);
    expect(printed.slice(-2)).toEqual(['(the local plan undone)', 'Given back their own login: Claude Desktop']);
  });

  it('the job carries CODEMIE_HOME as an absolute folder when it is set', async () => {
    vi.stubEnv('CODEMIE_HOME', 'relative-home');
    try {
      const { deps, scheduler } = makeDeps();

      expect(await runInstall(VALID_OPTS, deps)).toBe(0);

      const [cmd] = vi.mocked(scheduler.register).mock.calls[0];
      expect(cmd.env).toEqual({ CODEMIE_HOME: resolve('relative-home') });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('the local folder on: the job records the Node of the local folder, the rest of the job command as resolved', async () => {
    vi.stubEnv('CODEMIE_HOME', 'relative-home');
    try {
      const { deps, scheduler } = makeDeps({ localFolder: async () => ({ kind: 'local', summary: [], undo: async () => {} }) });

      expect(await runInstall(VALID_OPTS, deps)).toBe(0);

      const [cmd] = vi.mocked(scheduler.register).mock.calls[0];
      expect(cmd).toEqual({ ...(await deps.resolveJobCommand()), node: RECORDED_NODE, env: { CODEMIE_HOME: resolve('relative-home') } });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('the JSON report alone: the job keeps the resolved Node, the recorded Node is not looked up', async () => {
    const { deps, scheduler } = makeDeps();

    expect(await runInstall(VALID_OPTS, deps)).toBe(0);

    const [cmd] = vi.mocked(scheduler.register).mock.calls[0];
    expect(cmd.node).toBe((await deps.resolveJobCommand()).node);
    expect(resolveRecordedNode).not.toHaveBeenCalled();
  });

  it('a local folder that failed: no job, the recorded Node is not looked up', async () => {
    const { deps, scheduler } = makeDeps({ localFolder: async () => ({ kind: 'failed', lines: ['Install failed: x'] }) });

    expect(await runInstall(VALID_OPTS, deps)).toBe(1);

    expect(scheduler.register).not.toHaveBeenCalled();
    expect(resolveRecordedNode).not.toHaveBeenCalled();
  });

  it('a CODEMIE_HOME holding a control character is refused with one line, nothing changed', async () => {
    vi.stubEnv('CODEMIE_HOME', '/home/u/a\nb');
    try {
      const localFolder = vi.fn(async () => ({ kind: 'json' as const, summary: [] }));
      const { deps, printed, scheduler } = makeDeps({ localFolder });

      expect(await runInstall(VALID_OPTS, deps)).toBe(1);

      expect(printed).toContain('Install failed: CODEMIE_HOME holds a control character and cannot be written into a hook or the scheduled job.');
      expect(localFolder).not.toHaveBeenCalled();
      expect(scheduler.register).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
