import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { ExportTooLargeError, SyncGitError, SyncIdentityMissingError } from '@/utils/errors.js';

import { runSync } from '../run-sync.js';
import type { SyncDeps, TargetId } from '../run-sync.js';
import type { GitSettings, SyncFiles, SyncReport, SyncSettings } from '../types.js';
import type { SyncEmailMarker } from '../marker.js';
import type { AnalyticsSource } from '../../sources/types.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const NOW = new Date('2026-10-29T00:00:00.000Z');
const REPORT: SyncReport = {
  fileName: 'codemie-analytics-jane.doe-2026-10-29.report.json',
  bytes: Buffer.from('{"a":1}'),
};

const GIT_SETTINGS: GitSettings = { repoUrl: 'https://git.example.invalid/team/analytics.git' };

const BASE_SETTINGS: SyncSettings = {
  webhookUrl: 'https://example.invalid/hook?sig=FAKE',
  format: 'json',
  includeExternal: 'windows',
  at: '03:00',
  lookbackDays: 7,
};

const GIT_ONLY_SETTINGS: SyncSettings = {
  git: GIT_SETTINGS,
  format: 'json',
  includeExternal: 'windows',
  at: '03:00',
  lookbackDays: 7,
};

const BOTH_SETTINGS: SyncSettings = { ...BASE_SETTINGS, git: GIT_SETTINGS };

interface Harness {
  deps: SyncDeps;
  printed: string[];
  logged: string[];
}

function makeDeps(overrides: Partial<SyncDeps> = {}): Harness {
  const printed: string[] = [];
  const logged: string[] = [];

  const deps: SyncDeps = {
    now: () => NOW,
    loadSettings: async () => BASE_SETTINGS,
    resolveIdentity: async () => 'Jane.Doe@x.com',
    installationId: async () => 'install-1',
    sweepLocalSpool: async () => {},
    buildReport: async () => REPORT,
    buildOtlpFiles: async () => null,
    deliver: async () => {},
    readMarker: async () => null,
    writeMarker: async () => {},
    readEmailMarker: async () => null,
    writeEmailMarker: async () => {},
    appendLog: async (line: string): Promise<void> => {
      logged.push(line);
    },
    print: (line: string): void => {
      printed.push(line);
    },
    platform: 'linux',
    source: {} as AnalyticsSource,
    ...overrides,
  };

  return { deps, printed, logged };
}

describe('runSync', () => {
  it('no installed settings fails setup naming the install command, never sends, and exits 1', async () => {
    const deliver = vi.fn(async () => {});
    const { deps, printed, logged } = makeDeps({
      loadSettings: async () => null,
      deliver,
    });

    const code = await runSync(deps);

    expect(code).toBe(1);
    expect(deliver).not.toHaveBeenCalled();
    expect(printed.some((line) => /fail setup/.test(line) && line.includes('codemie analytics sync install'))).toBe(
      true
    );
    expect(logged.some((line) => /fail setup/.test(line) && line.includes('codemie analytics sync install'))).toBe(
      true
    );
    expect(printed.some((line) => / target=/.test(line))).toBe(false);
  });

  it('a 2xx deliver writes the webhook marker at now() and logs ok sent <name> <bytes> target=webhook', async () => {
    const writeMarker = vi.fn(async () => {});
    const deliver = vi.fn(async () => {});

    const { deps, printed, logged } = makeDeps({ writeMarker, deliver });

    const code = await runSync(deps);

    expect(code).toBe(0);
    expect(writeMarker).toHaveBeenCalledWith('webhook', NOW);
    expect(deliver).toHaveBeenCalledWith('webhook', BASE_SETTINGS, 'Jane.Doe@x.com', [REPORT]);

    const expected = `ok sent ${REPORT.fileName} ${REPORT.bytes.length}`;
    expect(printed.some((line) => line.includes(expected) && line.endsWith(' target=webhook'))).toBe(true);
    expect(logged.some((line) => line.includes(expected) && line.endsWith(' target=webhook'))).toBe(true);
  });

  it('a null report skips delivery, leaves the marker unchanged, and exits 0', async () => {
    const writeMarker = vi.fn(async () => {});
    const deliver = vi.fn(async () => {});
    const buildReport = vi.fn(async () => null);

    const { deps, printed, logged } = makeDeps({ buildReport, writeMarker, deliver });

    const code = await runSync(deps);

    expect(code).toBe(0);
    expect(deliver).not.toHaveBeenCalled();
    expect(writeMarker).not.toHaveBeenCalled();
    expect(printed.some((line) => /\bskip\b/.test(line) && line.endsWith(' target=webhook'))).toBe(true);
    expect(logged.some((line) => /\bskip\b/.test(line) && line.endsWith(' target=webhook'))).toBe(true);
  });

  it('a deliver rejection whose cause carries a signed URL fails send without leaking the signature', async () => {
    const writeMarker = vi.fn(async () => {});
    const deliver = vi.fn(async () => {
      throw new Error('delivery failed', {
        cause: new Error('network error for https://example.invalid/hook?sig=abc'),
      });
    });

    const { deps, printed, logged } = makeDeps({ deliver, writeMarker });

    const code = await runSync(deps);

    expect(code).toBe(1);
    expect(writeMarker).not.toHaveBeenCalled();
    expect(printed.some((line) => /fail send/.test(line) && line.endsWith(' target=webhook'))).toBe(true);
    expect(printed.some((line) => line.includes('abc'))).toBe(false);
    expect(logged.some((line) => line.includes('abc'))).toBe(false);
  });

  it.each([
    ['webhook', BASE_SETTINGS],
    ['git', GIT_ONLY_SETTINGS],
  ] as const)('an ExportTooLargeError from the %s deliver fails export, names the size and keeps the marker', async (target, settings) => {
    const writeMarker = vi.fn(async () => {});
    const deliver = vi.fn(async () => {
      throw new ExportTooLargeError(71_000_000, 70_000_000);
    });

    const { deps, printed, logged } = makeDeps({ loadSettings: async () => settings, deliver, writeMarker });

    const code = await runSync(deps);

    expect(code).toBe(1);
    expect(writeMarker).not.toHaveBeenCalled();
    expect(
      printed.some((line) => /fail export/.test(line) && line.includes('71000000') && line.endsWith(` target=${target}`))
    ).toBe(true);
    expect(
      logged.some((line) => /fail export/.test(line) && line.includes('71000000') && line.endsWith(` target=${target}`))
    ).toBe(true);
  });

  it('a report-build error fails export', async () => {
    const buildReport = vi.fn(async () => {
      throw new Error('aggregate failed');
    });
    const deliver = vi.fn(async () => {});

    const { deps, printed, logged } = makeDeps({ buildReport, deliver });

    const code = await runSync(deps);

    expect(code).toBe(1);
    expect(deliver).not.toHaveBeenCalled();
    expect(printed.some((line) => /fail export/.test(line) && line.endsWith(' target=webhook'))).toBe(true);
    expect(logged.some((line) => /fail export/.test(line) && line.endsWith(' target=webhook'))).toBe(true);
  });

  it('the OTLP files not built → the JSON report alone is delivered, fail export naming what was sent, the marker kept, exit 1', async () => {
    const writeMarker = vi.fn(async () => {});
    const deliver = vi.fn<SyncDeps['deliver']>(async () => {});
    const { deps, printed } = makeDeps({
      buildOtlpFiles: async () => {
        throw new Error('folder unreadable');
      },
      deliver,
      writeMarker,
    });

    expect(await runSync(deps)).toBe(1);

    expect(deliver).toHaveBeenCalledWith('webhook', BASE_SETTINGS, 'Jane.Doe@x.com', expect.anything());
    expect([...deliver.mock.calls[0][3]]).toEqual([REPORT]);
    expect(printed[0]).toBe(
      `${NOW.toISOString()} fail export OTLP files not built, the marker stays and the next run tries them again: folder unreadable (sent ${REPORT.fileName} ${REPORT.bytes.length}) target=webhook`
    );
    expect(writeMarker).not.toHaveBeenCalled();
  });

  /** Two OTLP files of 1024 bytes each, as the folder's builder answers. */
  const twoOtlpFiles = (extra: { warning?: string; leftOut?: string } = {}): SyncFiles =>
    Object.assign(
      [
        { fileName: 'a.part-01-of-02.otlp.jsonl.gz', bytes: Buffer.alloc(1024), contentType: 'application/gzip' },
        { fileName: 'a.part-02-of-02.otlp.jsonl.gz', bytes: Buffer.alloc(1024), contentType: 'application/gzip' },
      ],
      extra
    );

  it('the JSON report not built beside two OTLP files → the two delivered, fail export naming what was sent, exit 1', async () => {
    const writeMarker = vi.fn(async () => {});
    const deliver = vi.fn<SyncDeps['deliver']>(async () => {});
    const { deps, printed } = makeDeps({
      buildReport: async () => {
        throw new Error('aggregate failed');
      },
      buildOtlpFiles: async () => twoOtlpFiles(),
      deliver,
      writeMarker,
    });

    expect(await runSync(deps)).toBe(1);

    expect(deliver.mock.calls[0][3].map((file) => file.fileName)).toEqual(['a.part-01-of-02.otlp.jsonl.gz', 'a.part-02-of-02.otlp.jsonl.gz']);
    expect(printed).toEqual([
      `${NOW.toISOString()} fail export JSON report not built, the marker stays and the next run tries it again: aggregate failed (sent 2 files 2048) target=webhook`,
    ]);
    expect(writeMarker).not.toHaveBeenCalled();
  });

  it('a session not read beside built files → ok sent with the warning, exit 0, the marker kept', async () => {
    const writeMarker = vi.fn(async () => {});
    const { deps, printed } = makeDeps({
      buildOtlpFiles: async () => twoOtlpFiles({ warning: 'W', leftOut: 'L' }),
      writeMarker,
    });

    expect(await runSync(deps)).toBe(0);

    expect(printed).toEqual([`${NOW.toISOString()} ok sent 3 files 2055 (warning: W) (warning: L) target=webhook`]);
    expect(writeMarker).not.toHaveBeenCalled();
  });

  it('no file built and a session left out → skip with the warning, exit 0, the marker kept', async () => {
    const writeMarker = vi.fn(async () => {});
    const { deps, printed } = makeDeps({
      buildReport: async () => null,
      buildOtlpFiles: async () => Object.assign([], { leftOut: 'L' }),
      writeMarker,
    });

    expect(await runSync(deps)).toBe(0);

    expect(printed).toEqual([`${NOW.toISOString()} skip no sessions in window 2026-10-22-to-2026-10-29 (warning: L) target=webhook`]);
    expect(writeMarker).not.toHaveBeenCalled();
  });

  it('edge: both builders throw → nothing delivered, one fail export line naming both, exit 1', async () => {
    const deliver = vi.fn<SyncDeps['deliver']>(async () => {});
    const { deps, printed } = makeDeps({
      buildOtlpFiles: async () => {
        throw new Error('folder unreadable');
      },
      buildReport: async () => {
        throw new Error('aggregate failed');
      },
      deliver,
    });

    expect(await runSync(deps)).toBe(1);

    expect(deliver).not.toHaveBeenCalled();
    expect(printed).toEqual([
      `${NOW.toISOString()} fail export OTLP files not built, the marker stays and the next run tries them again: folder unreadable; ` +
        'JSON report not built, the marker stays and the next run tries it again: aggregate failed target=webhook',
    ]);
  });

  it('edge: a part not built with two targets → both delivered, two fail export lines, no marker, exit 1', async () => {
    const writeMarker = vi.fn(async () => {});
    const deliver = vi.fn<SyncDeps['deliver']>(async () => {});
    const { deps, printed } = makeDeps({
      loadSettings: async () => BOTH_SETTINGS,
      buildOtlpFiles: async () => {
        throw new Error('folder unreadable');
      },
      deliver,
      writeMarker,
    });

    expect(await runSync(deps)).toBe(1);

    expect(deliver.mock.calls.map((call) => call[0])).toEqual(['webhook', 'git']);
    const line = `${NOW.toISOString()} fail export OTLP files not built, the marker stays and the next run tries them again: folder unreadable (sent ${REPORT.fileName} ${REPORT.bytes.length})`;
    expect(printed).toEqual([`${line} target=webhook`, `${line} target=git`]);
    expect(writeMarker).not.toHaveBeenCalled();
  });

  it('edge: a part not built and a delivery that throws → the fail send line alone, exit 1', async () => {
    const { deps, printed } = makeDeps({
      buildOtlpFiles: async () => {
        throw new Error('folder unreadable');
      },
      deliver: async () => {
        throw new Error('connection refused');
      },
    });

    expect(await runSync(deps)).toBe(1);

    expect(printed).toEqual([`${NOW.toISOString()} fail send connection refused target=webhook`]);
  });

  it('edge: a part not built, a session not read and a session left out → fail export, the two warnings in that order', async () => {
    const { deps, printed } = makeDeps({
      buildReport: async () => {
        throw new Error('aggregate failed');
      },
      buildOtlpFiles: async () => twoOtlpFiles({ warning: 'W-not-read', leftOut: 'L-left-out' }),
    });

    expect(await runSync(deps)).toBe(1);

    expect(printed).toEqual([
      `${NOW.toISOString()} fail export JSON report not built, the marker stays and the next run tries it again: aggregate failed (sent 2 files 2048) ` +
        '(warning: W-not-read) (warning: L-left-out) target=webhook',
    ]);
  });

  it('a move of the local spool that fails → the run goes on: ok sent, exit 0', async () => {
    const { deps, printed } = makeDeps({
      sweepLocalSpool: async () => {
        throw new Error('spool unreadable');
      },
    });

    expect(await runSync(deps)).toBe(0);

    expect(printed[0]).toBe(`2026-10-29T00:00:00.000Z ok sent ${REPORT.fileName} ${REPORT.bytes.length} target=webhook`);
  });

  it('no resolvable identity fails setup without building a report, and carries no target', async () => {
    const buildReport = vi.fn(async () => REPORT);

    const { deps, printed, logged } = makeDeps({
      resolveIdentity: async () => {
        throw new SyncIdentityMissingError();
      },
      buildReport,
    });

    const code = await runSync(deps);

    expect(code).toBe(1);
    expect(buildReport).not.toHaveBeenCalled();
    expect(printed.some((line) => /fail setup/.test(line))).toBe(true);
    expect(logged.some((line) => /fail setup/.test(line))).toBe(true);
    expect(printed.some((line) => / target=/.test(line))).toBe(false);
  });

  it('builds the daily window from the webhook marker, starting at least 10 days back for a 10-day-old marker with a 7 day lookback', async () => {
    const lastSent = new Date(NOW.getTime() - 10 * DAY_MS);
    const readMarker = vi.fn(async () => lastSent);
    const buildReport = vi.fn(async () => REPORT);

    const { deps } = makeDeps({ readMarker, buildReport });

    const code = await runSync(deps);

    expect(code).toBe(0);
    expect(readMarker).toHaveBeenCalledWith('webhook', NOW);

    const passedWindow = buildReport.mock.calls[0]?.[0]?.window;
    expect(passedWindow.to).toEqual(NOW);
    expect(NOW.getTime() - passedWindow.from.getTime()).toBeGreaterThanOrEqual(10 * DAY_MS);
  });

  it('uses the installed lookbackDays for the window when there is no marker', async () => {
    const buildReport = vi.fn(async () => REPORT);
    const { deps } = makeDeps({
      loadSettings: async () => ({ ...BASE_SETTINGS, lookbackDays: 14 }),
      buildReport,
    });

    await runSync(deps);

    const passedWindow = buildReport.mock.calls[0]?.[0]?.window;
    expect(passedWindow.from).toEqual(new Date(NOW.getTime() - 14 * DAY_MS));
  });

  it.each([
    ['always', 'linux', true],
    ['windows', 'linux', false],
    ['windows', 'win32', true],
    ['never', 'win32', false],
  ] as const)('passes includeExternal for policy %s on %s as %s', async (policy, platform, expected) => {
    const buildReport = vi.fn(async () => REPORT);
    const { deps } = makeDeps({
      loadSettings: async () => ({ ...BASE_SETTINGS, includeExternal: policy }),
      platform,
      buildReport,
    });

    await runSync(deps);

    expect(buildReport.mock.calls[0]?.[0]?.includeExternal).toBe(expected);
  });

  it('still resolves to an exit code when the run log cannot be written', async () => {
    const { deps, printed } = makeDeps({
      appendLog: async () => {
        throw new Error('EACCES: analytics-sync.log');
      },
    });

    await expect(runSync(deps)).resolves.toBe(0);
    expect(printed.some((line) => /ok sent/.test(line))).toBe(true);
  });

  it('still resolves to 1 when the run log cannot be written on a failure', async () => {
    const { deps } = makeDeps({
      loadSettings: async () => null,
      appendLog: async () => {
        throw new Error('ENOSPC');
      },
    });

    await expect(runSync(deps)).resolves.toBe(1);
  });

  it('a marker write failure after a 2xx deliver logs one ok sent line with a warning, not fail setup', async () => {
    const { deps, printed, logged } = makeDeps({
      writeMarker: async () => {
        throw new Error('EACCES: analytics-last-sent');
      },
    });

    const code = await runSync(deps);

    expect(code).toBe(0);
    expect(logged).toHaveLength(1);
    expect(printed).toHaveLength(1);
    expect(logged[0]).toMatch(/ ok sent /);
    expect(logged[0]).toMatch(/marker/);
    expect(logged[0]).not.toMatch(/fail/);
    expect(logged[0]).toMatch(/ target=webhook$/);
  });

  it('never throws, even when an unexpected error occurs reading settings', async () => {
    const { deps } = makeDeps({
      loadSettings: async () => {
        throw new Error('disk on fire');
      },
    });

    await expect(runSync(deps)).resolves.toBe(1);
  });

  describe('git-only target', () => {
    it('delivers to git, moves the git marker, and logs target=git', async () => {
      const writeMarker = vi.fn(async () => {});
      const deliver = vi.fn(async () => {});

      const { deps, printed, logged } = makeDeps({
        loadSettings: async () => GIT_ONLY_SETTINGS,
        deliver,
        writeMarker,
      });

      const code = await runSync(deps);

      expect(code).toBe(0);
      expect(deliver).toHaveBeenCalledWith('git', GIT_ONLY_SETTINGS, 'Jane.Doe@x.com', [REPORT]);
      expect(writeMarker).toHaveBeenCalledWith('git', NOW);
      expect(printed.some((line) => line.includes('ok sent') && line.endsWith(' target=git'))).toBe(true);
      expect(logged.some((line) => line.includes('ok sent') && line.endsWith(' target=git'))).toBe(true);
    });

    it('a git delivery failure fails send with the gitHint, and never touches the webhook marker', async () => {
      const writeMarker = vi.fn(async () => {});
      const deliver = vi.fn(async () => {
        throw new SyncGitError('redacted git failure', 'auth');
      });

      const { deps, printed } = makeDeps({
        loadSettings: async () => GIT_ONLY_SETTINGS,
        deliver,
        writeMarker,
      });

      const code = await runSync(deps);

      expect(code).toBe(1);
      expect(writeMarker).not.toHaveBeenCalled();
      expect(printed.some((line) => /fail send/.test(line) && line.endsWith(' target=git'))).toBe(true);
      expect(printed.some((line) => line.includes('redacted git failure'))).toBe(true);
      expect(printed.some((line) => /SSH key|credentials/.test(line))).toBe(true);
    });

    it('an empty window for git skips delivery and logs skip ... target=git, no deliver call (AC9)', async () => {
      const deliver = vi.fn(async () => {});
      const buildReport = vi.fn(async () => null);

      const { deps, printed, logged } = makeDeps({
        loadSettings: async () => GIT_ONLY_SETTINGS,
        deliver,
        buildReport,
      });

      const code = await runSync(deps);

      expect(code).toBe(0);
      expect(deliver).not.toHaveBeenCalled();
      expect(printed.some((line) => /\bskip\b/.test(line) && line.endsWith(' target=git'))).toBe(true);
      expect(logged.some((line) => /\bskip\b/.test(line) && line.endsWith(' target=git'))).toBe(true);
    });
  });

  it('a multi-line git error is logged as exactly one line ending in target=git (CR-007)', async () => {
    const stderr = [
      'To git.example.invalid:team/analytics.git',
      ' ! [remote rejected] HEAD -> main (pre-receive hook declined)',
      "error: failed to push some refs to 'git.example.invalid:team/analytics.git'",
      'hint: see the remote output',
    ].join('\n');
    const { deps, printed, logged } = makeDeps({
      loadSettings: async () => GIT_ONLY_SETTINGS,
      deliver: async () => {
        throw new SyncGitError(stderr, 'protected');
      },
    });

    const code = await runSync(deps);

    expect(code).toBe(1);
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toMatch(/[\r\n]/);
    expect(logged[0]).toMatch(/ fail send .*pre-receive hook declined.*failed to push/);
    expect(logged[0]).toMatch(/ target=git$/);
    expect(printed[0]).toBe(logged[0]);
  });

  describe('both targets configured', () => {
    it('delivers to both, each marker moving only after its own successful delivery (AC7)', async () => {
      const writeMarker = vi.fn(async () => {});
      const deliver = vi.fn(async (target: TargetId) => {
        if (target === 'git') {
          throw new SyncGitError('push failed', 'unreachable');
        }
      });

      const { deps, logged } = makeDeps({
        loadSettings: async () => BOTH_SETTINGS,
        deliver,
        writeMarker,
      });

      const code = await runSync(deps);

      expect(code).toBe(1);
      expect(deliver).toHaveBeenCalledTimes(2);
      expect(writeMarker).toHaveBeenCalledTimes(1);
      expect(writeMarker).toHaveBeenCalledWith('webhook', NOW);

      expect(logged).toHaveLength(2);
      expect(logged.some((line) => /ok sent/.test(line) && line.endsWith(' target=webhook'))).toBe(true);
      expect(logged.some((line) => /fail send/.test(line) && line.endsWith(' target=git'))).toBe(true);
    });

    it('a webhook marker read failure fails that target in setup and still delivers to git (CR-006)', async () => {
      const deliver = vi.fn(async () => {});
      const writeMarker = vi.fn(async () => {});
      const readMarker = vi.fn(async (target: TargetId) => {
        if (target === 'webhook') {
          throw Object.assign(new Error('EACCES: permission denied, open analytics-last-sent'), { code: 'EACCES' });
        }
        return null;
      });

      const { deps, logged } = makeDeps({
        loadSettings: async () => BOTH_SETTINGS,
        deliver,
        writeMarker,
        readMarker,
      });

      const code = await runSync(deps);

      expect(code).toBe(1);
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(deliver).toHaveBeenCalledWith('git', BOTH_SETTINGS, 'Jane.Doe@x.com', [REPORT]);
      expect(writeMarker).toHaveBeenCalledWith('git', NOW);
      expect(logged).toHaveLength(2);
      expect(logged[0]).toMatch(/ fail setup .*EACCES.* target=webhook$/);
      expect(logged[1]).toMatch(/ ok sent .* target=git$/);
    });

    it('reads each target window from its own marker', async () => {
      // BOTH_SETTINGS has lookbackDays: 7 — the webhook marker is recent enough that the
      // 7-day lookback dominates its window, while the git marker is old enough (9 days)
      // that its window is instead anchored to that marker (plus the 1h safety margin).
      const webhookMarker = new Date(NOW.getTime() - 2 * DAY_MS);
      const gitMarker = new Date(NOW.getTime() - 9 * DAY_MS);
      const readMarker = vi.fn(async (target: TargetId) => (target === 'git' ? gitMarker : webhookMarker));
      const buildReport = vi.fn(async () => REPORT);

      const { deps } = makeDeps({
        loadSettings: async () => BOTH_SETTINGS,
        readMarker,
        buildReport,
      });

      await runSync(deps);

      expect(readMarker).toHaveBeenCalledWith('webhook', NOW);
      expect(readMarker).toHaveBeenCalledWith('git', NOW);

      const webhookWindow = buildReport.mock.calls[0]?.[0]?.window;
      const gitWindow = buildReport.mock.calls[1]?.[0]?.window;
      expect(webhookWindow.from).toEqual(new Date(NOW.getTime() - 7 * DAY_MS));
      expect(gitWindow.from).toEqual(new Date(gitMarker.getTime() - HOUR_MS));
    });
  });
});

describe('runSync — a change of the sync email', () => {
  const CHANGE = 'warn sync email changed from old@x.com to Jane.Doe@x.com: the sessions of the lookback go out under Jane.Doe@x.com too';

  it('a run whose email differs from the marker → the warn line once before the lines of its two targets, each delivered under the new email', async () => {
    const deliveries: Array<[TargetId, string]> = [];
    const writeEmailMarker = vi.fn(async () => {});
    const { deps, printed, logged } = makeDeps({
      loadSettings: async () => BOTH_SETTINGS,
      readEmailMarker: async () => ({ email: 'old@x.com' }),
      deliver: async (target, _settings, email) => {
        deliveries.push([target, email]);
      },
      writeEmailMarker,
    });

    expect(await runSync(deps)).toBe(0);

    expect(printed[0]).toBe(`2026-10-29T00:00:00.000Z ${CHANGE}`);
    expect(logged[0]).toBe(`2026-10-29T00:00:00.000Z ${CHANGE}`);
    expect(printed.filter((line) => line.includes('sync email changed'))).toHaveLength(1);
    expect(printed.slice(1).map((line) => line.split(' target=')[1])).toEqual(['webhook', 'git']);
    expect(deliveries).toEqual([['webhook', 'Jane.Doe@x.com'], ['git', 'Jane.Doe@x.com']]);
    expect(writeEmailMarker).toHaveBeenCalledWith({ email: 'Jane.Doe@x.com' });
  });

  it('a delivery that fails on every target → the email marker not written, the next run logs the change again', async () => {
    let stored: SyncEmailMarker | null = { email: 'old@x.com' };
    const { deps, printed } = makeDeps({
      loadSettings: async () => BOTH_SETTINGS,
      readEmailMarker: async () => stored,
      writeEmailMarker: async (marker) => {
        stored = marker;
      },
      deliver: async () => {
        throw new Error('connection refused');
      },
    });

    expect(await runSync(deps)).toBe(1);
    expect(stored).toEqual({ email: 'old@x.com' });
    printed.length = 0;

    expect(await runSync(deps)).toBe(1);
    expect(printed[0]).toBe(`2026-10-29T00:00:00.000Z ${CHANGE}`);
  });

  it.each([
    ['an email that differs only in case and spaces', { email: ' jane.doe@X.COM ' }],
    ['no marker', null],
  ])('%s → no warn line, the marker written with the run\'s email', async (_case, stored) => {
    const writeEmailMarker = vi.fn(async () => {});
    const { deps, printed } = makeDeps({ readEmailMarker: async () => stored, writeEmailMarker });

    expect(await runSync(deps)).toBe(0);

    expect(printed.some((line) => line.includes('sync email changed'))).toBe(false);
    expect(writeEmailMarker).toHaveBeenCalledWith({ email: 'Jane.Doe@x.com' });
  });

  it('a time marker kept (a part not built) → the email marker still written after the delivery', async () => {
    const writeMarker = vi.fn(async () => {});
    const writeEmailMarker = vi.fn(async () => {});
    const { deps, printed } = makeDeps({
      buildOtlpFiles: async () => {
        throw new Error('disk gone');
      },
      writeMarker,
      writeEmailMarker,
    });

    expect(await runSync(deps)).toBe(1);

    expect(printed[0]).toContain(' fail export OTLP files not built, the marker stays and the next run tries them again: disk gone (sent ');
    expect(writeMarker).not.toHaveBeenCalled();
    expect(writeEmailMarker).toHaveBeenCalledWith({ email: 'Jane.Doe@x.com' });
  });

  it('an email marker that cannot be written → a warning on the target\'s line, exit 0', async () => {
    const { deps, printed } = makeDeps({
      writeEmailMarker: async () => {
        throw new Error('read-only file system');
      },
    });

    expect(await runSync(deps)).toBe(0);

    expect(printed[0]).toBe(
      `2026-10-29T00:00:00.000Z ok sent ${REPORT.fileName} ${REPORT.bytes.length} (warning: sync email marker not saved, the next run compares the email with the one before: read-only file system) target=webhook`
    );
  });
});

describe('runSync — the files of a run', () => {
  const BASE = 'codemie-analytics-jane-doe-x-com-18de50db-2026-10-29';
  let home: string;
  /** The files each delivery got: target, then the file names. */
  let delivered: Array<[TargetId, string[]]>;
  /** The byte size of each file delivered, in delivery order. */
  let deliveredSizes: number[];
  let markers: TargetId[];

  const folder = () => join(home, 'analytics', 'sessions');
  /** A folder session written inside the run's window. */
  function folderSession(id: string, lines: string[]): void {
    mkdirSync(folder(), { recursive: true });
    const path = join(folder(), `${id}.hooks.jsonl`);
    writeFileSync(path, lines.map((line) => line + '\n').join(''));
    const at = new Date(NOW.getTime() - HOUR_MS);
    utimesSync(path, at, at);
  }

  async function harness(overrides: Partial<SyncDeps> = {}) {
    const { buildOtlpFiles } = await import('../otlp-file-builder.js');
    return makeDeps({
      buildReport: async (opts) => ({ fileName: `${opts.baseName}.report.json`, bytes: Buffer.from('{}') }),
      buildOtlpFiles: (input) => buildOtlpFiles(input),
      deliver: async (target, _settings, _email, reports) => {
        delivered.push([target, reports.map((report) => report.fileName)]);
        deliveredSizes.push(...reports.map((report) => report.bytes.length));
      },
      writeMarker: async (target) => {
        markers.push(target);
      },
      ...overrides,
    });
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'run-sync-files-'));
    vi.stubEnv('CODEMIE_HOME', home);
    delivered = [];
    deliveredSizes = [];
    markers = [];
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await (await import('@/utils/logger.js')).logger.close();
    rmSync(home, { recursive: true, force: true });
  });

  it('no analytics folder → the JSON report alone, named for the email, the id and the date', async () => {
    const { deps, printed } = await harness();

    expect(await runSync(deps)).toBe(0);

    expect(delivered).toEqual([['webhook', [`${BASE}.report.json`]]]);
    expect(printed[0]).toBe(`2026-10-29T00:00:00.000Z ok sent ${BASE}.report.json 2 target=webhook`);
  });

  it('a folder session in the window → its OTLP file before the report, one line for both, the marker moved', async () => {
    folderSession('s1', ['{"resourceLogs":[]}']);
    const { deps, printed } = await harness();

    expect(await runSync(deps)).toBe(0);

    expect(delivered).toEqual([['webhook', [`${BASE}.otlp.jsonl.gz`, `${BASE}.report.json`]]]);
    expect(printed[0]).toBe(`2026-10-29T00:00:00.000Z ok sent 2 files ${deliveredSizes[0] + deliveredSizes[1]} target=webhook`);
    expect(markers).toEqual(['webhook']);
  });

  it('a folder with no session in the window → no OTLP file', async () => {
    folderSession('old', ['{"resourceLogs":[]}']);
    utimesSync(join(folder(), 'old.hooks.jsonl'), new Date('2026-01-01T00:00:00.000Z'), new Date('2026-01-01T00:00:00.000Z'));
    const { deps } = await harness();

    await runSync(deps);

    expect(delivered).toEqual([['webhook', [`${BASE}.report.json`]]]);
  });

  it('nothing at all → skip, nothing sent, the marker kept', async () => {
    const { deps, printed } = await harness({ buildReport: async () => null });

    expect(await runSync(deps)).toBe(0);

    expect(delivered).toEqual([]);
    expect(markers).toEqual([]);
    expect(printed[0]).toMatch(/ skip no sessions in window .* target=webhook$/);
  });

  it('two runs over one window deliver the same line ids', async () => {
    const line = (id: string) => JSON.stringify({ resourceLogs: [{ resource: { attributes: [{ key: 'codemie.line_id', value: { stringValue: id } }] } }] });
    folderSession('s1', [line('s1.hooks.jsonl:aa'), line('s1.hooks.jsonl:bb')]);
    const files: Buffer[] = [];
    const { buildOtlpFiles } = await import('../otlp-file-builder.js');
    const { deps } = await harness({
      buildOtlpFiles: async (input) => {
        const built = await buildOtlpFiles(input);
        files.push(...(built ?? []).map((file) => file.bytes));
        return built;
      },
    });

    await runSync(deps);
    await runSync(deps);

    const ids = files.map((bytes) => gunzipSync(bytes).toString('utf-8').match(/s1\.hooks\.jsonl:[a-z]+/g));
    expect(ids).toEqual([['s1.hooks.jsonl:aa', 's1.hooks.jsonl:bb'], ['s1.hooks.jsonl:aa', 's1.hooks.jsonl:bb']]);
  });

  /** A run with the real move of the local spool over one session past its grace there: what the run's files hold. */
  async function runOverSpooledSession(): Promise<{ built: string; spooled: string[] }> {
    const { withSpoolRoot } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-paths.js');
    const { appendSpool } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-io.js');
    const { realSyncDeps } = await import('../run-sync.js');
    const spool = join(home, 'analytics', 'spool');
    const event = { type: 'agent.prompt.submit', session_id: 'sp-1', event_id: 'e1' };
    await withSpoolRoot(spool, () =>
      appendSpool('sp-1', 'hooks', JSON.stringify({ agentName: 'claude-code-otlp', hookEvent: JSON.stringify(event) }) + '\n')
    );
    const old = new Date(Date.now() - 2 * HOUR_MS);
    for (const name of readdirSync(spool)) utimesSync(join(spool, name), old, old);
    let built: string[] = [];
    const { buildOtlpFiles } = await import('../otlp-file-builder.js');
    const { deps } = await harness({
      now: () => new Date(),
      sweepLocalSpool: realSyncDeps().sweepLocalSpool,
      buildOtlpFiles: async (input) => {
        const files = await buildOtlpFiles(input);
        built = (files ?? []).map((file) => gunzipSync(file.bytes).toString('utf-8'));
        return files;
      },
    });

    await runSync(deps);
    return { built: built.join(''), spooled: readdirSync(spool).filter((name) => name.startsWith('sp-1')) };
  }

  it('a session past its grace still in the local spool, no daemon running → in this run\'s file', async () => {
    // Imported anew, so the daemon state's path is read under this test's home, where no state file is.
    vi.resetModules();
    const { built, spooled } = await runOverSpooledSession();

    expect(built).toContain('"stringValue":"e1"');
    expect(spooled).toEqual([]);
  });

  it('a session past its grace still in the local spool, a live local daemon → left in the spool, not in this run\'s file', async () => {
    // Imported anew, so the daemon state's path is read under this test's home.
    vi.resetModules();
    const { daemonStartedAt } = await import('@/cli/commands/proxy/daemon-manager.js');
    writeFileSync(
      join(home, 'proxy-daemon.json'),
      JSON.stringify({ pid: process.pid, port: 4999, url: 'http://127.0.0.1:4999', profile: '', gatewayKey: 'k', mode: 'local', startedAt: daemonStartedAt() })
    );

    const { built, spooled } = await runOverSpooledSession();

    expect(built).not.toContain('"stringValue":"e1"');
    expect(spooled).toContain('sp-1.hooks.ndjson');
  });

  it('an id file that cannot be read → fail export naming it, the marker kept, the next target still run', async () => {
    // Imported anew, so the id file's path is read under this test's home.
    vi.resetModules();
    const { exportInstallationId } = await import('../export-name.js');
    const idFile = join(home, 'installation-id');
    // A directory where the id file belongs: a read that fails on every platform, whoever runs it.
    mkdirSync(idFile);
    let reads = 0;
    const { deps, printed } = await harness({
      loadSettings: async () => BOTH_SETTINGS,
      installationId: async () => {
        reads += 1;
        return reads === 1 ? exportInstallationId() : 'install-1';
      },
    });

    expect(await runSync(deps)).toBe(1);

    expect(printed[0].startsWith(`2026-10-29T00:00:00.000Z fail export The installation id in ${idFile} cannot be read (`)).toBe(true);
    expect(printed[0].endsWith('). Remove the file and the next run makes a new id. target=webhook')).toBe(true);
    expect(delivered).toEqual([['git', [`${BASE}.report.json`]]]);
    expect(markers).toEqual(['git']);
  });

  it('a broken session record written in the window → named on the line by its path, the marker moved', async () => {
    const { buildSyncReport } = await import('../report-builder.js');
    const recent = join(home, 'recent.json');
    const old = join(home, 'old.json');
    writeFileSync(recent, '7');
    writeFileSync(old, '7');
    const at = new Date(NOW.getTime() - HOUR_MS);
    utimesSync(recent, at, at);
    utimesSync(old, new Date('2026-01-01T00:00:00.000Z'), new Date('2026-01-01T00:00:00.000Z'));
    const source: AnalyticsSource = {
      load: async () => ({
        rawSessions: [],
        leftOut: [
          { path: recent, reason: 'unparsable', message: 'not a JSON object' },
          { path: old, reason: 'unparsable', message: 'not a JSON object' },
        ],
      }),
    };
    folderSession('s1', ['{"resourceLogs":[]}']);
    const { deps, printed } = await harness({ source, buildReport: buildSyncReport });

    expect(await runSync(deps)).toBe(0);

    expect(delivered).toEqual([['webhook', [`${BASE}.otlp.jsonl.gz`]]]);
    expect(printed[0]).toBe(
      `2026-10-29T00:00:00.000Z ok sent ${BASE}.otlp.jsonl.gz ${deliveredSizes[0]} (warning: 1 session record left out, fix or remove it: ${recent} (not a JSON object)) target=webhook`
    );
    expect(markers).toEqual(['webhook']);
  });

  it('five broken session records written in the window → the five named on the line', async () => {
    const { buildSyncReport } = await import('../report-builder.js');
    const records = ['r1', 'r2', 'r3', 'r4', 'r5'].map((name) => join(home, `${name}.json`));
    const at = new Date(NOW.getTime() - HOUR_MS);
    for (const path of records) {
      writeFileSync(path, '7');
      utimesSync(path, at, at);
    }
    const source: AnalyticsSource = {
      load: async () => ({
        rawSessions: [],
        leftOut: records.map((path) => ({ path, reason: 'unparsable' as const, message: 'not a JSON object' })),
      }),
    };
    folderSession('s1', ['{"resourceLogs":[]}']);
    const { deps, printed } = await harness({ source, buildReport: buildSyncReport });

    expect(await runSync(deps)).toBe(0);

    expect(printed[0]).toBe(
      `2026-10-29T00:00:00.000Z ok sent ${BASE}.otlp.jsonl.gz ${deliveredSizes[0]} (warning: 5 session records left out, fix or remove them: ` +
        `${records[0]} (not a JSON object), ${records[1]} (not a JSON object), ${records[2]} (not a JSON object), ` +
        `${records[3]} (not a JSON object), ${records[4]} (not a JSON object)) target=webhook`
    );
  });

  it('a sessions folder that cannot be listed → the folder sent, fail export naming the report and the error, the marker kept, exit 1', async () => {
    const { buildSyncReport } = await import('../report-builder.js');
    const source: AnalyticsSource = {
      load: async () => {
        throw Object.assign(new Error(`EACCES: permission denied, scandir '${join(home, 'sessions')}'`), { code: 'EACCES' });
      },
    };
    folderSession('s1', ['{"resourceLogs":[]}']);
    const { deps, printed } = await harness({ source, buildReport: buildSyncReport });

    expect(await runSync(deps)).toBe(1);

    expect(delivered).toEqual([['webhook', [`${BASE}.otlp.jsonl.gz`]]]);
    expect(printed[0]).toBe(
      `2026-10-29T00:00:00.000Z fail export JSON report not built, the marker stays and the next run tries it again: EACCES: permission denied, scandir '${join(home, 'sessions')}' (sent ${BASE}.otlp.jsonl.gz ${deliveredSizes[0]}) target=webhook`
    );
    expect(markers).toEqual([]);
  });

  it('a changed sync email → every session of the window in one file under the new email and its user.email', async () => {
    const hookLine = (ms: number) => JSON.stringify({
      resourceLogs: [{
        resource: { attributes: [] },
        scopeLogs: [{ logRecords: [{ attributes: [
          { key: 'event_type', value: { stringValue: 'agent.session.start' } },
          { key: 'timestamp', value: { stringValue: new Date(ms).toISOString() } },
        ] }] }],
      }],
    });
    folderSession('s-before', [hookLine(NOW.getTime() - 5 * HOUR_MS)]);
    folderSession('s-after', [hookLine(NOW.getTime() - 2 * HOUR_MS)]);
    const sent: Array<{ email: string; name: string; text: string }> = [];
    const { deps } = await harness({
      buildReport: async () => null,
      readEmailMarker: async () => ({ email: 'old@x.com' }),
      deliver: async (_target, _settings, email, reports) => {
        for (const report of reports) sent.push({ email, name: report.fileName, text: gunzipSync(report.bytes).toString('utf-8') });
      },
    });

    expect(await runSync(deps)).toBe(0);

    expect(sent.map(({ email, name }) => [email, name])).toEqual([['Jane.Doe@x.com', `${BASE}.otlp.jsonl.gz`]]);
    expect(sent[0].text).toContain(new Date(NOW.getTime() - 5 * HOUR_MS).toISOString());
    expect(sent[0].text).toContain(new Date(NOW.getTime() - 2 * HOUR_MS).toISOString());
    expect(sent[0].text).toContain('{"key":"user.email","value":{"stringValue":"Jane.Doe@x.com"}}');
    expect(sent[0].text).not.toContain('old@x.com');
  });

  it('the real loader and source: a broken record beside a good session → ok sent with the report, the record named by its path', async () => {
    // Every home the native discovery reads is one of the test's own, holding none; set before the modules load, as
    // some read theirs at load.
    for (const name of ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) {
      vi.stubEnv(name, home);
    }
    vi.stubEnv('CODEX_HOME', join(home, '.codex'));
    vi.stubEnv('COPILOT_HOME', join(home, '.copilot'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, '.claude'));
    vi.stubEnv('GEMINI_HOME', join(home, '.gemini'));
    vi.stubEnv('KIMI_CODE_HOME', join(home, '.kimi-code'));
    vi.stubEnv('PI_CODING_AGENT_DIR', join(home, '.pi', 'agent'));
    vi.stubEnv('PI_CODING_AGENT_SESSION_DIR', join(home, '.pi', 'agent', 'sessions'));
    vi.resetModules();
    const { buildSyncReport } = await import('../report-builder.js');
    const { SessionsSource } = await import('../../sources/sessions-source.js');
    const sessions = join(home, 'sessions');
    mkdirSync(sessions, { recursive: true });
    const id = 'aaaaaaaa-1111-4222-8333-444444444444';
    const startTime = NOW.getTime() - HOUR_MS;
    writeFileSync(
      join(sessions, `${id}.json`),
      JSON.stringify({ sessionId: id, startTime, status: 'active', agentName: 'claude', provider: 'ai-run-sso', workingDirectory: '/tmp/project' })
    );
    writeFileSync(
      join(sessions, `${id}_metrics.jsonl`),
      JSON.stringify({ recordId: 'd1', sessionId: id, agentSessionId: id, timestamp: startTime + 1000, gitBranch: 'main', tools: { Read: 1 }, syncStatus: 'pending', syncAttempts: 0 }) + '\n'
    );
    const broken = join(sessions, 'broken.json');
    writeFileSync(broken, '7');
    const at = new Date(NOW.getTime() - HOUR_MS);
    utimesSync(broken, at, at);
    const { deps, printed } = await harness({ source: new SessionsSource(), buildReport: buildSyncReport });

    expect(await runSync(deps)).toBe(0);

    expect(delivered).toEqual([['webhook', [`${BASE}.report.json`]]]);
    expect(printed[0]).toBe(
      `2026-10-29T00:00:00.000Z ok sent ${BASE}.report.json ${deliveredSizes[0]} (warning: 1 session record left out, fix or remove it: ${broken} (not a JSON object)) target=webhook`
    );
  });

  it('a session stream that is not a file → sent, the session named, the marker moved, exit 0', async () => {
    folderSession('good', ['{"resourceLogs":[]}']);
    mkdirSync(join(folder(), 'bad.hooks.jsonl'));
    const at = new Date(NOW.getTime() - HOUR_MS);
    utimesSync(join(folder(), 'bad.hooks.jsonl'), at, at);
    const { deps, printed } = await harness();

    expect(await runSync(deps)).toBe(0);

    expect(printed[0]).toContain(` ok sent 2 files ${deliveredSizes[0] + deliveredSizes[1]} (warning: OTLP files built without 1 session, the marker is not kept for them: `);
    expect(markers).toEqual(['webhook']);
  });
});
