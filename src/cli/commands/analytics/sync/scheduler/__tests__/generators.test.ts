import { mkdtemp, realpath, rm, symlink, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { isScheduledSyncRun } from '@/utils/scheduled-run.js';

import { SyncConfigError } from '@/utils/errors.js';

import {
  SCHEDULED_RUN_ARGS,
  assertNameSupportedOnPlatform,
  decodeSchedulerOutput,
  isSyncJobCommand,
  launchdPlist,
  parsePlistProgramArguments,
  parseSystemdExecStart,
  parseTaskXmlArguments,
  runsScheduledSync,
  parseLaunchdPlist,
  parseSystemdService,
  parseTaskSchedulerXml,
  resolveJobCommand,
  systemdUnits,
  taskSchedulerXml,
  validateSchedulerName,
  type JobCommand
} from '../generators.js';

const CMD: JobCommand = {
  node: '/usr/local/bin/node',
  entry: '/Users/dev & "quote"/codemie/bin/codemie.js',
  args: ['analytics', 'sync', 'run', '--scheduled'],
  env: {}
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
      { node: '/opt/n%de/bin/node', entry: '/home/a$b/c\\d/"e"/codemie.js', args: ['run'], env: {} },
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
        args: ['analytics', 'sync', 'run', '--scheduled'],
        env: {}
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
    args: [...SCHEDULED_RUN_ARGS],
    env: {}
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

const SYNC_ARGS = ['analytics', 'sync', 'run', '--scheduled'];
const POSIX_CMD: JobCommand = { node: '/usr/local/bin/node', entry: '/Users/dev/codemie/bin/codemie.js', args: SYNC_ARGS, env: {} };
const WINDOWS_CMD: JobCommand = {
  node: 'C:\\Program Files\\nodejs\\node.exe',
  entry: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@codemieai\\code\\bin\\codemie.js',
  args: SYNC_ARGS,
  env: {}
};

describe('the job texts of a command with no environment', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('writes the launchd plist of base', () => {
    expect(launchdPlist(POSIX_CMD, '03:00', '/Users/dev/.codemie/logs/analytics-sync.launchd.log', 'com.epam.codemie.analytics-sync')).toBe([
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '    <key>Label</key>',
      '    <string>com.epam.codemie.analytics-sync</string>',
      '    <key>ProgramArguments</key>',
      '    <array>',
      '        <string>/usr/local/bin/node</string>',
      '        <string>/Users/dev/codemie/bin/codemie.js</string>',
      '        <string>analytics</string>',
      '        <string>sync</string>',
      '        <string>run</string>',
      '        <string>--scheduled</string>',
      '    </array>',
      '    <key>StartCalendarInterval</key>',
      '    <dict>',
      '        <key>Hour</key>',
      '        <integer>3</integer>',
      '        <key>Minute</key>',
      '        <integer>0</integer>',
      '    </dict>',
      '    <key>RunAtLoad</key>',
      '    <false/>',
      '    <key>StandardOutPath</key>',
      '    <string>/Users/dev/.codemie/logs/analytics-sync.launchd.log</string>',
      '    <key>StandardErrorPath</key>',
      '    <string>/Users/dev/.codemie/logs/analytics-sync.launchd.log</string>',
      '</dict>',
      '</plist>',
      ''
    ].join('\n'));
  });

  it('writes the systemd units of base', () => {
    expect(systemdUnits(POSIX_CMD, '03:00')).toEqual({
      service: [
        '[Unit]',
        'Description=CodeMie analytics sync (daily)',
        '',
        '[Service]',
        'Type=oneshot',
        'ExecStart="/usr/local/bin/node" "/Users/dev/codemie/bin/codemie.js" "analytics" "sync" "run" "--scheduled"',
        ''
      ].join('\n'),
      timer: [
        '[Unit]',
        'Description=CodeMie analytics sync daily timer',
        '',
        '[Timer]',
        'OnCalendar=*-*-* 03:00:00',
        'Persistent=true',
        'RandomizedDelaySec=300',
        '',
        '[Install]',
        'WantedBy=timers.target',
        ''
      ].join('\n')
    });
  });

  it('writes the task XML of base', () => {
    // The task's StartBoundary holds today's date.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
    expect(taskSchedulerXml(WINDOWS_CMD, '03:00')).toBe([
      '<?xml version="1.0" encoding="UTF-16"?>',
      '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
      '  <RegistrationInfo>',
      '    <Description>CodeMie analytics sync (daily)</Description>',
      '  </RegistrationInfo>',
      '  <Triggers>',
      '    <CalendarTrigger>',
      '      <StartBoundary>2026-11-30T03:00:00</StartBoundary>',
      '      <Enabled>true</Enabled>',
      '      <ScheduleByDay>',
      '        <DaysInterval>1</DaysInterval>',
      '      </ScheduleByDay>',
      '    </CalendarTrigger>',
      '  </Triggers>',
      '  <Principals>',
      '    <Principal id="Author">',
      '      <LogonType>InteractiveToken</LogonType>',
      '      <RunLevel>LeastPrivilege</RunLevel>',
      '    </Principal>',
      '  </Principals>',
      '  <Settings>',
      '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
      '    <StartWhenAvailable>true</StartWhenAvailable>',
      '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
      '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
      '    <ExecutionTimeLimit>PT30M</ExecutionTimeLimit>',
      '  </Settings>',
      '  <Actions Context="Author">',
      '    <Exec>',
      '      <Command>C:\\Program Files\\nodejs\\node.exe</Command>',
      '      <Arguments>&quot;C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@codemieai\\code\\bin\\codemie.js&quot; analytics sync run --scheduled</Arguments>',
      '    </Exec>',
      '  </Actions>',
      '</Task>',
      ''
    ].join('\n'));
  });
});

describe('the job texts of a command with an environment', () => {
  const env = { CODEMIE_HOME: '/Users/dev/alt home' };

  it('puts the variables into an EnvironmentVariables dict right after ProgramArguments', () => {
    const plist = launchdPlist({ ...POSIX_CMD, env }, '03:00', '/tmp/log', 'job');
    expect(plist).toContain([
      '    </array>',
      '    <key>EnvironmentVariables</key>',
      '    <dict>',
      '        <key>CODEMIE_HOME</key>',
      '        <string>/Users/dev/alt home</string>',
      '    </dict>',
      '    <key>StartCalendarInterval</key>'
    ].join('\n'));
  });

  it('writes an Environment= line before ExecStart= that escapes %, quotes and backslashes but not $', () => {
    const { service } = systemdUnits({ ...POSIX_CMD, env: { CODEMIE_HOME: '/h/a$b%c"d\\e' } }, '03:00');
    expect(service).toContain('Type=oneshot\nEnvironment="CODEMIE_HOME=/h/a$b%%c\\"d\\\\e"\nExecStart=');
  });

  it('runs the task through cmd.exe with one set per variable, in sorted order', () => {
    const xml = taskSchedulerXml({ ...WINDOWS_CMD, env: { ZED: 'z', CODEMIE_HOME: 'C:\\a b' } }, '03:00');
    expect(xml).toContain('<Command>cmd.exe</Command>');
    expect(xml).toContain(
      '<Arguments>/d /v:off /c set &quot;CODEMIE_HOME=C:\\a b&quot; &amp;&amp; set &quot;ZED=z&quot; &amp;&amp; ' +
        '&quot;C:\\Program Files\\nodejs\\node.exe&quot; ' +
        '&quot;C:\\Users\\dev\\AppData\\Roaming\\npm\\node_modules\\@codemieai\\code\\bin\\codemie.js&quot; analytics sync run --scheduled</Arguments>'
    );
  });
});

describe('reading a job text back', () => {
  const SPECIAL_ENV = { CODEMIE_HOME: "/h/a b&c^d$e<f'g" };
  const cases: { label: string; posix: JobCommand; windows: JobCommand }[] = [
    { label: 'no environment', posix: POSIX_CMD, windows: WINDOWS_CMD },
    {
      label: 'an environment value holding a space, &, ^, $, < and \'',
      posix: { ...POSIX_CMD, env: SPECIAL_ENV },
      windows: { ...WINDOWS_CMD, env: { CODEMIE_HOME: "C:\\h\\a b&c^d$e<f'g" } }
    },
    {
      label: 'a Node and an entry with spaces',
      posix: { ...POSIX_CMD, node: '/opt/my node/bin/node', entry: '/Users/First Last/bin/codemie.js', env: SPECIAL_ENV },
      windows: { ...WINDOWS_CMD, entry: 'C:\\Users\\First Last\\bin\\codemie.js', env: { CODEMIE_HOME: 'C:\\h\\a b' } }
    }
  ];

  it.each(cases)('reads the plist written with $label', ({ posix }) => {
    expect(parseLaunchdPlist(launchdPlist(posix, '03:00', '/tmp/log', 'job'))).toEqual(posix);
  });

  it.each(cases)('reads the systemd service written with $label', ({ posix }) => {
    expect(parseSystemdService(systemdUnits(posix, '03:00').service)).toEqual(posix);
  });

  it.each(cases)('reads the task XML written with $label', ({ windows }) => {
    expect(parseTaskSchedulerXml(taskSchedulerXml(windows, '03:00'))).toEqual(windows);
  });

  // The characters the two POSIX texts escape: Task Scheduler never gets a home holding % or ".
  it('reads back a home holding $, %, a double quote and a backslash from the plist and the systemd service', () => {
    const posix: JobCommand = { ...POSIX_CMD, env: { CODEMIE_HOME: '/h/a$b%c"d\\e' } };

    expect(parseLaunchdPlist(launchdPlist(posix, '03:00', '/tmp/log', 'job'))).toEqual(posix);
    expect(parseSystemdService(systemdUnits(posix, '03:00').service)).toEqual(posix);
  });

  it('reads the Command and Arguments of a task wherever they stand in Task Scheduler\'s own serialisation', () => {
    const xml = [
      '<?xml version="1.0" encoding="UTF-16"?>',
      '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
      '  <Actions Context="Author"><Exec>',
      '    <Arguments>&quot;C:\\Users\\dev\\bin\\codemie.js&quot; analytics sync run --scheduled</Arguments>',
      '    <Command>C:\\Program Files\\nodejs\\node.exe</Command>',
      '  </Exec></Actions>',
      '</Task>'
    ].join('\r\n');
    expect(parseTaskSchedulerXml(xml)).toEqual({
      node: 'C:\\Program Files\\nodejs\\node.exe',
      entry: 'C:\\Users\\dev\\bin\\codemie.js',
      args: SYNC_ARGS,
      env: {}
    });
  });

  it('answers null or a command that is no sync job for the jobs of another tool', () => {
    const foreignPlist = launchdPlist({ node: '/usr/bin/python3', entry: '/opt/tool/run.py', args: ['--daily'], env: {} }, '03:00', '/tmp/log', 'tool');
    const foreignUnit = '[Service]\nType=simple\nExecStart=/usr/bin/backup --all\n';
    const foreignTask = '<Task><Actions><Exec><Command>C:\\Tools\\backup.exe</Command></Exec></Actions></Task>';
    const read = [parseLaunchdPlist(foreignPlist), parseSystemdService(foreignUnit), parseTaskSchedulerXml(foreignTask)];
    expect(read.every((cmd) => cmd === null || !isSyncJobCommand(cmd))).toBe(true);
    expect(parseLaunchdPlist('<plist><dict></dict></plist>')).toBeNull();
    expect(parseSystemdService('[Unit]\nDescription=x\n')).toBeNull();
    expect(parseTaskSchedulerXml('<Task/>')).toBeNull();
  });
});

describe('isSyncJobCommand', () => {
  it('accepts codemie.js running a scheduled analytics sync', () => {
    expect(isSyncJobCommand({ node: '/usr/bin/node', entry: '/usr/lib/node_modules/@codemieai/code/bin/codemie.js', args: SYNC_ARGS, env: {} })).toBe(true);
  });

  it('accepts a Windows entry whose file name differs in case', () => {
    expect(isSyncJobCommand({ node: 'C:\\node.exe', entry: 'C:\\npm\\bin\\CodeMie.JS', args: SYNC_ARGS, env: {} })).toBe(true);
  });

  it('rejects another script name', () => {
    expect(isSyncJobCommand({ node: '/usr/bin/node', entry: '/opt/collector/sync.js', args: SYNC_ARGS, env: {} })).toBe(false);
  });

  it('rejects codemie.js with other arguments', () => {
    expect(isSyncJobCommand({ node: '/usr/bin/node', entry: '/x/bin/codemie.js', args: ['analytics', 'sync', 'run'], env: {} })).toBe(false);
  });
});
