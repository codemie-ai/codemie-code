/**
 * Pure generators for the OS scheduler job definitions behind
 * `codemie analytics sync install`.
 *
 * Every export here is a pure string/value builder — no I/O, no process spawning. The thin
 * register/unregister/query wiring that writes these to disk and talks to the OS scheduler
 * lives in `./index.ts`.
 */

import { realpath } from 'fs/promises';

import { SyncConfigError } from '@/utils/errors.js';

/** launchd job label, shared with the standalone collector so install replaces its job. */
export const LAUNCHD_LABEL = 'com.epam.codemie.analytics-sync';
/** systemd user unit base name (service + timer share it), collector-compatible. */
export const SYSTEMD_UNIT_NAME = 'codemie-analytics-sync';
/** Windows Task Scheduler task name, collector-compatible. */
export const WINDOWS_TASK_NAME = 'CodeMie Analytics Sync';

const NAME_MAX_LENGTH = 100;
/** Control characters (incl. C1, line/paragraph separators) and lone surrogates. */
const NAME_FORBIDDEN_CHARS = /[\p{Cc}\p{Cs}\u2028\u2029]/u;

/**
 * Validates a scheduler task name and returns it unchanged. The name is used as-is on every
 * platform (launchd label and plist file name, systemd unit base name, Windows `schtasks /TN`).
 * Callers trim user input first; this function itself rejects names with leading or trailing
 * whitespace. Throws `SyncConfigError` naming the broken rule: empty, surrounding whitespace,
 * control characters, `/` or `\`, `..`, a leading `-` or `.`, or more than 100 characters.
 * Spaces and other printable characters are allowed here; {@link assertNameSupportedOnPlatform}
 * adds the limits an individual OS imposes.
 */
export function validateSchedulerName(name: string): string {
  if (name === '') {
    throw new SyncConfigError('Scheduler task name must not be empty.');
  }
  if (name !== name.trim()) {
    throw new SyncConfigError('Scheduler task name must not start or end with whitespace.');
  }
  if (NAME_FORBIDDEN_CHARS.test(name)) {
    throw new SyncConfigError('Scheduler task name must not contain control characters.');
  }
  if (name.includes('/') || name.includes('\\')) {
    throw new SyncConfigError('Scheduler task name must not contain "/" or "\\".');
  }
  if (name.includes('..')) {
    throw new SyncConfigError('Scheduler task name must not contain "..".');
  }
  if (name.startsWith('-') || name.startsWith('.')) {
    throw new SyncConfigError('Scheduler task name must not start with "-" or ".".');
  }
  if ([...name].length > NAME_MAX_LENGTH) {
    throw new SyncConfigError(`Scheduler task name must be at most ${NAME_MAX_LENGTH} characters long.`);
  }
  return name;
}

/** systemd unit names allow only these characters (`@` is excluded: it makes a template instance). */
const SYSTEMD_NAME_ALLOWED = /^[A-Za-z0-9:_.-]+$/;
/** Characters Windows Task Scheduler rejects in a task name. */
const WINDOWS_NAME_FORBIDDEN = /[:*?"<>|]/;

/**
 * Throws `SyncConfigError` when the OS cannot take an otherwise valid `name` as a job name:
 * systemd unit names cannot hold spaces or most punctuation, Task Scheduler rejects
 * `: * ? " < > |`. Runs at install time, before any existing job is touched.
 */
export function assertNameSupportedOnPlatform(name: string, platform: NodeJS.Platform): void {
  if (platform === 'linux' && !SYSTEMD_NAME_ALLOWED.test(name)) {
    throw new SyncConfigError(
      `Scheduler task name "${name}" is not valid for systemd: only letters, digits, ":", "_", "." and "-" are allowed on Linux.`
    );
  }
  if (platform === 'win32' && WINDOWS_NAME_FORBIDDEN.test(name)) {
    throw new SyncConfigError(
      `Scheduler task name "${name}" is not valid for Windows Task Scheduler: it must not contain : * ? " < > |`
    );
  }
}

/**
 * The argv tail every installed scheduler job runs. Installed jobs are matched against it
 * (`runsScheduledSync`), so changing it orphans jobs installed by older versions.
 */
export const SCHEDULED_RUN_ARGS = ['analytics', 'sync', 'run', '--scheduled'] as const;

/** The job command: absolute node binary, absolute CLI entry script, and its argv. */
export interface JobCommand {
  node: string;
  entry: string;
  args: string[];
}

/**
 * Resolve the job command run by the scheduled job: `process.execPath` plus the realpath of
 * the running CLI entry script (`process.argv[1]`), so a shim/symlink entry (e.g. an npm bin
 * wrapper) resolves to the real script — no `.cmd` shim on Windows.
 */
export async function resolveJobCommand(): Promise<JobCommand> {
  const entry = await realpath(process.argv[1] ?? '');
  return {
    node: process.execPath,
    entry,
    args: [...SCHEDULED_RUN_ARGS]
  };
}

interface ParsedAt {
  hour: number;
  minute: number;
}

function parseAt(at: string): ParsedAt {
  const [hourText, minuteText] = at.split(':');
  return { hour: Number(hourText), minute: Number(minuteText) };
}

function xmlEscape(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function plistString(value: string): string {
  return `<string>${xmlEscape(value)}</string>`;
}

function programArguments(cmd: JobCommand): string[] {
  return [cmd.node, cmd.entry, ...cmd.args];
}

/** Quote one systemd `ExecStart=` argument. Inside double quotes systemd still expands `%`
 * specifiers, `$` variables and C-style backslash escapes, so each is escaped literally. */
function systemdQuote(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%')
    .replace(/\$/g, () => '$$');
  return `"${escaped}"`;
}

/** Quote one Windows command-line argument (MSVCRT rules node uses to split `<Arguments>`):
 * wrap in quotes when it holds whitespace or a quote (or `always`), double the backslashes
 * that precede a quote or the closing quote, and escape embedded quotes. */
function windowsQuote(value: string, always = false): string {
  if (!always && value !== '' && !/[\s"]/.test(value)) {
    return value;
  }
  const escaped = value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

/**
 * macOS launchd plist: `StartCalendarInterval` from `at` (`HH:MM`), `RunAtLoad=false` (the
 * job only ever runs on its daily schedule, never at login/registration), stdout/stderr
 * pointed at `logPath` — a launchd-only log, never the run log: `run` already appends its
 * own outcome line there, so sharing it would write every line twice.
 */
export function launchdPlist(cmd: JobCommand, at: string, logPath: string, label: string): string {
  const { hour, minute } = parseAt(at);
  const args = programArguments(cmd)
    .map((value) => `        ${plistString(value)}`)
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    ${plistString(label)}
    <key>ProgramArguments</key>
    <array>
${args}
    </array>
    <key>StartCalendarInterval</key>
    <dict>
        <key>Hour</key>
        <integer>${hour}</integer>
        <key>Minute</key>
        <integer>${minute}</integer>
    </dict>
    <key>RunAtLoad</key>
    <false/>
    <key>StandardOutPath</key>
    ${plistString(logPath)}
    <key>StandardErrorPath</key>
    ${plistString(logPath)}
</dict>
</plist>
`;
}

/**
 * Linux systemd user service + timer. `Type=oneshot` (the job exits once it has sent/failed,
 * it is not long-running); `OnCalendar=*-*-* HH:MM:00` from `at`; `Persistent=true` (a missed
 * run — machine asleep/off — fires once at next boot); `RandomizedDelaySec=300` (spreads load
 * across machines that share the same `at`).
 */
export function systemdUnits(cmd: JobCommand, at: string): { service: string; timer: string } {
  const execStart = programArguments(cmd).map((value) => systemdQuote(value)).join(' ');

  const service = `[Unit]
Description=CodeMie analytics sync (daily)

[Service]
Type=oneshot
ExecStart=${execStart}
`;

  const timer = `[Unit]
Description=CodeMie analytics sync daily timer

[Timer]
OnCalendar=*-*-* ${at}:00
Persistent=true
RandomizedDelaySec=300

[Install]
WantedBy=timers.target
`;

  return { service, timer };
}

/**
 * Windows Task Scheduler XML for `schtasks /Create /XML`. `StartWhenAvailable` (fires once
 * the machine is next available if it missed `at`); `IgnoreNew` (no overlapping runs);
 * `InteractiveToken`/`LeastPrivilege` (runs as the logged-in user, no elevation); runs on
 * battery too (`DisallowStartIfOnBatteries`/`StopIfGoingOnBatteries` false — the defaults
 * would skip or kill it on an unplugged laptop); `ExecutionTimeLimit=PT30M` caps a stuck run.
 * `<Command>` is the node binary path (no `.cmd` shim); `<Arguments>` carries the quoted entry
 * script (a profile path may hold spaces) and the CLI args.
 *
 * The returned string is plain UTF-16 XML text; encoding it as UTF-16LE with a BOM into the
 * temp file `schtasks` reads is the caller's job (`./index.ts`), not this generator's.
 */
export function taskSchedulerXml(cmd: JobCommand, at: string): string {
  const { hour, minute } = parseAt(at);
  const pad = (value: number): string => String(value).padStart(2, '0');
  const startBoundary = `${new Date().toISOString().slice(0, 10)}T${pad(hour)}:${pad(minute)}:00`;
  const args = [windowsQuote(cmd.entry, true), ...cmd.args.map((arg) => windowsQuote(arg))]
    .map(xmlEscape)
    .join(' ');

  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>CodeMie analytics sync (daily)</Description>
  </RegistrationInfo>
  <Triggers>
    <CalendarTrigger>
      <StartBoundary>${startBoundary}</StartBoundary>
      <Enabled>true</Enabled>
      <ScheduleByDay>
        <DaysInterval>1</DaysInterval>
      </ScheduleByDay>
    </CalendarTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <StartWhenAvailable>true</StartWhenAvailable>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT30M</ExecutionTimeLimit>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xmlEscape(cmd.node)}</Command>
      <Arguments>${args}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

function xmlUnescape(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|lt|gt|quot|apos|amp);/g, (_m, ent: string) => {
    switch (ent) {
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      case 'amp': return '&';
      default:
        return String.fromCodePoint(ent[1] === 'x' ? parseInt(ent.slice(2), 16) : parseInt(ent.slice(1), 10));
    }
  });
}

/** Read the `ProgramArguments` strings of a launchd plist; `null` when there are none. */
export function parsePlistProgramArguments(xml: string): string[] | null {
  const match = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml);
  if (!match) return null;
  const values = [...match[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => xmlUnescape(m[1]));
  return values.length > 0 ? values : null;
}

/** Split an `ExecStart=` value by systemd rules (double quotes, `\\`, `\"`, `%%`, `$$`); inverts `systemdQuote`. */
export function parseSystemdExecStart(unitText: string): string[] | null {
  const match = /^ExecStart=(.*)$/m.exec(unitText);
  if (!match) return null;
  const line = match[1];
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];
    if (inQuotes && ch === '\\' && next !== undefined) {
      current += next;
      i++;
    } else if (ch === '"') {
      inQuotes = !inQuotes;
      inToken = true;
    } else if ((ch === '%' && next === '%') || (ch === '$' && next === '$')) {
      current += ch;
      i++;
      inToken = true;
    } else if (!inQuotes && /\s/.test(ch)) {
      if (inToken) tokens.push(current);
      current = '';
      inToken = false;
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (inQuotes) return null;
  if (inToken) tokens.push(current);
  return tokens.length > 0 ? tokens : null;
}

/** Split a Windows command line by MSVCRT rules; inverts `windowsQuote`. */
function splitWindowsArguments(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\') {
      let count = 0;
      while (line[i] === '\\') {
        count++;
        i++;
      }
      if (line[i] === '"') {
        current += '\\'.repeat(Math.floor(count / 2));
        if (count % 2 === 1) {
          current += '"';
        } else {
          inQuotes = !inQuotes;
        }
      } else {
        current += '\\'.repeat(count);
        i--;
      }
      inToken = true;
    } else if (ch === '"') {
      inQuotes = !inQuotes;
      inToken = true;
    } else if (!inQuotes && /\s/.test(ch)) {
      if (inToken) tokens.push(current);
      current = '';
      inToken = false;
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (inToken) tokens.push(current);
  return tokens;
}

/** `<Command>` plus the split `<Arguments>` of a Task Scheduler definition; `null` without a command. */
export function parseTaskXmlArguments(xml: string): string[] | null {
  const command = /<Command>([\s\S]*?)<\/Command>/.exec(xml);
  if (!command) return null;
  const args = /<Arguments>([\s\S]*?)<\/Arguments>/.exec(xml);
  return [xmlUnescape(command[1]), ...(args ? splitWindowsArguments(xmlUnescape(args[1])) : [])];
}

/** True when the argv ends with the scheduled-run args. Never compares node or entry. */
export function runsScheduledSync(args: readonly string[]): boolean {
  const n = SCHEDULED_RUN_ARGS.length;
  return args.length >= n && SCHEDULED_RUN_ARGS.every((token, i) => args[args.length - n + i] === token);
}

/**
 * Decode `schtasks /Query /XML` output for reading what a task runs. Through a pipe schtasks
 * writes single-byte text in the console's OEM code page, under a header that claims UTF-16
 * (see the `schtasks-query-xml` test fixture). It is decoded as UTF-8: ASCII is exact and any
 * other character becomes U+FFFD, which is enough to match the ASCII scheduled-run tokens but
 * not to copy the task. UTF-16LE (a BOM, or NULs at odd offsets) is recognized too.
 */
export function decodeSchedulerOutput(bytes: Buffer): string {
  const hasBom = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe;
  let utf16 = hasBom;
  if (!utf16) {
    const limit = Math.min(bytes.length, 64);
    for (let i = 1; i < limit; i += 2) {
      if (bytes[i] === 0) {
        utf16 = true;
        break;
      }
    }
  }
  const text = utf16 ? bytes.toString('utf16le') : bytes.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}
