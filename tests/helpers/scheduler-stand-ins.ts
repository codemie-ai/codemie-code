/**
 * Scheduler stand-ins: `launchctl`, `systemctl` and `loginctl` as POSIX shell scripts that remember the jobs they
 * were given, so a test reads back what the CLI registered, stopped and left. Put {@link SchedulerStandIns.dir} first
 * on the child's PATH (`runIsolatedCli`'s `pathPrefix`); no real scheduler is reached.
 *
 * The state lives in files next to the scripts, named in the scripts themselves, so it holds whatever environment
 * the child runs with:
 * - `loaded`: one job per line (a launchd label, or a systemd timer unit).
 * - `calls.log`: one line per call, the command and its arguments.
 * - `refuse`: when present, a job whose name matches this extended regex is not stopped (launchctl `bootout`,
 *   systemctl `disable --now` and `stop` answer "Operation not permitted" / "Access denied" and keep it loaded).
 *
 * POSIX shell only: on Windows the CLI reaches `schtasks`, which these do not stand in for.
 */
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { realDir } from './isolated-cli.js';

export interface SchedulerStandIns {
  /** The directory of the scripts: the child's PATH prefix. */
  dir: string;
  /** The jobs loaded now: launchd labels, or systemd timer units (`<name>.timer`). */
  loaded(): string[];
  /** Every call so far, one `<command> <args>` per entry. */
  calls(): string[];
  /** From now on, a job whose name matches `pattern` (extended regex) is not stopped; `null` stops refusing. */
  refuse(pattern: string | null): void;
  /** Marks a job loaded, as if registered earlier (by another home, or an earlier install). */
  load(job: string): void;
}

/** The name the stand-ins keep for the CLI's job `name` on this platform. */
export function loadedName(name: string): string {
  return process.platform === 'darwin' ? name : `${name}.timer`;
}

function script(state: string, body: string): string {
  return `#!/bin/sh
S='${state}'
touch "$S/loaded"
echo "$(basename "$0") $*" >> "$S/calls.log"
is_loaded() { grep -qxF "$1" "$S/loaded"; }
unload() { grep -vxF "$1" "$S/loaded" > "$S/loaded.tmp"; mv "$S/loaded.tmp" "$S/loaded"; }
refused() { [ -f "$S/refuse" ] && printf '%s\\n' "$1" | grep -Eq "$(cat "$S/refuse")"; }
${body}
`;
}

// `bootstrap gui/<uid> <plist>`: the label is the plist's file name, as the CLI writes it.
const LAUNCHCTL = `
case "$1" in
  bootstrap) l=$(basename "$3" .plist); is_loaded "$l" || echo "$l" >> "$S/loaded"; exit 0;;
  bootout) l=\${2##*/}
    if ! is_loaded "$l"; then echo "Boot-out failed: 3: No such process" >&2; exit 3; fi
    if refused "$l"; then echo "Boot-out failed: 1: Operation not permitted" >&2; exit 1; fi
    unload "$l"; exit 0;;
  print) l=\${2##*/}
    if is_loaded "$l"; then echo "$2 = { state = not running }"; exit 0; fi
    echo "Could not find service \\"$l\\" in domain for user gui: 501" >&2; exit 113;;
  *) exit 0;;
esac`;

// Only `--user` calls are made; the unit is the last argument.
const SYSTEMCTL = `
[ "$1" = "--user" ] && shift
cmd=$1; shift
[ "$1" = "--now" ] && shift
u=$1
case "$cmd" in
  show-environment|daemon-reload) exit 0;;
  enable) is_loaded "$u" || echo "$u" >> "$S/loaded"; exit 0;;
  disable|stop)
    if ! is_loaded "$u"; then exit 0; fi
    if refused "$u"; then echo "Failed to $cmd unit: Access denied" >&2; exit 1; fi
    unload "$u"; exit 0;;
  is-enabled)
    if is_loaded "$u"; then echo enabled; exit 0; fi
    echo "Failed to get unit file state for $u: No such file or directory" >&2; exit 1;;
  is-active)
    if is_loaded "$u"; then echo active; exit 0; fi
    echo inactive; exit 3;;
  *) exit 0;;
esac`;

export function schedulerStandIns(root: string): SchedulerStandIns {
  const dir = realDir(join(root, 'bin'));
  const state = realDir(join(root, 'state'));
  const write = (name: string, body: string): void => {
    writeFileSync(join(dir, name), script(state, body), 'utf-8');
    chmodSync(join(dir, name), 0o755);
  };
  write('launchctl', LAUNCHCTL);
  write('systemctl', SYSTEMCTL);
  write('loginctl', 'exit 0');
  const lines = (file: string): string[] =>
    existsSync(join(state, file)) ? readFileSync(join(state, file), 'utf-8').split('\n').filter(Boolean) : [];
  return {
    dir,
    loaded: () => lines('loaded'),
    calls: () => lines('calls.log'),
    refuse: (pattern) => {
      if (pattern === null) rmSync(join(state, 'refuse'), { force: true });
      else writeFileSync(join(state, 'refuse'), pattern, 'utf-8');
    },
    load: (job) => writeFileSync(join(state, 'loaded'), [...lines('loaded'), job, ''].join('\n'), 'utf-8'),
  };
}
