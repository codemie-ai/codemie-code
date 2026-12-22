/**
 * The daily OTLP files of the analytics folder: its sessions inside the window, every whole line in file order, each
 * file one or more gzip members built to the build size; a single line up to the limit is a file of its own.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

/** Runs before an `open` of a folder file reaches the file system; a throw fails the open. */
let beforeRead: ((path: string) => void) | undefined;
/** Runs before a `stat` reaches the file system; a throw fails the stat. */
let beforeStat: ((path: string) => void) | undefined;
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...real,
    open: (async (...args: Parameters<typeof real.open>) => {
      beforeRead?.(String(args[0]));
      return real.open(...args);
    }) as typeof real.open,
    stat: (async (...args: Parameters<typeof real.stat>) => {
      beforeStat?.(String(args[0]));
      return real.stat(...args);
    }) as typeof real.stat,
  };
});

const { buildOtlpFiles } = await import('../otlp-file-builder.js');
const { exportBaseName } = await import('../export-name.js');

const NOW = new Date('2026-11-25T03:00:00.000Z');
const FROM = new Date('2026-11-24T02:00:00.000Z');
const WINDOW = { from: FROM, to: NOW, label: 'w' };
let home: string;

const folder = () => join(home, 'analytics', 'sessions');

/** Writes a folder file and sets its mtime. */
function file(name: string, text: string, mtime: Date = new Date('2026-11-24T12:00:00.000Z')): void {
  mkdirSync(folder(), { recursive: true });
  writeFileSync(join(folder(), name), text);
  utimesSync(join(folder(), name), mtime, mtime);
}

const INSTALLATION_ID = 'install-0001';

/** A build for `email` over `window`; `cap` is both sizes unless `max` names the limit apart. */
async function build(email = 'A.B@example.com', cap?: number, max: number | undefined = cap, installationId = INSTALLATION_ID, window = WINDOW) {
  const input = { window, email, baseName: exportBaseName(email, NOW, installationId) };
  return cap === undefined ? buildOtlpFiles(input) : buildOtlpFiles(input, { build: cap, max: max! });
}

/** The text of a build of one file. */
async function single(): Promise<string> {
  const reports = await build();
  expect(reports).toHaveLength(1);
  return gunzipSync(reports![0].bytes).toString('utf-8');
}

/** `count` lines of hex that gzip barely shrinks, so a small cap is reached by few lines. */
function hexLines(seed: string, count: number): string {
  return Array.from({ length: count }, (_, i) => createHash('sha256').update(`${seed}${i}`).digest('hex') + '\n').join('');
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'otlp-file-builder-'));
  vi.stubEnv('CODEMIE_HOME', home);
  beforeRead = undefined;
  beforeStat = undefined;
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('buildOtlpFiles', () => {
  it('takes the sessions inside the window, their files in order, sessions by id, as one file', async () => {
    file('s2.otel_traces.jsonl', 's2-traces\n');
    file('s2.hooks.jsonl', 's2-hook-1\ns2-hook-2\n');
    file('s1.otel_metrics.jsonl', 's1-metrics\n');
    file('s1.otel_logs.jsonl', 's1-logs\n');
    file('s1.hooks.jsonl', 's1-hook\n');
    file('old.hooks.jsonl', 'old-hook\n', new Date('2026-11-20T00:00:00.000Z'));

    const reports = await build();

    expect(reports?.map((report) => report.fileName)).toEqual(['codemie-analytics-a-b-example-com-b2839ae5-2026-11-25.otlp.jsonl.gz']);
    expect(reports![0].contentType).toBe('application/gzip');
    expect(gunzipSync(reports![0].bytes).toString('utf-8')).toBe('s1-hook\ns1-logs\ns1-metrics\ns2-hook-1\ns2-hook-2\ns2-traces\n');
  });

  it('a file of several pieces is those pieces joined', async () => {
    file('s1.hooks.jsonl', 's1-hook\n');
    file('s1.otel_logs.jsonl', 's1-logs\n');

    const reports = (await build())!;

    expect(reports).toHaveLength(1);
    expect(reports[0].bytes.equals(Buffer.concat([gzipSync('s1-hook\n'), gzipSync('s1-logs\n')]))).toBe(true);
  });

  it('a file of more than one chunk: every line once, in order', async () => {
    const lines = Array.from({ length: 3000 }, (_, i) => String(i).padEnd(999, 'x') + '\n').join('');
    file('big.hooks.jsonl', lines);

    const reports = (await build())!;

    expect(reports).toHaveLength(1);
    expect(gunzipSync(reports[0].bytes).toString('utf-8')).toBe(lines);
    // The last gzip member's own length (ISIZE) is at most one chunk of the text: the stream was compressed chunk by chunk.
    expect(reports[0].bytes.readUInt32LE(reports[0].bytes.length - 4)).toBeLessThanOrEqual(1024 * 1024);
  });

  it('an empty folder or none → null', async () => {
    expect(await build()).toBeNull();
    mkdirSync(folder(), { recursive: true });
    expect(await build()).toBeNull();
  });

  it('a folder of more than one gzip chunk gunzips to its lines', async () => {
    const lines = Array.from({ length: 2000 }, (_, i) => `{"line":${i},"pad":"${'y'.repeat(60)}"}\n`).join('');
    expect(Buffer.byteLength(lines)).toBeGreaterThan(64 * 1024);
    file('big.hooks.jsonl', lines);

    expect(await single()).toBe(lines);
  });

  describe('the cap', () => {
    it('sessions that do not fit together go into the next file, each a whole gzip within the cap', async () => {
      file('s1.hooks.jsonl', hexLines('s1', 1));
      file('s2.hooks.jsonl', hexLines('s2', 1));
      file('s3.hooks.jsonl', hexLines('s3', 2));

      const reports = (await build('A.B@example.com', 160))!;

      expect(reports.map((report) => report.fileName)).toEqual([
        'codemie-analytics-a-b-example-com-b2839ae5-2026-11-25.part-01-of-02.otlp.jsonl.gz',
        'codemie-analytics-a-b-example-com-b2839ae5-2026-11-25.part-02-of-02.otlp.jsonl.gz',
      ]);
      expect(reports.map((report) => report.contentType)).toEqual(['application/gzip', 'application/gzip']);
      const texts = reports.map((report) => gunzipSync(report.bytes).toString('utf-8'));
      expect(texts).toEqual([hexLines('s1', 1) + hexLines('s2', 1), hexLines('s3', 2)]);
      for (const report of reports) expect(report.bytes.length).toBeLessThanOrEqual(160);
    });

    it('a session larger than the cap alone is cut at lines, none lost or repeated, every file within the cap', async () => {
      file('big.hooks.jsonl', hexLines('big', 20));

      const reports = (await build('A.B@example.com', 160))!;

      expect(reports.length).toBeGreaterThan(1);
      const texts = reports.map((report) => gunzipSync(report.bytes).toString('utf-8'));
      for (const text of texts) expect(text.endsWith('\n')).toBe(true);
      expect(texts.join('')).toBe(hexLines('big', 20));
      for (const report of reports) expect(report.bytes.length).toBeLessThanOrEqual(160);
    });

    it('a single line whose gzip is above the build size and within the limit is a file of its own', async () => {
      file('a.hooks.jsonl', 'a\n');
      file('b.hooks.jsonl', hexLines('b', 1));
      file('c.hooks.jsonl', 'c\n');

      const reports = (await build('A.B@example.com', 50, 200))!;

      expect(reports.map((report) => gunzipSync(report.bytes).toString('utf-8'))).toEqual(['a\n', hexLines('b', 1), 'c\n']);
      expect(reports[1].bytes.length).toBeGreaterThan(50);
      expect(reports[1].bytes.length).toBeLessThanOrEqual(200);
      expect(reports.leftOut).toBeUndefined();
    });

    it('edge: sessions that gzip to about 2.4 times the build size → three parts, each within it', async () => {
      for (const id of ['s1', 's2', 's3', 's4', 's5', 's6']) file(`${id}.hooks.jsonl`, hexLines(id, 1));

      const reports = (await build('A.B@example.com', 200, 280))!;

      expect(reports.map((report) => report.fileName)).toEqual([
        'codemie-analytics-a-b-example-com-b2839ae5-2026-11-25.part-01-of-03.otlp.jsonl.gz',
        'codemie-analytics-a-b-example-com-b2839ae5-2026-11-25.part-02-of-03.otlp.jsonl.gz',
        'codemie-analytics-a-b-example-com-b2839ae5-2026-11-25.part-03-of-03.otlp.jsonl.gz',
      ]);
      for (const report of reports) expect(report.bytes.length).toBeLessThanOrEqual(200);
      expect(reports.map((report) => gunzipSync(report.bytes).toString('utf-8')).join('')).toBe(
        ['s1', 's2', 's3', 's4', 's5', 's6'].map((id) => hexLines(id, 1)).join('')
      );
    });

    it('a single line whose gzip is above the cap leaves its session out: an empty list naming it, the size and the cap', async () => {
      file('s1.hooks.jsonl', hexLines('s1', 1));

      const reports = (await build('A.B@example.com', 50))!;

      expect(reports).toHaveLength(0);
      const size = /^OTLP files built without 1 session: s1 \(Export size (\d+) bytes exceeds limit of 50 bytes\)$/.exec(
        reports.leftOut ?? ''
      );
      expect(size).not.toBeNull();
      expect(Number(size![1])).toBeGreaterThan(50);
      expect(reports.warning).toBeUndefined();
    });

    it('a session with a line above the cap beside a good one: the good one built, the other named alone', async () => {
      file('big.hooks.jsonl', hexLines('big', 1));
      file('ok.hooks.jsonl', 'ok\n');

      const reports = (await build('A.B@example.com', 50))!;

      expect(reports.map((report) => gunzipSync(report.bytes).toString('utf-8'))).toEqual(['ok\n']);
      expect(reports.leftOut).toMatch(/^OTLP files built without 1 session: big \(Export size \d+ bytes exceeds limit of 50 bytes\)$/);
      expect(reports.warning).toBeUndefined();
    });

    it('five sessions that cannot be built: all five named in order', async () => {
      for (const id of ['s1', 's2', 's3', 's4', 's5']) file(`${id}.hooks.jsonl`, hexLines(id, 1));

      const reports = (await build('A.B@example.com', 50))!;

      expect(reports).toHaveLength(0);
      const named = (id: string) => `${id} \\(Export size \\d+ bytes exceeds limit of 50 bytes\\)`;
      expect(reports.leftOut).toMatch(
        new RegExp(`^OTLP files built without 5 sessions: ${named('s1')}, ${named('s2')}, ${named('s3')}, ${named('s4')}, ${named('s5')}$`)
      );
      expect(reports.warning).toBeUndefined();
    });
  });

  describe('a session that cannot be read', () => {
    /** A folder "file" that is a directory: its read fails on every platform. */
    function unreadable(name: string, mtime: Date = new Date('2026-11-24T12:00:00.000Z')): void {
      mkdirSync(join(folder(), name), { recursive: true });
      utimesSync(join(folder(), name), mtime, mtime);
    }

    /** A window reaching back 40 days from `NOW`. */
    const WIDE = { from: new Date(NOW.getTime() - 40 * 86_400_000), to: NOW, label: 'wide' };

    it('a stream that is not a regular file: its session left out with the marker not kept, the good session beside it built', async () => {
      unreadable('bad.otel_logs.jsonl');
      file('good.hooks.jsonl', 'good\n');

      const reports = (await build())!;

      expect(reports.map((report) => gunzipSync(report.bytes).toString('utf-8'))).toEqual(['good\n']);
      expect(reports.leftOut).toBe('OTLP files built without 1 session, the marker is not kept for them: bad (bad.otel_logs.jsonl is not a file)');
      expect(reports.warning).toBeUndefined();
    });

    it('a line above the cap and a stream that is not a file beside a good one: both in leftOut, the line first', async () => {
      file('big.hooks.jsonl', hexLines('big', 1));
      unreadable('bad.hooks.jsonl');
      file('ok.hooks.jsonl', 'ok\n');

      const reports = (await build('A.B@example.com', 50))!;

      expect(reports.map((report) => gunzipSync(report.bytes).toString('utf-8'))).toEqual(['ok\n']);
      expect(reports.leftOut).toMatch(
        /^OTLP files built without 1 session: big \(Export size \d+ bytes exceeds limit of 50 bytes\); OTLP files built without 1 session, the marker is not kept for them: bad \(bad\.hooks\.jsonl is not a file\)$/
      );
      expect(reports.warning).toBeUndefined();
    });

    it('five sessions with a stream that is not a file: leftOut names the first three in order, then the count of the rest', async () => {
      for (const id of ['s1', 's2', 's3', 's4', 's5']) unreadable(`${id}.hooks.jsonl`);

      const reports = (await build())!;

      expect(reports).toHaveLength(0);
      expect(reports.leftOut).toMatch(/^OTLP files built without 5 sessions, the marker is not kept for them: s1 \(.+\), s2 \(.+\), s3 \(.+\), and 2 more$/);
      expect(reports.leftOut).not.toContain('s4');
      expect(reports.warning).toBeUndefined();
    });

    it('edge: a session with a line above the cap and a stream that is not a file → named in the marker-not-kept text', async () => {
      file('mix.hooks.jsonl', hexLines('mix', 1));
      unreadable('mix.otel_logs.jsonl');

      const reports = (await build('A.B@example.com', 50))!;

      expect(reports.leftOut).toBe('OTLP files built without 1 session, the marker is not kept for them: mix (mix.otel_logs.jsonl is not a file)');
      expect(reports.warning).toBeUndefined();
    });

    it('edge: a stream that is not a file at one run and readable at the next → named in leftOut at the first, built at the next', async () => {
      unreadable('bad.hooks.jsonl');
      const first = (await build())!;
      expect(first.leftOut).toBe('OTLP files built without 1 session, the marker is not kept for them: bad (bad.hooks.jsonl is not a file)');
      expect(first.warning).toBeUndefined();

      rmSync(join(folder(), 'bad.hooks.jsonl'), { recursive: true });
      file('bad.hooks.jsonl', 'bad\n');

      const reports = (await build())!;
      expect(reports.warning).toBeUndefined();
      expect(reports.leftOut).toBeUndefined();
      expect(reports.map((report) => gunzipSync(report.bytes).toString('utf-8'))).toEqual(['bad\n']);
    });

    it('edge: a stat that fails with a code other than ENOENT → the session named in the warning, the other built', async () => {
      file('bad.hooks.jsonl', 'bad-hook\n');
      file('bad.otel_logs.jsonl', 'x\n');
      file('good.hooks.jsonl', 'good\n');
      beforeStat = (path) => {
        if (path.endsWith('bad.otel_logs.jsonl')) throw Object.assign(new Error('i/o error'), { code: 'EIO' });
      };

      const reports = (await build())!;

      expect(reports.map((report) => gunzipSync(report.bytes).toString('utf-8'))).toEqual(['good\n']);
      expect(reports.warning).toMatch(/^OTLP files built without 1 session, the marker stays and the next run tries them again: bad \(/);
    });

    it('edge: a stat that fails in a session whose other stream is outside the window → left out with the marker not kept', async () => {
      const before = new Date('2026-11-20T00:00:00.000Z');
      file('old.hooks.jsonl', 'old-hook\n', before);
      file('old.otel_logs.jsonl', 'x\n', before);
      file('good.hooks.jsonl', 'good\n');
      beforeStat = (path) => {
        if (path.endsWith('old.otel_logs.jsonl')) throw Object.assign(new Error('i/o error'), { code: 'EIO' });
      };

      const reports = (await build())!;

      expect(reports.map((report) => gunzipSync(report.bytes).toString('utf-8'))).toEqual(['good\n']);
      expect(reports.leftOut).toBe('OTLP files built without 1 session, the marker is not kept for them: old (i/o error)');
      expect(reports.warning).toBeUndefined();
    });

    it('edge: a stat that fails for the one stream of a session → left out with the marker not kept', async () => {
      file('lone.hooks.jsonl', 'lone-hook\n');
      file('good.hooks.jsonl', 'good\n');
      beforeStat = (path) => {
        if (path.endsWith('lone.hooks.jsonl')) throw Object.assign(new Error('i/o error'), { code: 'EIO' });
      };

      const reports = (await build())!;

      expect(reports.map((report) => gunzipSync(report.bytes).toString('utf-8'))).toEqual(['good\n']);
      expect(reports.leftOut).toBe('OTLP files built without 1 session, the marker is not kept for them: lone (i/o error)');
      expect(reports.warning).toBeUndefined();
    });

    it('edge: a stream that is not a regular file is named by its file name alone', async () => {
      file('bad.hooks.jsonl', 'x\n');
      unreadable('bad.otel_logs.jsonl');

      const reports = (await build())!;

      expect(reports.leftOut).toContain('bad (bad.otel_logs.jsonl is not a file)');
      expect(reports.leftOut).not.toMatch(/[\\/]bad\.otel_logs\.jsonl/);
      expect(reports.warning).toBeUndefined();
    });

    it('edge: a read that fails in a session whose newest file is 30 days old → left out with the marker not kept', async () => {
      file('aged.hooks.jsonl', 'aged\n', new Date(NOW.getTime() - 30 * 86_400_000));
      beforeRead = (path) => {
        if (path.endsWith('aged.hooks.jsonl')) throw new Error('open failed');
      };

      const reports = (await build('A.B@example.com', undefined, undefined, INSTALLATION_ID, WIDE))!;

      expect(reports.leftOut).toBe('OTLP files built without 1 session, the marker is not kept for them: aged (open failed)');
      expect(reports.warning).toBeUndefined();
    });

    it('edge: a read that fails in a session whose newest file is 30 days less 1 ms old → named in the warning', async () => {
      file('young.hooks.jsonl', 'young\n', new Date(NOW.getTime() - 30 * 86_400_000 + 1));
      beforeRead = (path) => {
        if (path.endsWith('young.hooks.jsonl')) throw new Error('open failed');
      };

      const reports = (await build('A.B@example.com', undefined, undefined, INSTALLATION_ID, WIDE))!;

      expect(reports.warning).toBe(
        'OTLP files built without 1 session, the marker stays and the next run tries them again: young (open failed)'
      );
      expect(reports.leftOut).toBeUndefined();
    });

    it('edge: a stat that fails in a session whose other stream is inside the window and 31 days old → the marker not kept', async () => {
      file('aged.hooks.jsonl', 'aged\n', new Date(NOW.getTime() - 31 * 86_400_000));
      file('aged.otel_logs.jsonl', 'x\n', new Date(NOW.getTime() - 31 * 86_400_000));
      beforeStat = (path) => {
        if (path.endsWith('aged.otel_logs.jsonl')) throw Object.assign(new Error('i/o error'), { code: 'EIO' });
      };

      const reports = (await build('A.B@example.com', undefined, undefined, INSTALLATION_ID, WIDE))!;

      expect(reports.leftOut).toBe('OTLP files built without 1 session, the marker is not kept for them: aged (i/o error)');
      expect(reports.warning).toBeUndefined();
    });

    it('edge: a line above the cap in a session whose newest file is 31 days old → left out by its size', async () => {
      file('big.hooks.jsonl', hexLines('big', 1), new Date(NOW.getTime() - 31 * 86_400_000));

      const reports = (await build('A.B@example.com', 50, 50, INSTALLATION_ID, WIDE))!;

      expect(reports.leftOut).toMatch(/^OTLP files built without 1 session: big \(Export size \d+ bytes exceeds limit of 50 bytes\)$/);
      expect(reports.warning).toBeUndefined();
    });

    it('edge: four sessions whose one stream cannot be stat-ed → the first three named, then the count of the rest', async () => {
      for (const id of ['a', 'b', 'c', 'd']) file(`${id}.hooks.jsonl`, `${id}\n`);
      beforeStat = (path) => {
        if (path.endsWith('.hooks.jsonl')) throw Object.assign(new Error('i/o error'), { code: 'EIO' });
      };

      const reports = (await build())!;

      expect(reports.leftOut).toBe('OTLP files built without 4 sessions, the marker is not kept for them: a (i/o error), b (i/o error), c (i/o error), and 1 more');
      expect(reports.warning).toBeUndefined();
    });

    it('edge: a session with a stream that is not a file, outside the window → no piece and no word: null', async () => {
      unreadable('old.hooks.jsonl', new Date('2026-11-20T00:00:00.000Z'));

      expect(await build()).toBeNull();
    });

    it('edge: a line above the cap in the first stream and a later stream whose open fails → left out by its size', async () => {
      file('mix.hooks.jsonl', hexLines('mix', 1));
      file('mix.otel_logs.jsonl', 'x\n');
      beforeRead = (path) => {
        if (path.endsWith('mix.otel_logs.jsonl')) throw new Error('open failed');
      };

      const reports = (await build('A.B@example.com', 50))!;

      expect(reports.leftOut).toMatch(/^OTLP files built without 1 session: mix \(Export size \d+ bytes exceeds limit of 50 bytes\)$/);
      expect(reports.warning).toBeUndefined();
    });

    it('edge: a first stream whose open fails and a line above the cap in a later stream → named in the warning', async () => {
      file('mix.hooks.jsonl', 'x\n');
      file('mix.otel_logs.jsonl', hexLines('mix', 1));
      beforeRead = (path) => {
        if (path.endsWith('mix.hooks.jsonl')) throw new Error('open failed');
      };

      const reports = (await build('A.B@example.com', 50))!;

      expect(reports.warning).toMatch(/^OTLP files built without 1 session, the marker stays and the next run tries them again: mix \(/);
      expect(reports.leftOut).toBeUndefined();
    });

    it('edge: a session whose read fails after its first stream gave pieces → none of them built', async () => {
      file('bad.hooks.jsonl', 'bad-hook\n');
      file('bad.otel_logs.jsonl', 'x\n');
      file('good.hooks.jsonl', 'good\n');
      beforeRead = (path) => {
        if (path.endsWith('bad.otel_logs.jsonl')) throw new Error('open failed');
      };

      const reports = (await build())!;

      expect(reports.map((report) => gunzipSync(report.bytes).toString('utf-8'))).toEqual(['good\n']);
      expect(reports.warning).toMatch(/^OTLP files built without 1 session, the marker stays and the next run tries them again: bad \(/);
    });

    it('edge: a folder that cannot be listed → the build rejects', async () => {
      mkdirSync(join(home, 'analytics'), { recursive: true });
      writeFileSync(folder(), 'not a folder');

      await expect(build()).rejects.toThrow();
    });
  });

  describe('the file name', () => {
    const nameOf = async (email: string, installationId: string) => {
      file('s1.hooks.jsonl', 's1\n');
      return (await build(email, undefined, undefined, installationId))!.map((report) => report.fileName);
    };

    it('the slug, a hash of the lowercased email and the installation id, the date', async () => {
      expect(await nameOf('john.doe@x.com', INSTALLATION_ID)).toEqual([
        'codemie-analytics-john-doe-x-com-a8fb16a6-2026-11-25.otlp.jsonl.gz',
      ]);
      expect(await nameOf('john_doe@x.com', INSTALLATION_ID)).toEqual([
        'codemie-analytics-john-doe-x-com-14040a6c-2026-11-25.otlp.jsonl.gz',
      ]);
    });

    it('one email on two installations → two names', async () => {
      expect(await nameOf('a.b@example.com', 'install-0001')).toEqual([
        'codemie-analytics-a-b-example-com-b2839ae5-2026-11-25.otlp.jsonl.gz',
      ]);
      expect(await nameOf('a.b@example.com', 'install-0002')).toEqual([
        'codemie-analytics-a-b-example-com-2d6d2ef8-2026-11-25.otlp.jsonl.gz',
      ]);
    });

    it('edge: two builds on one day with one email and id → one name', async () => {
      expect(await nameOf('a.b@example.com', INSTALLATION_ID)).toEqual(await nameOf('a.b@example.com', INSTALLATION_ID));
    });
  });

  describe('the sync email', () => {
    type Attr = { key: string; value: { stringValue: string } };
    const attr = (key: string, value: string): Attr => ({ key, value: { stringValue: value } });
    /** An export line of `kind` with its line id, an optional resource-level email and a record-level email. */
    function exportLine(kind: 'resourceLogs' | 'resourceMetrics', id: string, resourceEmail?: string): string {
      const resource = [attr('codemie.line_id', id), ...(resourceEmail ? [attr('user.email', resourceEmail)] : [])];
      const pad = createHash('sha256').update(id).digest('hex');
      const record = { attributes: [attr('user.email', ''), attr('pad', pad)] };
      return JSON.stringify({ [kind]: [{ resource: { attributes: resource }, scopeLogs: [{ logRecords: [record] }] }] }) + '\n';
    }
    const resources = (line: string): Attr[][] => {
      const parsed = JSON.parse(line) as Record<string, { resource: { attributes: Attr[] } }[]>;
      return Object.values(parsed)[0].map((entry) => entry.resource.attributes);
    };
    const lines = (reports: { bytes: Buffer }[]) =>
      reports.flatMap((report) => gunzipSync(report.bytes).toString('utf-8').split('\n').filter((line) => line !== ''));
    const snapshot = () => Object.fromEntries(readdirSync(folder()).map((name) => [name, readFileSync(join(folder(), name))]));

    it('every resource of every line names the sync email with its case; line ids, records and the folder stay', async () => {
      file('s1.hooks.jsonl', exportLine('resourceLogs', 's1.hooks.jsonl:a') + 'not an export\n');
      file('s1.otel_metrics.jsonl', exportLine('resourceMetrics', 's1.otel_metrics.jsonl:b', 'other@example.com'));
      const before = snapshot();

      const built = lines((await build('A.B@Example.com'))!);

      expect(built[1]).toBe('not an export');
      const exports = [built[0], built[2]];
      expect(exports.map(resources)).toEqual([
        [[attr('codemie.line_id', 's1.hooks.jsonl:a'), attr('user.email', 'A.B@Example.com')]],
        [[attr('codemie.line_id', 's1.otel_metrics.jsonl:b'), attr('user.email', 'A.B@Example.com')]],
      ]);
      for (const line of exports) {
        const record = Object.values(JSON.parse(line) as Record<string, { scopeLogs: { logRecords: { attributes: Attr[] }[] }[] }[]>)[0][0]
          .scopeLogs[0].logRecords[0];
        expect(record.attributes[0]).toEqual(attr('user.email', ''));
      }
      expect(snapshot()).toEqual(before);
    });

    it('a session split across files: every line of every part names the email, each part within the cap', async () => {
      const ids = Array.from({ length: 20 }, (_, i) => `big.hooks.jsonl:${i}`);
      file('big.hooks.jsonl', ids.map((id) => exportLine('resourceLogs', id)).join(''));

      const reports = (await build('A.B@Example.com', 600))!;

      expect(reports.length).toBeGreaterThan(1);
      for (const report of reports) expect(report.bytes.length).toBeLessThanOrEqual(600);
      const built = lines(reports);
      expect(built.map(resources)).toEqual(
        ids.map((id) => [[attr('codemie.line_id', id), attr('user.email', 'A.B@Example.com')]])
      );
    });
  });

  describe('the window', () => {
    it('a session whose newest file is written one second after window.to is not built, one inside it is', async () => {
      file('late.hooks.jsonl', 'late\n', new Date(NOW.getTime() + 1000));
      file('inside.hooks.jsonl', 'inside\n');

      expect(await single()).toBe('inside\n');
    });

    it('edge: a session whose newest file is written exactly at window.to is built', async () => {
      file('edge.hooks.jsonl', 'edge\n', NOW);

      expect(await single()).toBe('edge\n');
    });
  });

  describe('edge', () => {
    it('a session whose newest line is exactly window.from is included', async () => {
      file('edge.hooks.jsonl', 'edge\n', FROM);

      expect(await single()).toBe('edge\n');
    });

    it('a last line with no newline is left out', async () => {
      file('s1.hooks.jsonl', 'whole\nhalf');

      expect(await single()).toBe('whole\n');
    });

    it('a line of more than three chunks between two short ones', async () => {
      const text = 'a\n' + 'b'.repeat(3_300_000) + '\n' + 'c\n';
      file('s1.hooks.jsonl', text);

      expect(await single()).toBe(text);
    });

    it('an empty line between two lines is kept', async () => {
      file('s1.hooks.jsonl', 'a\n\nb\n');

      expect(await single()).toBe('a\n\nb\n');
    });

    it('a stream that grows after its read began is read up to its size at the stat', async () => {
      file('s1.hooks.jsonl', 'first\n');
      beforeRead = (path) => {
        if (path.endsWith('s1.hooks.jsonl')) appendFileSync(path, 'late\n');
      };

      expect(await single()).toBe('first\n');
    });

    it('a stream that is gone at the open gives no lines and no warning', async () => {
      file('s1.hooks.jsonl', 's1-hook\n');
      file('s1.otel_logs.jsonl', 's1-logs\n');
      beforeRead = (path) => {
        if (path.endsWith('s1.otel_logs.jsonl')) rmSync(path);
      };

      const reports = (await build())!;

      expect(reports.map((report) => gunzipSync(report.bytes).toString('utf-8'))).toEqual(['s1-hook\n']);
      expect(reports.warning).toBeUndefined();
    });

    it('second call: the same folder built twice → the same names and bytes', async () => {
      file('s1.hooks.jsonl', 's1-hook\n');
      file('s2.otel_logs.jsonl', 's2-logs\n');

      const first = (await build())!;
      const second = (await build())!;

      expect(second.map((report) => report.fileName)).toEqual(first.map((report) => report.fileName));
      expect(second.map((report) => report.bytes.toString('base64'))).toEqual(first.map((report) => report.bytes.toString('base64')));
    });

    it('an empty stream file beside a stream with lines → the lines, no warning', async () => {
      file('s1.hooks.jsonl', '');
      file('s1.otel_logs.jsonl', 's1-logs\n');

      const reports = (await build())!;

      expect(reports.map((report) => gunzipSync(report.bytes).toString('utf-8'))).toEqual(['s1-logs\n']);
      expect(reports.warning).toBeUndefined();
    });

    it('a session with a move marker is left out', async () => {
      file('s1.hooks.jsonl', 's1\n');
      file('s2.hooks.jsonl', 's2\n');
      file('s2.moving', '{}');

      expect(await single()).toBe('s1\n');
    });

    it('a session whose marker appears while it is read is left out of this run', async () => {
      file('s1.hooks.jsonl', 's1\n');
      file('s2.hooks.jsonl', 's2\n');
      beforeRead = (path) => {
        if (path.endsWith('s2.hooks.jsonl')) writeFileSync(join(folder(), 's2.moving'), '{}');
      };

      expect(await single()).toBe('s1\n');
    });
  });
});
