# CodeMie Analytics Sync

A small daily job on each developer's machine, built into the CodeMie CLI. Once a day it
builds that machine's priced CodeMie analytics report and delivers it to the team: to a
Power Automate webhook, to a git repository, or to both. The flow behind the webhook saves
the file to a SharePoint folder and logs it in a Teams channel, where an analysis tool
picks it up.

```
your machine, daily ──HTTPS POST──> Power Automate flow ──> SharePoint folder (the file)
                   │                                    └─> Teams channel (monthly thread)
                   └──git push────> team repository (<path>/<your email slug>/…)
```

It has to run on each machine: the report is built from session logs stored only there.
It needs no extra credentials: the webhook URL carries its own signature, and git pushes
use the developer's existing git setup. Developers can't open the SharePoint folder; only
the analytics owner can.

`sync` is one-way: reports go to the team, nothing comes back.

A team with no CodeMie backend gets more from the same job: on a machine whose analytics go
to [the local folder](#the-local-folder), the run also delivers the sessions the CodeMie
proxy gathered there, as OTLP files beside the report.

Command groups and worked use cases: [Proxy and Analytics Commands](PROXY-AND-ANALYTICS.md).
The sync state as one machine-readable result: [Analytics Health](ANALYTICS-HEALTH.md).

## Quickstart

**You need:** the `codemie` CLI (Node.js 20+). For a git target, also `git` and push
access to the team repository.

There are two roles. A **team lead** connects the team's Teams channel and SharePoint folder
once, and gets one install command back. Each **developer** runs that command once.

### Team lead: connect the team (once)

```bash
codemie analytics sync bootstrap
```

A guided setup starts by asking where developer machines should deliver their reports:
the **Teams webhook**, a **git repository**, or **both**. The other steps are filtered to
that choice, and each shows its position ("Step 2 of 9"; the total depends on the choice).
For the webhook target:

1. **Delivery target**: webhook, git or both.
2. **Teams channel**: paste the link from the channel's **⋯ → Get link to channel**.
3. **SharePoint folder**: open the folder in the browser and paste the address bar. Type
   `manual` to give the site and the folder path separately. The simplest choice is a folder
   in the team's own site: Teams → channel → **Files** → **Open in SharePoint** →
   **+ New → Folder**.
4. **Time zone**: a Windows time zone name, e.g. `W. Europe Standard Time` (default `UTC`).
   It is used for the timestamps the flow posts in Teams.
5. **Import the flow**: the CLI writes `codemie-analytics-flow.zip` into the current
   folder, pre-filled with your channel, folder and time zone. In Power Automate:
   **My flows → Import → Import Package (Legacy)**, upload the zip, map the Teams and
   SharePoint connections, import, then turn the flow **On**. Open the HTTP trigger, set
   **Who can trigger** to **Anyone**, and copy its URL.
6. **Trigger URL**: paste it. The CLI test-sends a small `setup-check-<stamp>.json` and
   tells you where the file and the Teams reply should appear.

For the git target, one step takes the place of steps 2 to 6:

- **Git repository**: the repository URL (SSH or HTTPS), then an optional branch and an
  optional path inside the repository. Leave branch and path blank to get `install`'s own
  defaults (the repository's default branch, the repository root). A URL with embedded
  credentials (`user:token@…`) is refused, and never stored or printed. The CLI then
  test-pushes a placeholder file to the repository, using a temporary working copy (not your
  own sync copy or settings). If no report email is configured, it asks for one for the test
  and does not save it. On failure it prints the likely cause and lets you try again, enter
  different repository details, or skip the test.

Whatever you chose, the last steps are:

- **External sessions**: `never` (recommended), `always` or `windows`. See
  [Platform notes](#platform-notes).
- **Lookback**: the CLI default (7 days today, which follows CLI updates) or a fixed
  1–30 days.
- **Developer command**: one line to share with your team:

```
codemie analytics sync install --webhook-b64 aHR0cHM6Ly9wcm9k… --include-external "never"
```

A git target adds `--git-repo <url>` to that line, with `--git-branch` and `--git-path` when
you set them. The CLI follows it with a note that push access comes from each developer's own
SSH key or credential helper, which `install` verifies.

The webhook is printed base64url-encoded, so the line runs unchanged in bash/zsh, PowerShell
and cmd. **Treat it as a secret:** the encoding is not encryption, and anyone with the line
can post into your folder. Share it directly with developers, not in a ticket or a public
channel.

Already have a flow? Answer **yes** to "flow already imported?" and the wizard starts at the
trigger URL. Ran it before? It shows the saved settings with the webhook masked and offers
three choices: **Reuse** (re-checks every chosen target live, then prints the command),
**Change targets** (add a target or turn one off; the saved details of a target you turn off
are kept for later but left out of the printed command and of the reuse checks) and **Start
over**. An interrupted run resumes with your earlier answers as defaults.

No terminal, or scripting it? Skip the questions and name the targets as options:

```bash
codemie analytics sync bootstrap --webhook "<trigger URL>" [--lookback-days 14] [--include-external always]
codemie analytics sync bootstrap --git-repo git@github.com:acme/analytics.git [--git-branch main] [--git-path reports]
```

Give `--webhook`/`--webhook-b64`, `--git-repo`, or both. It checks every target you named
(with both, the webhook test send and the git test push run at the same time) and prints the
command only after all of them pass. `--git-repo` alone prints a git-only command. A
`--git-repo` with embedded credentials is refused before anything is sent, and a missing
report email fails instead of prompting. With no terminal and no target option, it stops and
names `--webhook`/`--webhook-b64` and `--git-repo`. On Windows, pass the webhook URL as
`--webhook-b64` instead (see [Platform notes](#platform-notes)).

### Developer: install (once)

Paste the command your team lead sent:

```bash
codemie analytics sync install --webhook-b64 <value> --include-external "never"
```

Your team lead's output names the minimum CodeMie CLI version for this command. If your CLI is older, or you see `unknown command 'sync'`, update first with `codemie self-update`.

Install asks for your email only if neither the CodeMie CLI config nor
`git config --global user.email` has one.

**Check it once.** Run it by hand and read the result line:

```bash
codemie analytics sync run
codemie analytics sync status
```

`ok sent …` means the webhook accepted your file. `skip … no sessions …` means there was
nothing to send yet, which is fine. Anything starting with `fail` is explained under
[Troubleshooting](#troubleshooting).

From now on it runs every day at 03:00. If the machine is asleep or off at that time, it
runs on the next wake. It updates along with the CLI, so you don't need to come back to it.

The same command also turns on [the local folder](#the-local-folder) when it can set up at
least one of Claude Code, Copilot CLI and Copilot Chat; its summary says so in a `Mode:` line.

### Delivering to a git repository

A team can collect into a repository instead of, or as well as, a webhook. The team lead
chooses the git target in `bootstrap` (above) and shares the command it prints; a developer
can also run `install` with the options directly:

```bash
codemie analytics sync install --git-repo git@github.com:acme/analytics.git --git-branch main --git-path reports
```

Install test-pushes a placeholder file first. If that fails, it prints the likely cause
(authentication, an untrusted SSH host key, an unreachable remote, a missing or protected
branch) and installs nothing. Give `--webhook-b64`/`--webhook` and `--git-repo` together,
and every run delivers to both.

---

The rest of this page goes into more detail. The most common tasks come first.

- [Everyday tasks](#everyday-tasks)
- [Troubleshooting](#troubleshooting)
- [How a run works](#how-a-run-works)
- [Platform notes](#platform-notes)
- [Security](#security)
- [Known gaps](#known-gaps)
- [Reference: settings and files](#reference-settings-and-files)
- [Moving from the standalone collector](#moving-from-the-standalone-collector)

## The local folder

For a team with no CodeMie backend. The CodeMie proxy on a developer's machine has one
destination for the analytics it gathers in the background: a CodeMie project, or the local
folder — never both. With the local folder the machine needs no CodeMie profile and no
login, sends nothing to any backend, and the daily job delivers what was gathered.

### What install does

`codemie analytics sync install` makes the local folder the destination when it sets up at
least one supported client, and lists what it did:

```text
  Mode:             local — delivers the OTLP files of ~/.codemie/analytics/sessions beside the JSON report
  Clients set up:   Claude Code, Copilot CLI
  Skipped:          Copilot Chat — its hook file is outside the home folder
  Not found:        …
```

Underneath it starts a local proxy, records the local folder as the background destination
(`background-destination.json`) and writes CodeMie's hooks and telemetry address into each
client's own settings. A client whose settings already send its telemetry elsewhere, or whose
files cannot be read or written, is left as it is and listed as skipped; the others are set
up. When no client can be set up on a machine that is not local yet, the local steps are
undone and the job delivers the JSON report alone; on a machine already local such an install
fails and leaves the local folder, the job and the settings as they were.

A CodeMie profile on the machine is no obstacle. A session started through a CodeMie launcher
(`codemie-claude`, `codemie-copilot`) on a CodeMie profile goes to that profile's project
through the launcher's own proxy, as on any machine, and is not gathered into the folder;
Claude Code's own telemetry of a `codemie-claude` launch goes to your own collector instead
when the install skipped Claude Code for it
([your own collector](PROXY-AND-ANALYTICS.md#your-own-opentelemetry-collector-for-claude-code)).

### What is gathered

- Sessions of **Claude Code, Copilot CLI and Copilot Chat**: their hook events, and Claude
  Code's own telemetry with the cost of every request. Codex, Gemini, Pi and the other
  assistants are not gathered into the folder; they stay in the JSON report.
- Only when the lead's `--include-external` includes sessions on that platform: `always`
  everywhere, `windows` on Windows alone, `never` nowhere. With `never` nothing is gathered,
  and no command warns of it.
- Not in a folder the developer's own filters leave out
  (`codemie proxy analytics enable|disable|include|exclude`). A session that fires an event
  in such a folder is not gathered from then on, a return to a tracked folder included.

Nothing is asked of the developer and no consent is recorded: the lead's line decides. That
line's `--include-external` value is kept in the sync settings: while that file cannot be
read nothing is gathered, and `sync status` and `sync uninstall` stop until it is mended or
`sync install` runs again.

### What runs by itself

- **The local proxy.** `sync install` starts it; when it is not running, the next event of a
  client starts it again. `codemie proxy start`, `restart` and `stop` work on it. A start that
  does not come up leaves a record of when and why (the proxy's own error output goes to
  `~/.codemie/logs/proxy-daemon-start.log`); for 30 seconds after it no client event tries
  another start, and `codemie proxy doctor` prints `Proxy failed to start at <time>: <reason>`
  as an error, ending with `; set up to use it: <clients>` when a connected client needs the
  running proxy. While the local proxy cannot take an event, a Copilot CLI or Copilot Chat prompt
  or tool call goes on and that event is lost, with one line in the CodeMie log. Copilot CLI's
  usage, summaries and ends are rebuilt from its transcript once the proxy runs again only for
  a session of which the proxy took at least one event; a session whose every event was lost
  while the proxy was down is not rebuilt.
  `codemie proxy analytics consent grant` refuses, and `consent revoke`, `consent list` and
  `resend` do nothing — each saying that the background destination is the local folder.
- **Storing a finished session.** A session is finished 15 minutes after its client reported
  its end, or an hour after its last event when no end was reported (Copilot Chat reports
  none). It is then moved into `~/.codemie/analytics/sessions/` as OTLP JSON lines — one file
  per session and stream (`<session id>.hooks.jsonl`, `.otel_logs.jsonl`, `.otel_metrics.jsonl`,
  `.otel_traces.jsonl`), a hook event as one OTLP log record, every line carrying an id in the
  resource attribute `codemie.line_id`. The local proxy moves finished sessions when it starts
  and every 15 minutes; a run moves them itself only when no local proxy is running.
- **The daily job.** It delivers the stored sessions written to inside the run's window as
  OTLP files, and the JSON report beside them (see [How a run works](#how-a-run-works)).

### A machine that already sends to a CodeMie project

When the background proxy already has a CodeMie destination — a project chosen with
`codemie proxy connect`, or a proxy running against a backend — `sync install` does not
replace it by itself:

- **In a terminal** it shows that the local folder replaces the project, lists the
  applications whose model requests go through the proxy, says that what the proxy has not
  sent to that project yet is sent only by a CodeMie launcher on that login, and asks
  `Replace it with the local folder? (y/N)`. On yes those applications are given back their
  own login and the local folder is turned on; when one of them cannot be given back its
  login, the project stays and the summary names the application. On no nothing of the proxy
  changes.
- **With no terminal** nothing of the proxy changes, and the command says why:
  ``Local folder not turned on: the background proxy sends to project `<name>`.``

In both cases where the project stays, the job is registered and delivers the JSON report.

### Going back to a CodeMie project

On a machine with the local folder, `codemie proxy connect` — and `codemie proxy start` or
`restart` with `--profile` — check the project first, then show that it replaces the local
folder and ask `Replace the local folder with this project?`. `--yes` answers yes; with no
terminal and no `--yes` nothing changes and the command exits 1. On yes the background proxy
sends to that project from then on; the sessions already stored are still delivered by the
daily job, and what the local proxy had not stored yet is dropped. `codemie proxy disconnect`
works as on any machine.

### An install made by an earlier CLI

A scheduled run switches such a machine to the local folder once, by itself:

- a machine where an earlier release had already turned its local mode on — whatever profile
  or email it holds, as long as the background proxy has no CodeMie destination;
- a machine where `sync install` ran before the local folder existed — only with no CLI
  profile, no email in the CLI config, no trace of a CodeMie proxy, and an
  `--include-external` value that includes sessions on its platform.

The run log gets a line `ok local folder turned on: Clients set up: …`, and the next `codemie`
command run in a terminal prints it once. On any other machine the job goes on delivering the
JSON report alone until `sync install` runs again.

### What the delivered files hold

For the lead, before sharing the install line: an OTLP file holds what the clients report
about a session — emails, file and transcript paths, the branch and the repository, shell
commands and tool parameters, the start of a prompt. Nothing is cut from the lines. Every
line carries the developer's email, in full, as the resource attribute `user.email`: the
email the file's name is made from (the CLI config's `userEmail`, else
`git config --global user.email`; nothing verifies it). A hook event also names the developer
in `developer_name`, by the machine's git identity.

Claude Code's hook events also carry fields that Copilot CLI's and Copilot Chat's events do not:

- `os_user` — the login name of the operating system's user, on `agent.session.start`;
- `git_email` — the git `user.email` the session's folder resolves, on `agent.session.start`
  and `agent.git.snapshot`;
- `codemie_cli_email` — the email of the CLI config, on `agent.session.start`;
- `timezone` — the machine's IANA time zone, on `agent.session.start` and `agent.session.env`;
- `hostname_hash` — an HMAC-SHA256 of the host name keyed by the machine's installation id,
  never the name itself, on `agent.session.env`.

### When the sync email changes

The sync email is the CLI config's `userEmail`, else `git config --global user.email`.
`codemie setup` writes `userEmail` (the SSO login's email) at every setup; `codemie analytics`
and `sync install` ask for it in a terminal when none is set. A run compares the sync email
with the one its last delivery went out under (`analytics-sync-email`, trimmed and
lowercased); when it differs, the run logs one line
`warn sync email changed from <old> to <new>: the sessions of the lookback go out under <new> too`,
and `sync status` prints the same sentence as a `Note:` while the email it resolves now differs
from the one of the last delivery — until a run delivers under the new one. No session is split
by email: every session of the run's window goes out under the new email — its files named
after it, delivered into its folder of the git repository, every line's `user.email` the new
one — so after a change the sessions of the lookback that went out under the old email go out
under the new one too. The control plane maps the addresses of one person (a member's CodeMie
email and its `former_emails`) before it removes repeated lines by `codemie.line_id`; a reader
without that mapping counts those sessions for both emails. A machine whose last delivery came
from an earlier CLI has no such record and is not flagged on its first change.

### Limitations

- A session is delivered only after it has finished; a session still open at a run is not in
  that run's files.
- Nothing stored is removed by itself: `~/.codemie/analytics/sessions/` grows with every
  session, and `sync uninstall` keeps it.
- A git target's working copy holds every developer's files and grows with them.
- The hooks and the job record the Node and the CLI script they run. The Node is the `node`
  that `PATH` names when it is the Node the CLI runs on and its folder is not a link
  (`/opt/homebrew/bin/node` outlives a Homebrew upgrade), else the binary the CLI runs on. When
  the Node or the script is moved or removed (a version manager that keeps a folder per Node
  version, a reinstall elsewhere), `codemie analytics sync status` and `codemie proxy doctor`
  name it; run the lead's `sync install` line again.
- A run holds the gzipped OTLP files of its window in memory, not their text: measured at
  about 0.5 GB over one day of a heavy user (100 MB of stored sessions) and 0.65 GB over
  seven such days, for 2 and 10 seconds.
- With Copilot Chat, a CodeMie home outside the user's home folder (`CODEMIE_HOME`) is not
  supported: VS Code loads a hook file only from the workspace or from under `~/`, so the
  client is listed as skipped.
- **Earlier CLI versions on the same machine.** A CLI of 0.17.6 reads the local-folder record
  as unreadable: its `proxy connect` and `proxy start` refuse and change nothing, its Claude
  Code hook gathers nothing, and its `sync install` writes settings for the JSON report alone.
  A CLI of 0.17.5 or earlier does not read the record at all: a proxy it starts against a
  backend is replaced by the local proxy at the next event of a client, and an application it
  routed through that proxy (Claude Desktop) then gets no answer to its model requests until
  `codemie proxy disconnect` gives it back its own login. A Copilot hook of an earlier CLI is
  gathered while the local proxy runs, under the lead's `--include-external`, and its events
  are stored as that version writes them.

## Everyday tasks

### Change the run time, lookback or policy

Re-run install with the new values; it replaces the existing job instead of adding a
second one, and keeps the last-sent marker:

```bash
codemie analytics sync install --webhook-b64 <value> --at 09:30 --lookback-days 14
```

Install always takes the full set of options: anything you leave out goes back to its
default (`--at 03:00`, the CLI's lookback, `--include-external never`).

### Name the scheduled job

By default the job uses the fixed name shown in [Platform notes](#platform-notes). Give it your
own full name with `--task-name`; the name is used as-is, with no prefix or suffix added:

```bash
codemie analytics sync install --webhook-b64 <value> --task-name "Team A analytics"
```

In a terminal, install asks `Scheduler task name (Enter for default "<default>"):` when you
don't pass the flag; press Enter to keep the default. Without a terminal and without the flag,
install uses the default and never prompts.

| OS | Default | Used as |
| --- | --- | --- |
| macOS | `com.epam.codemie.analytics-sync` | launchd label and `<name>.plist` file name |
| Linux | `codemie-analytics-sync` | systemd unit base name (`<name>.service` and `<name>.timer`) |
| Windows | `CodeMie Analytics Sync` | Task Scheduler task name (`schtasks /TN`) |

A name may hold spaces and other printable characters, but not control characters, `/`, `\`,
`..`, a leading `-` or `.`, or more than 100 characters. The OS can narrow this further:
systemd accepts only letters, digits, `:`, `_`, `.` and `-`, and Task Scheduler rejects
`: * ? " < > |`; install reports this before it touches anything. A custom name is saved as
`taskName` in `analytics-sync.json`; a name equal to the platform default, or no name, writes
nothing.

**Existing tasks.** Before it replaces anything, install checks whether a scheduler task with
the chosen name already exists, enabled or not. A task named like the previously installed job
or the platform default is yours to replace and is replaced silently. Any other existing task
triggers the warning `The following task already exists and will be deleted and overwritten
by this one: <name>`:

- In a terminal, with the name typed at the prompt, install asks `y/N` (default No). No stops
  the install and changes nothing.
- With `--task-name`, or without a terminal, install refuses and exits non-zero. Re-run with
  `--force` to overwrite the task.

If the check itself fails, install says it could not tell whether the task exists and treats
it the same way. The check runs before any existing job is removed, so a refusal leaves
everything as it was.

An install over a job the last uninstall could not remove stops, names it with the OS's
message, keeps its name and asks to run the uninstall again
(`Install failed: the OS job <name> could not be removed (<message>); run
\`codemie analytics sync uninstall\` again`), exit 1. When the job's presence cannot be checked,
the line reads `could not be removed or checked` instead.

Reinstalling under a new name replaces the old job (and the default-name job), so one job
remains. `sync uninstall` and `sync status` resolve the name from the saved settings; if the
settings file can't be read, they report that instead of guessing a name. `sync status` prints
the resolved name on an `OS job name` line. A settings file that holds only the job names, left
by an uninstall the OS refused, reads as not installed: `sync status` names the left job, and
the way out is running the uninstall again.

### See what it is doing

```bash
codemie analytics sync status
```

It shows whether the OS job is actually registered and enabled, the run time, lookback,
policy, the webhook host (signature masked), the git target, the last run's outcome, and
the last successful send. "disabled" means the job was removed outside the CLI; run install
again. "not installed" with `The OS job <name> was left by an uninstall the OS refused` means
the job is still registered, and `The OS job <name> could not be checked and may still be
registered` that its presence cannot be told; either way, run `codemie analytics sync uninstall` again.

On a machine with the local folder it also prints `Mode: local — …`, the sync email, and a
line when the scheduled job points at a Node or a script that is gone. `codemie proxy doctor`,
`codemie proxy status` and `codemie proxy analytics status` show the rest of the local side:
the stored sessions, the job, a hook whose recorded Node or script is gone or belongs to
another CLI, a client that is on the machine and not set up, and the last delivery per target.
`codemie proxy doctor` and `codemie proxy status` count the sessions of the lookback in one row,
the states with sessions only — `Sessions of the last 7 days: 3 not moved yet, 1 move not
finished, 12 moved — 10 delivered, 2 not delivered yet` (delivered: to every target) — or say
they could not be counted when the settings, a marker, the folder or the spool cannot be read;
`codemie proxy doctor --verbose` adds one line per session, and
`codemie proxy analytics status` lists them
(`<id> · local folder · moved <time> · last delivery <target>: <time>`, at most 50).
A session whose move into the folder is not finished reads `move not finished` in place of
`moved <time>` or `not moved yet`, and not delivered to any target: while its move marker is
there the daily run leaves the session out. A marker that stays is cleared by
`codemie analytics sync uninstall` ([Limitations](#limitations)).
Every hint there names the lead's `sync install` line.

It also shows the prompt reduction setting: on globally, or off globally with the number of
projects on this machine that turned it on in `codemie setup`. This line is for information
only. Each run decides per session from that session's project config, so a project whose
committed `.codemie/codemie-cli.config.json` turns reduction on is reduced even if it isn't
counted. `sync install` prints the same line in its summary.

### Send now

```bash
codemie analytics sync run
```

This is exactly what the scheduled job runs. It sends the window since the last
successful send, as the daily run would.

### Updates

They come with the CLI: `codemie self-update`, or your usual npm update. The scheduled job
always runs the installed CLI, so there is nothing to re-install after an update. A fixed
`--lookback-days` stays as you set it; the default follows the CLI.

### Uninstall

```bash
codemie analytics sync uninstall
```

This removes the scheduled job, the settings file that holds the webhook, and the git
working copy (`analytics-sync-repo/`). It's safe to run when nothing is installed, and safe
to run twice.

When the OS refuses to stop the job, the uninstall names it with the OS's message
(`launchctl: <message>`) and exits 1. How long the job keeps running depends on the OS: on macOS
until logout (or, when its plist could not be removed, again at every login), on Linux until the
user's systemd stops (with linger, until reboot), on Windows until the uninstall removes it. A job
whose presence could not be checked is named as possibly still registered, with its reason;
alone it leaves exit 0. Either way the settings are removed but the file keeps the names of
those jobs, so running the uninstall again finds them. When the names cannot be written, the
settings are removed as before and the summary says the names could not be kept, exit 1; when
the settings cannot be removed either, the summary says so, the settings stay and the job keeps
running with them until it is removed, exit 1.

On a machine with the local folder it also stops the local proxy, removes the local-folder
record, removes CodeMie's hooks and telemetry settings from every client that holds them
(nothing a user or another tool wrote is touched), and drops what the proxy had not stored
yet. The proxy commands then work as on any other machine. On Windows, when the local proxy
cannot be proven to be CodeMie's daemon (see "Stopping the daemon on Windows" in
[COMMANDS.md](./COMMANDS.md)), the uninstall stops half-done with that error and exit 1: the
clients' CodeMie entries are already removed, while the daily job, the sync settings, the
exclusion marks, the local-folder record, the proxy's state, its failed-start record and start
log, and what it had not stored yet stay; run it again once that process is ended. It acts on the machine wherever it
is typed, a CodeMie launcher's session included. The settings of every client that holds
CodeMie's entries are read first — Claude Code's settings, VS Code's `settings.json` for
Copilot Chat, the Copilot connector config for Copilot Chat and Copilot CLI — and one that
cannot be read stops the uninstall before anything is removed; mend the file it names and run
the uninstall again. So does a sync settings file that does not parse — mend it, or run
`sync install` again (with `--force` when the job has a name of its own). When the settings file is simply gone, the uninstall still finds the job by its
command. After a refused removal the job is found by the name kept in `analytics-sync.json`;
with that file deleted, only a job under the platform's default name is found (on Windows, any
job by its command).

What stays:

- The sessions already stored in `~/.codemie/analytics/sessions/`.

- The last-sent marker(s) and the run log, so a later re-install neither re-sends nor
  duplicates what was already delivered.
- A team lead's saved bootstrap answers, `~/.codemie/analytics-sync-bootstrap.json`. They
  belong to `bootstrap`, not to the installed job. Delete the file when setup is done.

## Troubleshooting

Each run appends one line per delivery target to `~/.codemie/logs/analytics-sync.log`, and
`sync run` also prints it. The webhook signature is always redacted.

| Log line | What it means | What to do |
| --- | --- | --- |
| `ok sent <name> <bytes> target=…` | The target accepted the file. | Nothing. |
| `ok sent <n> files <total bytes> target=…` | The target accepted every file of the run: the OTLP files and the report. | Nothing. |
| `ok sent … (warning: 1 session record left out, fix or remove it: <path> (<why>)) target=…` | A session record is broken (not a JSON object, or its `agentName` is not text). The other sessions were delivered. | Fix or remove the file named. |
| `ok sent … (warning: OTLP files built without 1 session: <id> (Export size … exceeds limit …)) target=…` | One line of that session is above 70 MB by itself. The session is left out; the others were delivered. | Nothing: no run can send it. |
| `ok sent … (warning: OTLP files built without 1 session, the marker stays and the next run tries them again: <id> (<why>)) target=…` | A file of that session could not be read. The session is left out of this run and the others were delivered; the marker stays, so the next run covers this period again — for as long as the session's newest file is younger than 30 days. | If it repeats, look at that session's files in `~/.codemie/analytics/sessions/` and fix or remove the one named. |
| `… (warning: OTLP files built without 1 session, the marker is not kept for them: <id> (<why>)) target=…` | That session is left out and the run does not wait for it: one of its files is not a regular file; or a file of it could not be read or checked and its newest file is 30 days old or older; or a file check failed and its other files do not put it inside the window. The others were delivered. A session whose file check keeps failing is named at every run. | Look at that session's files in `~/.codemie/analytics/sessions/` and fix or remove the one named. |
| `skip no sessions in window … target=…` | There were no CodeMie sessions in the window. | Nothing. Nothing was sent, and the next run covers this period too. |
| `fail setup No sync identity configured …` | No email in the CodeMie CLI config or in git. | Run `codemie profile login`, or `git config --global user.email you@example.com`, then run install again. |
| `fail setup No sync target configured …` | This machine has nowhere to send to. | Run the install command again. |
| `fail export OTLP files not built, … (sent …) … target=…` / `fail export JSON report not built, … (sent …) … target=…` | A whole part of the run could not be built. What was built was delivered, the marker stays, so the next run covers this period again, and the run exits non-zero. The same `(warning: …)` parts as on an `ok sent` line can follow `(sent …)`. | For the report, run `codemie analytics --last 1d` by hand to see why. For the OTLP files, check that `~/.codemie/analytics/sessions/` can be read. |
| `fail export …` | The report could not be built, or it is above the 70 MB limit; or no file could be built at all, and the line names what was not built or the session that was not read. | For the report, run `codemie analytics --last 1d` by hand to see why; see [Export size limit](#export-size-limit). For a session, look at its files in `~/.codemie/analytics/sessions/`. |
| `fail export JSON report not built, the marker stays and the next run tries it again: EACCES: permission denied, scandir '…/.codemie/sessions' (sent …) target=…` | `~/.codemie/sessions` cannot be listed. The OTLP files were delivered; the marker stays, so each run sends everything since the last full delivery again, and once that passes the [export size limit](#export-size-limit) the folder's delivery stops too, until `~/.codemie/sessions` can be read. `codemie analytics` fails on it as well. | Make `~/.codemie/sessions` readable for your user (`chmod u+rwx ~/.codemie/sessions`). |
| `warn sync email changed from <old> to <new>: the sessions of the lookback go out under <new> too` | The sync email differs from the one the last delivery went out under ([When the sync email changes](#when-the-sync-email-changes)). | Nothing, if the new email is yours. Otherwise set `userEmail` back. |
| `fail export The installation id in <path> is empty …` / `… cannot be read …` | The file the names of the delivered files rest on cannot be used. Nothing was sent and the marker stayed. | Remove the file named; the next run makes a new id. |
| `ok local folder turned on: …` / `warn local folder not turned on: …` | A scheduled run tried, once, to switch an earlier install to [the local folder](#an-install-made-by-an-earlier-cli). | Nothing for `ok`. For `warn`, run the lead's `sync install` line in a terminal. |
| `fail send … target=webhook` | The webhook refused the request, or the network failed. | The next run retries the whole gap. If it keeps failing, the flow may be off or its URL rotated; ask your team lead. |
| `fail send … target=git` | The push failed. | Check `git push` works from this machine without a prompt. For an unknown SSH host key, run `ssh -T <host>` once. |

**No line for today at all?** The scheduler didn't run the job. Start the _scheduled_ job
yourself:

```bash
launchctl kickstart "gui/$(id -u)/com.epam.codemie.analytics-sync"   # macOS
systemctl --user start codemie-analytics-sync.service                # Linux
schtasks /Run /TN "CodeMie Analytics Sync"                           # Windows
```

These use the default names. If you installed with `--task-name`, use the resolved name
instead (see `OS job name` in `codemie analytics sync status`), for example
`<name>`, `<name>.service` or `"<name>"`.

**Logged `ok`, but the file never appeared?** The webhook answers `202 Accepted` when the
flow _starts_, not when it has saved anything. A failure after that shows only in the flow's
run history, which the flow owner can see.

**Team lead: the test send fails with HTTP 4xx?** Check that the flow is **On**, that its
trigger allows **Anyone**, and that you copied the whole URL.

## How a run works

`codemie analytics sync run` does the following, in order:

1. **Resolve your email** from the CodeMie CLI config, falling back to
   `git config --global user.email`. There's no anonymous fallback: without an email the run
   fails.
2. **Work out the window** per target, since that target's last confirmed send (see below).
3. **Build the report** in process: the same priced JSON that `codemie analytics --export json`
   writes. A broken session record is left out and named on the run's line; the others are in.
4. **Build the OTLP files**, when `~/.codemie/analytics/sessions/` holds a session written to
   inside the window — whatever the background destination is now, so a machine that moved to
   a CodeMie project still delivers what its folder held. First, when no local proxy is
   running, the run moves the finished sessions into the folder itself.
5. **Skip** a target without sending, and without moving its marker, when the window has no
   sessions and no stored session.
6. **Deliver**: one HTTPS POST per file to the webhook (5-minute timeout, no redirects), and/or
   one commit and push to the repository.
7. **Record** the run's start time in that target's marker, only after it accepted every file
   of a run that built all of them. A whole part that could not be built — the OTLP files or
   the report — does not hold the rest back: the rest is delivered, the marker stays, and the
   run is logged as `fail export` and exits non-zero. A session that could not be read is left
   out with a warning; the marker stays for it only while its newest file is younger than 30
   days.
8. **Log** one line per target.

A failed run exits non-zero, so the OS scheduler records it. It doesn't retry: the next run
covers the gap anyway. A scheduled run (`sync run --scheduled`, which the job passes) skips
the update check and the "what's new" notice.

### The window looks back a week

A session is included only if it _started_ inside the window, and it is exported with its
totals so far. A window of just the time since the last send would therefore never send a
session again once it had been sent, and whatever it did after that run would be lost. So
every run covers **at least the lookback, 7 days by default**, and a session is re-sent with
its later activity by every run in the week after it started.

The job runs at 03:00 for the same reason: at that hour almost every session is finished, so
the first copy sent is already complete. A machine asleep at 03:00 runs the job when it
wakes, normally before work resumes.

The marker records when the last send was confirmed. After an outage longer than the
lookback, the run covers the time since then, so a laptop shut for three weeks sends three
weeks on its next run. The marker holds an ISO timestamp as file content, is written only
after the target accepts the file, and falls back to the lookback on a machine that has never
sent. That makes an outage heal itself instead of leaving a permanent hole.

### What gets sent to the webhook

Each file travels in a request of its own. The body is a Teams webhook message with the file
as its only attachment — the report as below, an OTLP file with `"contentType":
"application/gzip"` and its own name:

```json
{
  "type": "message",
  "attachments": [
    {
      "contentType": "application/json",
      "name": "codemie-analytics-<email-slug>-<8 hex>-<date>.report.json",
      "contentBytes": "<base64 of the report>"
    }
  ]
}
```

**Prompt reduction applies.** Sync always sends the reduced report for a session whose project has prompt reduction on (or when it is on globally), and there is no `--unreduced` for sync. A session whose project directory no longer exists is reduced when any project opted in. See [PROXY-AND-ANALYTICS.md](PROXY-AND-ANALYTICS.md#hide-prompts-in-analytics-prompt-reduction).

**That shape is the contract with the flow.** The flow reads `attachments[0].name` and
`attachments[0].contentBytes`. It is the same shape the standalone collector sent, so
existing flows keep working.

### The file name

```text
codemie-analytics-<lowercased email slug>-<8 hex>-<UTC date>.report.json
codemie-analytics-<lowercased email slug>-<8 hex>-<UTC date>.otlp.jsonl.gz
codemie-analytics-<lowercased email slug>-<8 hex>-<UTC date>.part-01-of-03.otlp.jsonl.gz
```

Every developer's files land in the same folder. The email slug names the developer, and the
eight hex digits tell that developer's machines apart: they are a hash of the email and of
the machine's installation id (`~/.codemie/installation-id`). Two machines of one developer,
or two emails that give one slug (`john.doe@` and `john_doe@`), no longer write one file over
the other. The result is one report per developer, machine and day. A second run on the same
UTC day sends a report with the same name, which replaces the earlier one (see
[Known gaps](#known-gaps)).

An OTLP file is a gzip of whole lines — not a zip or a tar — and can be read by itself. It
may hold several gzip members one after another: `gunzip`, `zcat` and Python's `gzip` read
them all, and a reader that stops at the first member loses the rest. The
slug is lossy and is not the identity: every line of an OTLP file carries the email in full
as `user.email`.

In a git repository the file goes to `<git-path>/<email slug>/<file name>`. Each developer
writes only inside their own folder, so pushes from different developers never conflict on
content.

### Export size limit

A run refuses a report above 70 MB. Power Automate accepts at most 100 MB per request, and the
report travels base64-encoded (4/3 of its size) inside a small JSON envelope, so 70 MB of
report is about 93 MB on the wire. The run logs `fail export` with the size and doesn't move
the marker. A fixed `--lookback-days` above the default makes this likelier, so reinstall
without it. After a long outage the window since the last send can still be too big; `sync`
has no flag to shorten a single run (see [Known gaps](#known-gaps)).

An OTLP file is built no larger than 50 MB gzipped. A run whose OTLP output is larger cuts it,
at a line, into files named `….part-<k>-of-<n>.otlp.jsonl.gz`. A single line that is larger
than 50 MB by itself gets a file of its own and is sent while it is no larger than 70 MB; a
session with a line above 70 MB is left out whole, named on the run's line, and does not hold
the marker. A line keeps its id whatever the cut.

## Platform notes

Install registers a per-user daily job that **catches up a missed run** instead of skipping
the day:

| OS | Job | Catch-up |
| --- | --- | --- |
| macOS | launchd agent `com.epam.codemie.analytics-sync` | `StartCalendarInterval` fires on wake |
| Linux | systemd user timer `codemie-analytics-sync.timer` | `Persistent=true`, plus `loginctl enable-linger` so it also runs while you are logged out |
| Windows | Task Scheduler task `CodeMie Analytics Sync` | `StartWhenAvailable`; also runs on battery |

The job records the **absolute** paths to `node` and to the CLI's real entry script, because
schedulers don't run with your interactive `PATH`. On Windows it never goes through a `.cmd`
shim.

The names above are the defaults; see [Name the scheduled job](#name-the-scheduled-job) for
custom names.

**External sessions are left out by default, on every platform.** "External" means an agent
session CodeMie did not launch, e.g. running `claude` directly. `always` includes them on every
machine; `windows` includes them on Windows machines only.

The standalone collector defaulted to `windows`, because the CLI used to miss CodeMie's own
sessions there and the Windows report came back empty. CodeMie's sessions now come from its
own session records, so on Windows `windows` only adds non-CodeMie sessions, and it counts a
CodeMie session twice when the agent recorded its transcript path in a different case (opening
the same project once from `c:` and once from `C:`). That is why the default is now `never`.

**Windows and raw URLs.** When `codemie` resolves to a `.cmd` shim, PowerShell cuts a raw
trigger URL at `&` and cmd.exe expands its `%…%` runs, even inside double quotes. That is why
`bootstrap` prints `--webhook-b64`. A team lead on Windows can use the guided mode (the URL is
pasted into a prompt, not onto the command line), or encode the URL for `--webhook-b64`:

```powershell
$url = '<trigger URL>'
$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($url)).TrimEnd('=').Replace('+','-').Replace('/','_')
codemie analytics sync bootstrap --webhook-b64 $b64
```

## Security

The webhook URL's `sig` parameter is its only authorization: anyone with the URL can post into
that folder. Nobody can use it to read anything. The CLI removes `sig` from every line it
prints or logs, and from every error. The full URL appears only in the install command
`bootstrap` prints and in two files readable only by you (mode 600):
`analytics-sync.json` (the developer's settings) and `analytics-sync-bootstrap.json` (the team
lead's saved answers). On Windows those files are protected by your user profile's
permissions.

`--git-repo` must not embed credentials (`user:token@…`). No token is ever requested or stored,
and git never prompts: an unattended run fails instead of hanging.

## Known gaps

**No file can mean two things.** A developer who did no work and a laptop that never woke up
both produce no file for that day.

**`ok` means accepted, not saved.** See [Troubleshooting](#troubleshooting).

**A second run on the same UTC day replaces the first.** It sends a report with the same name.
The replacement covers the same week or more, so no session drops out. OTLP files are named
by their cut: when a later run of the same day cuts its lines differently, the earlier parts
stay in the target beside the new ones, and a reader keeps one copy of a line by its
`codemie.line_id`.

**A session can still arrive incomplete.** A session open at 03:00 is sent as it is then.
Later runs re-send it with its later activity, but an analysis tool that keeps the first copy
it reads keeps the incomplete one.

**A report too large to send can't be split.** After a long outage the window since the last
send can make the JSON report exceed the 70 MB limit, and every run fails the same way until
the marker moves. There is no flag to send it in parts. The OTLP files are cut into parts and
do not have this limit.

**No manual backfill.** The standalone collector's `--last`/`--from`/`--to` backfill isn't
part of `sync`. For a one-off longer period, export it with `codemie analytics --export json`
and share the file directly.

## Reference: settings and files

`sync` reads no `ANALYTICS_*` environment variables; the settings file and CLI flags are the
only configuration. Every path below is under the CodeMie home, `~/.codemie` by default.

| Path | Written by | Holds |
| --- | --- | --- |
| `analytics-sync.json` | `sync install`; `sync uninstall` when the OS refused to remove a job | webhook URL, git target, run time, lookback (when fixed), policy, `taskName` (custom scheduler task name only) (mode 600); after a refused uninstall, `taskName` / `taskNames` alone — the names of the jobs left or not checked |
| `analytics-last-sent` | each successful webhook delivery | the time of the last confirmed send |
| `analytics-last-sent-git` | each successful git delivery | the same, for the git target |
| `analytics-sync-repo/` | each git delivery | a shallow working copy of the team repository |
| `logs/analytics-sync.log` | each run | one line per target per run |
| `analytics-sync-email` | the first delivery of each run | the sync email the last delivery went out under (mode 600) |
| `proxy-daemon-start-failure.json` | a local proxy start that did not come up | when, why, and the start log's path when that start could open it; removed once a proxy is found or started, and by `sync uninstall`, which leaves one it cannot remove with a warning in the log (mode 600) |
| `proxy-daemon-unproven.json` | Windows: a proxy stop that could not prove the daemon | the process id, port and start time it could not prove, when, and why; a hook's stop of the same daemon within 30 s fails from it without asking again; removed by the next stop that ends (mode 600) |
| `logs/proxy-daemon-start.log` | each local proxy start | the local proxy's own error output of its last start; removed by `sync uninstall`, which leaves one it cannot remove with a warning in the log (mode 600) |
| `logs/analytics-sync.launchd.log` | macOS only | launchd's own stdout/stderr |
| `analytics-sync-bootstrap.json` | `sync bootstrap` (team leads only) | saved wizard answers: chosen targets, the webhook URL and the git repository, branch and path (mode 600) |
| `background-destination.json` | `sync install`, `proxy connect` | where the background proxy sends: the local folder, or a CodeMie project |
| `analytics/sessions/` | the local proxy, `sync run` | the stored sessions as OTLP JSON lines; never cleaned |
| `analytics/spool/` | the local proxy | sessions not finished yet; removed by `sync uninstall` and when a project replaces the local folder |
| `analytics/excluded/` | a client's hook | one empty file per session the developer's filters left out; removed by `sync uninstall` |
| `installation-id` | the CLI, once | the machine's id the delivered names are hashed from |
| `analytics-local-notice.txt` | a scheduled run | the line the next `codemie` command prints once |

Commands and every option: [COMMANDS.md](COMMANDS.md#team-lead-setup-analytics-sync-bootstrap).
Delivery contract and per-platform scheduler detail:
[ANALYTICS-REPORT.md](ANALYTICS-REPORT.md#scheduled-delivery-analytics-sync).

## Moving from the standalone collector

`sync` replaces the standalone analytics collector. It uses the same job names, the same state
files and the same message shape, so the move is one command:

- **Developers:** run the install command your team lead sends. Install unregisters the
  collector's job, keeps its last-sent marker, and registers the CLI's job, so the next run
  neither re-sends nor leaves a gap. Then delete the collector's folder,
  `~/.codemie/codemie-onboarding`.
- **Team leads:** your existing Power Automate flow keeps working. Run
  `codemie analytics sync bootstrap`, answer **yes** to "flow already imported?", paste the
  flow's trigger URL, and share the new install command. The collector's saved answers
  (`~/.codemie/analytics-setup.json`) aren't reused; delete that file when done.
- **Windows figures change.** The collector included external sessions on Windows by default;
  `sync` doesn't. A Windows developer's report now holds only CodeMie's sessions, comparable
  with macOS and Linux. A team that wants the old behaviour passes `--include-external windows`.
- **External clients** no longer need a collector archive: everyone installs through the CLI.
