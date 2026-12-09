import { mkdtemp, realpath, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import { isScheduledSyncRun } from '@/utils/scheduled-run.js';

import { SyncConfigError } from '@/utils/errors.js';

import {
  SCHEDULED_RUN_ARGS,
  assertNameSupportedOnPlatform,
  decodeSchedulerOutput,
  launchdPlist,
  parsePlistProgramArguments,
  parseSystemdExecStart,
  parseTaskXmlArguments,
  runsScheduledSync,
  resolveJobCommand,
  systemdUnits,
  taskSchedulerXml,
  validateSchedulerName,
  type JobCommand
} from '../generators.js';

const CMD: JobCommand = {
  node: '/usr/local/bin/node',
  entry: '/Users/dev & "quote"/codemie/bin/codemie.js',
  args: ['analytics', 'sync', 'run', '--scheduled']
};

describe('launchdPlist', () => {
  const plist = launchdPlist(CMD, '07:05', '/Users/dev/.codemie/logs/analytics-sync.log', 'com.epam.codemie.analytics-sync');

  it('contains the launchd label', () => {
    expect(plist).toContain('<string>com.epam.codemie.analytics-sync</string>');
  });

  it('parses "07:05" into integer Hour/Minute for StartCalendarInterval', () => {
    expect(plist).toContain('<key>Hour</key>\n        <integer>7</integer>');
    expect(plist).toContain('<key>Minute</key>\n        <integer>5</integer>');
  });

  it('sets RunAtLoad to false', () => {
    expect(plist).toContain('<key>RunAtLoad</key>\n    <false/>');
  });

  it('XML-escapes paths containing special characters', () => {
    expect(plist).toContain('&amp;');
    expect(plist).toContain('&quot;quote&quot;');
    expect(plist).not.toContain('& "quote"');
  });
});

describe('systemdUnits', () => {
  const { service, timer } = systemdUnits(CMD, '07:05');

  it('service runs as a oneshot executing the job command', () => {
    expect(service).toContain('Type=oneshot');
    expect(service).toContain(CMD.node);
    expect(service).toContain(CMD.entry.replace(/"/g, '\\"'));
  });

  it('timer has OnCalendar=*-*-* 07:05:00 and Persistent=true', () => {
    expect(timer).toContain('OnCalendar=*-*-* 07:05:00');
    expect(timer).toContain('Persistent=true');
  });

  it('timer sets a RandomizedDelaySec', () => {
    expect(timer).toContain('RandomizedDelaySec=300');
  });

  it('escapes backslashes, %, $ and quotes so systemd passes the paths through unchanged', () => {
    const special = systemdUnits(
      { node: '/opt/n%de/bin/node', entry: '/home/a$b/c\\d/"e"/codemie.js', args: ['run'] },
      '07:05'
    ).service;
    expect(special).toContain('ExecStart="/opt/n%%de/bin/node" "/home/a$$b/c\\\\d/\\"e\\"/codemie.js" "run"');
  });
});

describe('taskSchedulerXml', () => {
  const xml = taskSchedulerXml(CMD, '07:05');

  it('sets StartWhenAvailable to true', () => {
    expect(xml).toContain('<StartWhenAvailable>true</StartWhenAvailable>');
  });

  it('uses the node binary path as <Command>, with no .cmd shim', () => {
    expect(xml).toContain(`<Command>${CMD.node}</Command>`);
    expect(xml).not.toContain('.cmd');
  });

  it('sets IgnoreNew and LeastPrivilege', () => {
    expect(xml).toContain('<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>');
    expect(xml).toContain('<RunLevel>LeastPrivilege</RunLevel>');
    expect(xml).toContain('<LogonType>InteractiveToken</LogonType>');
  });

  it('caps execution time at PT30M', () => {
    expect(xml).toContain('<ExecutionTimeLimit>PT30M</ExecutionTimeLimit>');
  });

  it('runs on battery power and is not stopped when the laptop unplugs', () => {
    expect(xml).toContain('<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>');
    expect(xml).toContain('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>');
  });

  it('quotes an entry path containing spaces so node receives it as one argument', () => {
    const winXml = taskSchedulerXml(
      {
        node: 'C:\\Program Files\\nodejs\\node.exe',
        entry: 'C:\\Users\\First Last\\AppData\\Roaming\\npm\\codemie.js',
        args: ['analytics', 'sync', 'run', '--scheduled']
      },
      '07:05'
    );
    expect(winXml).toContain(
      '<Arguments>&quot;C:\\Users\\First Last\\AppData\\Roaming\\npm\\codemie.js&quot; analytics sync run --scheduled</Arguments>'
    );
  });
});

describe('resolveJobCommand', () => {
  const originalArgv1 = process.argv[1];
  let dir: string | undefined;

  afterEach(async () => {
    process.argv[1] = originalArgv1;
    if (dir) {
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it('resolves a symlinked entry to its realpath and builds argv the startup gate recognizes', async () => {
    dir = await mkdtemp(join(tmpdir(), 'codemie-job-cmd-'));
    const target = join(dir, 'codemie.js');
    const link = join(dir, 'codemie-shim');
    await writeFile(target, '');
    await symlink(target, link);
    process.argv[1] = link;

    const cmd = await resolveJobCommand();

    expect(cmd.node).toBe(process.execPath);
    expect(cmd.entry).toBe(await realpath(target));
    expect(isScheduledSyncRun([cmd.node, cmd.entry, ...cmd.args])).toBe(true);
  });
});

describe('launchdPlist with a custom label', () => {
  it('uses the given label and XML-escapes it', () => {
    const plist = launchdPlist(CMD, '07:05', '/tmp/log', 'My & <Task>');
    expect(plist).toContain('<key>Label</key>\n    <string>My &amp; &lt;Task&gt;</string>');
    expect(plist).not.toContain('<string><string>');
  });
});

describe('validateSchedulerName', () => {
  it.each(['my-task', 'com.example.sync', 'CodeMie Analytics Sync', 'task_1:a', 'a'.repeat(100), 'ж'.repeat(100)])(
    'accepts %j unchanged',
    (name) => {
      expect(validateSchedulerName(name)).toBe(name);
    }
  );

  it.each([
    ['empty', ''],
    ['leading space', ' task'],
    ['trailing space', 'task '],
    ['newline', 'ta\nsk'],
    ['NUL', 'ta\0sk'],
    ['C1 control', 'ta\u0085sk'],
    ['line separator', 'ta\u2028sk'],
    ['forward slash', 'a/b'],
    ['backslash', 'a\\b'],
    ['parent segment', 'a..b'],
    ['path traversal', '../../etc/passwd'],
    ['leading dash', '-task'],
    ['leading dot', '.task'],
    ['101 characters', 'a'.repeat(101)]
  ])('rejects %s', (_label, name) => {
    expect(() => validateSchedulerName(name)).toThrow(SyncConfigError);
  });

  it('counts characters, not UTF-16 units, for the length limit', () => {
    expect(() => validateSchedulerName('😀'.repeat(100))).not.toThrow();
    expect(() => validateSchedulerName('😀'.repeat(101))).toThrow(SyncConfigError);
  });
});

describe('assertNameSupportedOnPlatform', () => {
  it.each(['codemie-analytics-sync', 'a.b_c:d-1', 'A'])('accepts %j on linux', (name) => {
    expect(() => assertNameSupportedOnPlatform(name, 'linux')).not.toThrow();
  });

  it.each(['has space', 'a@b', 'a/b', 'a+b', 'naïve', 'a#b'])('rejects %j on linux (systemd charset)', (name) => {
    expect(() => assertNameSupportedOnPlatform(name, 'linux')).toThrow(/systemd/);
  });

  it.each([':', '*', '?', '"', '<', '>', '|'])('rejects %s on win32', (char) => {
    expect(() => assertNameSupportedOnPlatform(`a${char}b`, 'win32')).toThrow(/Task Scheduler/);
  });

  it('accepts spaces and other punctuation on win32', () => {
    expect(() => assertNameSupportedOnPlatform('CodeMie Analytics Sync (daily) #1', 'win32')).not.toThrow();
  });

  it('accepts any validated name on darwin', () => {
    expect(() => assertNameSupportedOnPlatform('My Task: * ? | <x>', 'darwin')).not.toThrow();
  });
});

describe('definition parsers', () => {
  const NASTY: JobCommand = {
    node: 'C:\\Program Files\\node js\\node.exe',
    entry: '/opt/my "app" 100% $HOME\\dir & co\\codemie.js',
    args: [...SCHEDULED_RUN_ARGS]
  };
  const expected = [NASTY.node, NASTY.entry, ...SCHEDULED_RUN_ARGS];

  it('round-trips the launchd plist', () => {
    const parsed = parsePlistProgramArguments(launchdPlist(NASTY, '07:05', '/tmp/l.log', 'x'));
    expect(parsed).toEqual(expected);
    expect(runsScheduledSync(parsed ?? [])).toBe(true);
  });

  it('round-trips the systemd service', () => {
    const parsed = parseSystemdExecStart(systemdUnits(NASTY, '07:05').service);
    expect(parsed).toEqual(expected);
    expect(runsScheduledSync(parsed ?? [])).toBe(true);
  });

  it('round-trips the Task Scheduler XML', () => {
    const parsed = parseTaskXmlArguments(taskSchedulerXml(NASTY, '07:05'));
    expect(parsed).toEqual(expected);
    expect(runsScheduledSync(parsed ?? [])).toBe(true);
  });

  it('round-trips an entry ending in a backslash', () => {
    const cmd = { ...NASTY, entry: 'C:\\dir with space\\' };
    expect(parseTaskXmlArguments(taskSchedulerXml(cmd, '07:05'))).toEqual([cmd.node, cmd.entry, ...SCHEDULED_RUN_ARGS]);
  });

  it('returns null for unparseable input', () => {
    expect(parsePlistProgramArguments('garbage')).toBeNull();
    expect(parseSystemdExecStart('[Service]\nType=oneshot\n')).toBeNull();
    expect(parseTaskXmlArguments('<Task></Task>')).toBeNull();
  });
});

describe('runsScheduledSync', () => {
  it('is true when the last four tokens are the scheduled-run args', () => {
    expect(runsScheduledSync(['n', 'e', ...SCHEDULED_RUN_ARGS])).toBe(true);
  });
  it('is false for other commands', () => {
    expect(runsScheduledSync(['n', 'collect.js'])).toBe(false);
    expect(runsScheduledSync([])).toBe(false);
  });
});

describe('decodeSchedulerOutput', () => {
  const xml = '<?xml version="1.0"?><Task>\u00e9 x</Task>';
  it('decodes UTF-8', () => {
    expect(decodeSchedulerOutput(Buffer.from(xml, 'utf8'))).toBe(xml);
  });
  it('decodes UTF-16LE with a BOM', () => {
    expect(decodeSchedulerOutput(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]))).toBe(xml);
  });
  it('decodes UTF-16LE without a BOM', () => {
    expect(decodeSchedulerOutput(Buffer.from(xml, 'utf16le'))).toBe(xml);
  });
  it('strips a UTF-8 BOM', () => {
    expect(decodeSchedulerOutput(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(xml, 'utf8')]))).toBe(xml);
  });
});
