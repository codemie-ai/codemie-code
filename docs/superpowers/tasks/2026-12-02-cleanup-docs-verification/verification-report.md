# Verification report — slice 3c (cleanup-docs-verification), Task 8

Date 2026-12-03, branch `feat/analytics-proxy-approach` at `38300e30d` (tasks 1-7 committed), built with `npm run build`.
Every result below is either **shown** (the command and what it printed) or **not verified** (the reason and the exact
commands to run later). No signed-in scenario was run: no stored login was copied, no browser sign-in was started and
no analytics reached a CodeMie environment (spec section 4, Decisions "Run no signed-in scenario").

`$V` = `/private/tmp/claude-501/-Users-Nikita-Levyankov-repos-codemie-ai-codemie-code/39ecd821-359d-4a95-9ba0-a34610180f47/scratchpad/verify`
(raw logs: `$V/logs/`). `<repo>` = `/Users/Nikita_Levyankov/repos/codemie-ai/codemie-code`.

## 1. Isolated-home setup and the wrapper (verbatim)

The `env -i` form of slice 3a's `ac13-gaps.local.md`, extended with the home name as the first argument. `HOME`,
`CODEMIE_HOME` and `CLAUDE_CONFIG_DIR` are all inside `$V/<home>`; nothing else is inherited.

`$V/run.sh`:

```bash
#!/bin/bash
# Slice 3c verification wrapper. Usage: run.sh <home-name> <command...>
# env -i: nothing is inherited except what is listed. HOME, CODEMIE_HOME and CLAUDE_CONFIG_DIR are all under $V/<home-name>.
V=/private/tmp/claude-501/-Users-Nikita-Levyankov-repos-codemie-ai-codemie-code/39ecd821-359d-4a95-9ba0-a34610180f47/scratchpad/verify
H="$V/$1"; shift
[ -d "$H/home" ] || { echo "run.sh: no isolated home $H/home" >&2; exit 97; }
exec env -i HOME="$H/home" CLAUDE_CONFIG_DIR="$H/home/.claude" CODEMIE_HOME="$H/home/.codemie" \
  USER="$USER" LOGNAME="$USER" TMPDIR="$V/tmp" LANG=en_US.UTF-8 TERM=dumb \
  PATH="$V/bin:/Users/Nikita_Levyankov/.local/bin:/Users/Nikita_Levyankov/.nvm/versions/node/v24.22.0/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
  CODEMIE_AUTO_UPDATE=false ${EXTRA_ENV} "$@"
```

`$V/bin/launchctl` (first on `PATH`; the real `launchctl` is never called):

```bash
#!/bin/bash
# Fake launchctl: never calls the real launchd. Logs every call and keeps a fake registry under $V/fake-launchd.
D=/private/tmp/claude-501/-Users-Nikita-Levyankov-repos-codemie-ai-codemie-code/39ecd821-359d-4a95-9ba0-a34610180f47/scratchpad/verify/fake-launchd
mkdir -p "$D/booted-out"
echo "$(date +%H:%M:%S) launchctl $*" >> "$D/calls.log"
case "$1" in
  print) l="${2##*/}"; if [ -f "$D/$l" ]; then echo "$2 = { state = not running }"; exit 0; else echo "Could not find service \"$l\"" >&2; exit 113; fi;;
  bootstrap) l="$(basename "$3" .plist)"; cp "$3" "$D/$l"; exit 0;;
  bootout) l="${2##*/}"; if [ -f "$D/$l" ]; then mv "$D/$l" "$D/booted-out/$l.$(date +%s%N)"; exit 0; else echo "Boot-out failed: 3: No such process" >&2; exit 3; fi;;
  *) exit 0;;
esac
```

`$V/bin/codemie` (so hooks and commands that call `codemie` run the branch build; nothing installed globally, no `npm link`):

```bash
#!/bin/bash
exec /Users/Nikita_Levyankov/.nvm/versions/node/v24.22.0/bin/node /Users/Nikita_Levyankov/repos/codemie-ai/codemie-code/bin/codemie.js "$@"
```

Check inside the wrapper: `HOME`, `CODEMIE_HOME`, `CLAUDE_CONFIG_DIR` and node's `os.homedir()` all printed paths under
`$V/h-sso/home`; `command -v launchctl codemie` resolved to `$V/bin/...`.

Homes (each started empty except the files named; no `credentials/*.enc`, no keychain item, no `.claude.json` copied):

| Home | `codemie-cli.config.json` | Used for |
|---|---|---|
| `h-sso` | one profile `v-sso`: provider `ai-run-sso`, `codeMieUrl` `http://127.0.0.1:48999`, `baseUrl` `http://127.0.0.1:48999/code-assistant-api` — a closed loopback port, not a CodeMie environment | precondition, cases 1 and 2, rules |
| `h-disc` | same as `h-sso`, plus a seeded VS Code settings file (below) | deprecated form 3 |
| `h-local` | one profile `v-litellm`: provider `litellm`, `baseUrl` `http://127.0.0.1:48920` (a local mock), fake key; `proxy-connection.json` `{"profile":"v-litellm","port":48911}` (the port a connect leaves behind, as in slice 3a) | case 3 |
| `h-flags` | as `h-sso` | `--help` walks for AC9 |

Ports: 48911 (local daemon), 48912 (`proxy start` attempt), 48920/48921 (mock Anthropic endpoint, the second holds a
prompt containing `SLOWAC13` for 40 s; `$V/mock-llm.mjs`), 48999 (closed SSO address). All five were checked free before
use and have no listener after cleanup. The default port 4001 was never used.

## 2. User's proxy daemons, before the first leg and after the last

`ps -axo pid,command | grep "[p]roxy-daemon.js"` plus `lsof -a -p <pid> -iTCP -sTCP:LISTEN` (read-only):

| pid | listen | before (08:57:49) | after (09:50:26) |
|---|---|---|---|
| 6033 | 127.0.0.1:54611 | yes | yes |
| 6321 | 127.0.0.1:54662 | yes | yes |
| 52930 | 127.0.0.1:60708 | yes | yes |
| 54962 | 127.0.0.1:60654 | yes | yes |
| 56944 | 127.0.0.1:60679 | yes | yes |
| 60004 | 127.0.0.1:60851 | yes | yes |
| 70573 | 127.0.0.1:61002 | yes | yes |

`diff` of the two listings: identical. No user daemon was stopped, restarted or signalled.

## 3. Precondition: no login for the profile's address (run before any leg)

The credential store reads the keychain (service `codemie-code`, account = the URL's storage key) before any file
under `CODEMIE_HOME`. The keys of the profile's address were derived with the build's own function, then probed for
EXISTENCE only (no `-w`/`-g`; no secret printed). A probe without `-a` was not run: it would match the user's own login
for a different address and says nothing about this one.

```
$ run.sh h-sso node -e <deriveUrlStorageKey / deriveLegacyUrlStorageKey of the two URLs>
http://127.0.0.1:48999 key=sso-80eefb4d…223be legacy=sso-80eefb4d…223be
http://127.0.0.1:48999/code-assistant-api key=sso-80eefb4d…223be legacy=sso-e2b02521…fae08

$ run.sh h-sso security find-generic-password -s codemie-code -a sso-80eefb4d…223be >/dev/null; echo EXIT=$?
security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.
EXIT=44
$ run.sh h-sso security find-generic-password -s codemie-code -a sso-e2b02521…fae08 >/dev/null; echo EXIT=$?
security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.
EXIT=44
$ run.sh h-sso security find-generic-password -s codemie-code -a jwt-sso-80eefb4d…223be >/dev/null; echo EXIT=$?
security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.
EXIT=44
$ ls $CODEMIE_HOME/credentials
ls: …/verify/h-sso/home/.codemie/credentials: No such file or directory

$ cd h-sso/work/proj; run.sh h-sso codemie proxy analytics resend </dev/null; echo EXIT=$?
(first run in a fresh home: "Running 12 migration(s)…", 2 applied, the rest skipped)
✗ Sign in to CodeMie first (codemie profile login): the consent is tied to your account and backend.
EXIT=1
```

Result: no login is found for the profile's address, so the signed-out legs below ran. (The keys are SHA-256 storage
keys of the URL, shortened here because the secrets scanner flags 64-hex strings; the full keys and the exact probe
commands are in `$V/logs/pre-keys.txt` and `$V/logs/precondition.txt`.)

## 4. Build and gates (AC10)

| Gate | Command | Result |
|---|---|---|
| build | `npm --prefix <repo> run build` | EXIT=0 (`omp extension bundled successfully!`); `git status` afterwards shows no tracked change (`dist/` is not committed) |
| typecheck | `npm --prefix <repo> run typecheck` (`tsc --noEmit`) | EXIT=0 |
| lint | `npm --prefix <repo> run lint` (`eslint … --max-warnings=0`) | EXIT=0 |
| unit suite | `npx vitest run --project unit --maxWorkers=4 > TD/test.local.log 2>&1; echo "EXIT=$?"; tail -25 TD/test.local.log` (repo root) | EXIT=0 — `Test Files 772 passed (772)`, `Tests 14794 passed \| 13 skipped (14807)`, 163.6 s |
| openwiki | `git diff --name-only main...HEAD -- openwiki` | empty (0 lines) |

## 5. Case 1 — CodeMie inference (SSO launch reports to its own session proxy)

### Shown (signed out, `h-sso`)

| Command (`cd h-sso/work/proj; run.sh h-sso codemie …  </dev/null`) | EXIT | Output |
|---|---|---|
| `proxy analytics status` | 0 | `Claude:` / `Hooks: not installed` / `Not connected — run: codemie proxy connect --claude-otlp` / `Scope: not set up` / `Collection: enabled` / `Excluded: none` / `Consented folders: none` / `CodeMie-inference agent sessions are always reported to the project that pays; this setting applies to other sessions.` / `Delivery health — run: codemie proxy doctor`; stderr empty |
| `proxy status` | 0 | `Status: stopped` |
| `proxy doctor` | 0 | `○ Proxy is not running` … `○ Sign-in not checked: the proxy is not running` … `○ Nothing to deliver: no analytics connector is connected` … `0 warnings, 0 errors` |

### Not verified

An SSO launch with no stored login starts a browser sign-in by itself (`sso.auth-gate.ts:174` and
`sso-session-expiry.plugin.ts:243` call `startDetachedSsoLogin`, which spawns `bin/sso-login.js` and opens a browser at
the profile's address, a loopback one included). A browser sign-in is not allowed in this run, so no `codemie-claude`
or `codemie-copilot` launch on an SSO profile was started, and none of the scenarios below ran.

- **S1 AC2** (other-profile / other-login case). Reason: needs a stored login, and the other-profile case needs a second
  login or environment (slice 1 had one login and one environment; its `task-11-report.md` records the result, not
  commands). Commands to run later: in a home
  with `codemie-cli.config.json` and a login, `run.sh <home> node <repo>/bin/codemie.js proxy start --profile <other>
  --port <free port>`, then `run.sh <home> node <repo>/bin/codemie-claude.js --profile <launch-profile> --task "say ok"`;
  check that the hooks are stamped with the launch profile's project and that the session proxy delivers to it; end
  with `run.sh <home> node <repo>/bin/codemie.js proxy stop`. Repeat with the other profile on a different login or
  environment.
- **S1 AC3** (real `codemie-copilot`). Reason: the Copilot CLI is not installed (`which copilot` finds nothing) and needs
  a stored login. Command (slice 3a gaps Q2 form): `$S/run.sh node /Users/Nikita_Levyankov/repos/codemie-ai/codemie-code/bin/codemie-copilot.js --profile ac13-sso`
  on a session shorter than six minutes, on a never-connected home and on a connected one; check the final usage summary
  reaches the profile's project.
- **S1 AC7** (held session sent after sign-in). Reason: starts a browser by itself; the ">24 h <90 d" leg needs elapsed
  time. Commands (slice 1 `task-11-report.md:35-41`, verbatim):
  1. Run one `codemie-claude --profile default --task "say ok"` on a home whose SSO login has expired, and do not sign in.
  2. Check that the session's `.status` is held while another home's sessions keep sending.
  3. Sign in with `codemie profile login`, launch once more, and check that the held session goes to epm-cdme-cp.
- **S3a Q1** (SSO `codemie-claude` on a local machine). Commands (verbatim, `ac13-gaps.local.md`):

  ```
  cd $S/work/proj && $S/run.sh node /Users/Nikita_Levyankov/repos/codemie-ai/codemie-code/bin/codemie.js setup          # choose CodeMie SSO, name the profile ac13-sso
  $S/run.sh node /Users/Nikita_Levyankov/repos/codemie-ai/codemie-code/bin/codemie.js profile login
  $S/run.sh node /Users/Nikita_Levyankov/repos/codemie-ai/codemie-code/bin/codemie-claude.js --profile ac13-sso --task "Reply with ok"
  ```

  Then check that the session id appears in neither `$S/home/.codemie/analytics/sessions/` nor
  `$S/home/.codemie/analytics/spool/`, and that the session proxy reported it to the profile's project.
- **S3a Q2** (SSO `codemie-copilot`, AC3 Copilot with no session proxy). Command (verbatim):
  `$S/run.sh node /Users/Nikita_Levyankov/repos/codemie-ai/codemie-code/bin/codemie-copilot.js --profile ac13-sso`
  (after installing and signing in the Copilot CLI, and after Q1).
- **S2 gap 2** (a session-proxy session of the same project held at the moment of the consent "no"). Reason: needs a
  `codemie claude` SSO launch held open at that moment. No command in the gaps file; commands to run: in a signed-in
  isolated home, `run.sh <home> codemie proxy connect --claude-otlp --yes --profile <p>`, then start
  `run.sh <home> node <repo>/bin/codemie-claude.js --profile <p>` (interactive, held open), and while it runs answer
  "no" with `run.sh <home> codemie proxy analytics consent revoke`; check that the session-proxy session is not held and
  that another project's background sessions are untouched.

## 6. Case 2 — no CodeMie inference (background daemon, destination stored at `proxy connect`)

### Shown (signed out, `h-sso`; files listed before and after each command)

Files before: `.codemie/.last-update-check`, `.codemie/codemie-cli.config.json`, `.codemie/migrations.json`.

| Command (`run.sh h-sso codemie …  </dev/null`) | EXIT | stdout | stderr |
|---|---|---|---|
| `proxy connect --claude-otlp --yes` | 1 | `Using profile: v-sso` | `Deprecated: codemie proxy connect --yes without --profile — use codemie proxy connect --yes --profile <name> instead (removal on 2026-12-31)` then `⚠️  CodeMie profile "v-sso" has no project of its own; …` then `✗ No active CodeMie session for profile 'v-sso'.` / `Sign in first — run: codemie profile login` |
| `proxy connect --claude-otlp --profile v-sso --yes` | 1 | `Using profile: v-sso` | the same refusal, **no** `Deprecated:` line |
| `proxy connect --claude-otlp` (no TTY, no `--yes`) | 1 | — | `✗ Claude Code analytics requires confirmation, but no interactive terminal is available — run: codemie proxy connect --claude-otlp --yes` |
| `proxy start --profile v-sso --port 48912` | 1 | — | `✗ No active CodeMie session for profile 'v-sso'.` / `Sign in first — run: codemie profile login` (no daemon; port 48912 has no listener) |
| `proxy status` | 0 | `Status: stopped` | — |

After all five: no `background-destination.json`, no `proxy-connection.json`, no `proxy-daemon.json`, no
`.claude/settings.json`. The only new files are `.claude/.claude.json` and one backup of it in the isolated
`CLAUDE_CONFIG_DIR` (written by Claude Code itself when connect probes it; see Observations).

### Not verified (need a stored login; verbatim from `ac19-gaps.local.md` and `ac13-gaps.local.md`)

The 3b gaps use this setup (verbatim):

```
export T=$(mktemp -d); mkdir -p $T/bin $T/.claude
printf '#!/bin/bash\necho "launchctl $*" >> %s/launchctl.log\n' "$T" > $T/bin/launchctl; chmod +x $T/bin/launchctl
alias cm='HOME=$T CODEMIE_HOME=$T/.codemie CLAUDE_CONFIG_DIR=$T/.claude PATH=$T/bin:$PATH node <repo>/bin/codemie.js'
```

- **S3b G1** (AC1 with a running daemon and a real background session). Commands: `cm proxy connect --claude-otlp --yes`;
  run one `claude` session in a non-consented folder with `CLAUDE_CONFIG_DIR=$T/.claude`; then
  `cm proxy analytics status`, `cm proxy analytics status --json | jq .sessions`, `cm proxy doctor`, `cm proxy status`;
  then `cm proxy stop` (only the isolated daemon: check its pid file is under `$T`) and
  `cm proxy analytics status --json | jq .sessions` again.
- **S3b G2** (AC2 through a real accepted batch). Commands: after G1, let the daemon forward (or
  `cm proxy analytics resend --yes` for a consent-held session), wait one pass, `cm proxy analytics status` → note
  `last delivery <time>`; end the Claude session (`/exit`), wait for the sweep's status write, re-run status.
- **S3b G3** (AC12 `connect --claude-otlp` deprecation notice). Commands:
  `mkdir -p "$T/Library/Application Support/Claude-3p" "$T/Library/Application Support/Code/User"`;
  `cm proxy connect --claude-otlp --yes 2>err.txt >out.txt`; inspect both. Then `cm proxy disconnect --claude-otlp`
  (unattended) and `--yes` to check the listed-apps prompt rule.
- **S3a Q3** (AC7 confirmed connect, a session held open across a confirmed connect, the AC15 home's real connect step).
  Command (verbatim): `$S/run.sh codemie proxy connect --claude-otlp --yes --profile ac13-sso` — run it while a held-open
  plain `claude -p "SLOWAC13 ..."` session is in flight; then `$S/run.sh codemie analytics sync run`. Check: the part
  before the connect is delivered, and the events after it follow the project's rules.
- **S3a Q4** (AC17). Command (verbatim): `$S/run.sh codemie proxy connect --vscode --yes --profile ac13-sso`; then check
  `$S/home/.claude/settings.json` for no `codemie hook` entry and no CodeMie `OTEL_EXPORTER_OTLP_*` value.
- **S2 gap 1** (a governed personal+subscription session that also completes a model turn). Reason: needs the user's own
  Claude Code login in the isolated `CLAUDE_CONFIG_DIR`, which must not be copied. No command in the gaps file; to run
  later: sign Claude Code in inside the isolated dir (`CLAUDE_CONFIG_DIR=<home>/.claude claude /login`), connect with
  `run.sh <home> codemie proxy connect --claude-otlp --yes --profile <p>`, run one `claude -p "say ok"` in a consented
  folder, then `run.sh <home> codemie proxy analytics status`.
- **S2 gap 4** (AC1 sub-claims: profile edited to another environment, re-login as another account, deleted profile with
  the daemon stopped). Reason: needs a second login or environment. No command in the gaps file; to run later, after a
  connect in a signed-in isolated home: edit the profile's `codeMieUrl` and run
  `run.sh <home> codemie proxy analytics status`; `run.sh <home> codemie profile login` as another account and run
  status again; `run.sh <home> codemie proxy stop`, `run.sh <home> codemie profile delete <p>`, status again. Each time
  check that the stored destination (`background-destination.json`) still decides project, environment and owner.
- **S2 gap 3** (slice 2 AC6 step 1: the consent question answered "no" at the first connect, interactively). Not
  verified. Reason: the question comes after the credential check, which refuses signed out (the table above), and
  slice 2's own run recorded a yes there because its expect driver's down-arrow did not reach the prompt; the
  after-no behaviour was shown in slice 2 on a "no" stored by `consent revoke`. No command in the gaps file; to run
  later, in a signed-in isolated home with no answer stored, in a terminal:
  `run.sh <home> codemie proxy connect --claude-otlp --profile <p>`, choose Decline at
  `Include analytics from personal Claude subscriptions …`, then `run.sh <home> codemie proxy analytics consent list`
  (expect a "no" for the project) and the same connect again (expect no question and the line saying these
  sessions are not reported).
- **S2 gap 5** (`proxy start --profile <p>` while the daemon runs). Not verified here. Reason: it needs a running
  daemon on an SSO profile, and `proxy start` refuses signed out (the table above). Slice 2 saw the released guard
  refuse it with "A proxy is already running with different settings" and showed the leg as stop + start and as
  restart. Commands to run later, in a signed-in isolated home after a connect:
  `run.sh <home> codemie proxy start --profile <other> --port <the daemon's port>` (expect the refusal and the
  daemon unchanged), then `run.sh <home> codemie proxy stop`, `run.sh <home> codemie proxy start --profile <other>
  --port <free port>`, `run.sh <home> codemie proxy restart --profile <other>`, and after each
  `run.sh <home> codemie proxy status` (expect the `Analytics project` line of the stored destination, not the
  profile's).
- **S2 gap 6** (the real `~/.claude/settings.json` modification time across the run). Not verified: this run
  recorded no modification time of the real file before its first leg, so "unchanged" cannot be shown afterwards.
  What is shown is section 11: every command's `HOME`, `CODEMIE_HOME` and `CLAUDE_CONFIG_DIR` were under `$V`. In
  slice 2 the time did change during the run, at moments when no command of that run was executing, and the file
  held neither the run's port nor a path of its home (another process on the machine rewrites it). Commands to run
  around a later verification: `stat -f '%m %N' ~/.claude/settings.json` before the first leg and after the last;
  if the time differs, `grep -c -e '<the run's port>' -e '<the isolated home>' ~/.claude/settings.json` (expect 0).

## 7. Case 3 — local folder (`h-local`, non-SSO profile, local git remote)

All commands run in `h-local/work/proj` through `run.sh h-local`. Delivery target: the bare repository
`$V/h-local/remote.git`, branch `main` (seeded with one commit by git plumbing). Git identity
`verify-dev@example.test` in the isolated `~/.gitconfig`.

### Shown

1. **Install (local mode on).**
   `codemie analytics sync install --git-repo file://$V/h-local/remote.git --git-branch main --include-external always --task-name com.example.verify3c-throwaway`
   → EXIT=0: `Analytics sync installed.` … `Mode: local — delivers the OTLP files of $V/h-local/home/.codemie/analytics/sessions beside the JSON report` /
   `Clients set up: Claude Code` / `Not installed: Copilot CLI, Copilot Chat` /
   `Local analytics mode turned on: sessions are now gathered into the local folder; earlier versions installed the report job only on a machine with a CodeMie CLI profile. To go back, run \`codemie analytics sync uninstall\`.`
   Daemon state: `pid 76513, port 48911, mode local, profile ""` (started 09:18:04). Fake `launchctl` log shows
   `bootout gui/501/com.epam.codemie.analytics-sync` (the default label, see F1 below) before the bootstrap of the
   throwaway label.
2. **Launcher session gathered.** `EXTRA_ENV='CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1' run.sh h-local node <repo>/bin/codemie-claude.js --task "Reply with the single word ok" </dev/null`
   → EXIT=0, printed `ok` (mock logged one `POST /v1/messages?beta=true`). Session `dc557a60-…` in the local spool:
   10 hook lines plus `otel_logs`, `otel_metrics`, `otel_traces`; `.status` has `endedAt`. Daemon pid unchanged.
   `codemie analytics sync status` printed `dc557a60-67ca-4029-9f33-ab9176adddc1 · local folder, not moved yet`.
3. **AC3 through the 15-minute sweep (S3a).** One blocking wait (`until ls …/analytics/sessions/dc557a60*.hooks.jsonl; do sleep 5; done`)
   from 09:19:03: the files appeared at **09:48:06** (`dc557a60….{hooks,otel_logs,otel_metrics,otel_traces}.jsonl`), the
   spool kept only `epoch.json`, the daemon was still pid 76513. No connect or other move ran in between. Timing: the
   sweep runs at start and every 15 min (09:18:04, 09:33:05, 09:48:06); a session is moved once 15 min have passed since
   its end (`OTLP_ENDED_SESSION_GRACE_MINUTES`), and the session ended at 09:18:41, so the 09:33 sweep was 36 s early and
   the 09:48 one moved it.
   Then `codemie analytics sync run` → `ok sent 2 files 9142 target=git`, EXIT=0; commit
   `analytics sync: verify-dev-example-test (2 files)` with `…-55f35da6-2026-12-03.otlp.jsonl.gz` mentioning `dc557a60` 79
   times, 10 distinct hook records.
4. **CR-028 order and a session open across a failed `--yes` connect.** Plain
   `claude -p "SLOWAC13 reply with ok"` (`ANTHROPIC_BASE_URL=http://127.0.0.1:48921`, fake key) started 09:48:44;
   session `edeb6030-…` had 3 hook lines in the spool. At 09:48:53:
   `codemie proxy connect --claude-otlp --yes </dev/null` → EXIT=1, stdout
   `Nothing was connected: this machine stays in the local analytics mode.`, stderr
   `✗ Profile "v-litellm" cannot be used for CodeMie proxy because it is not SSO-backed.` (+ hints). No
   `Local analytics folder replaced by the project connection.` line (Task 4's CR-028 fix: it now prints only after a
   connect that wired a client; the older 3a text showed it first). Folder: `edeb6030….hooks.jsonl` 3 lines; spool
   emptied; daemon 76513 stopped by the leave; `analytics-sync.json` still `local: true`. The session ended at 09:49:28
   (`ok`); its later hooks started a new local daemon (pid 22503, port 48911, mode local) and 7 lines went to the spool.
5. **F3 text (`connect --vscode --yes` on a local machine).** `codemie analytics sync run` first (→ `ok sent 2 files 13618 target=git`,
   commit `b5a6df3`, holding B's first 3 records). Then at 09:49:36:
   `codemie proxy connect --vscode --yes </dev/null` → EXIT=1, stdout
   `Note: --yes has no effect without an analytics connector target (--claude-otlp / --copilot-otlp).` /
   `Nothing was connected: this machine stays in the local analytics mode.`, stderr
   `✗ VS Code proxy needs an SSO-backed CodeMie profile.` / `Current active profile: "v-litellm" (provider: litellm)` /
   `No SSO-backed CodeMie profiles were found.` / `Set up a profile — run: codemie setup`. The contradictory early
   "replaced" line of F3 is gone. The leave moved B's remaining 7 records: the folder file now has 10 lines (appended to
   the same file); daemon 22503 stopped.
6. **F5 (duplicate delivery of a cut session's first part).** `codemie analytics sync run` → `ok sent 2 files 16137 target=git`,
   commit `d0c81b5`. The delivered day file is one path rewritten each run. Counting B's hook records by their
   `codemie.line_id` (`$V/logs/f5-dup-check.txt`): commit `b5a6df3` 3 total / 3 distinct; commit `d0c81b5` 10 total /
   10 distinct; each of the first 3 records occurs exactly once in each version; session A: 10 / 10 in both. Result: in
   the repository the cut session's first part is not delivered twice. A consumer that reads every commit's version of
   the file (not only the latest) sees the first part in both versions, with the same `codemie.line_id`.
7. **Status lines at the end.** `codemie analytics sync status` → `edeb6030-… · local folder, moved 2026-12-03T07:49:37.124Z`,
   `dc557a60-… · local folder, moved 2026-12-03T07:48:06.168Z`, `Last successful push: 2026-12-03T07:49:37.703Z`.
8. **F4 (help text).** `codemie analytics sync install --help` still prints
   `Developer: register the daily delivery job on this machine; on a machine with no CLI profile also turn on the local analytics mode (the local proxy and the hooks of Claude Code, Copilot CLI and Copilot Chat)`.
   This run installed local mode on a home WITH a CLI profile (step 1), so the sentence is stale (see Observations).
9. **Cleanup.** `codemie proxy stop` → `Proxy is not running.` (both daemons of this home had already been stopped by
   the product's own leave); `codemie analytics sync uninstall` → `The OS job com.example.verify3c-throwaway was removed.`;
   the fake `launchctl` logged `bootout gui/501/com.example.verify3c-throwaway` only.

### Not verified

- **S3a "other launchers"** (AC3: launchers the local folder does not gather today — Codex, Gemini — run and stay
  ungathered). Listed as not verified by the plan. The gaps file gives no command ("not run, for lack of time. Those CLIs
  were not installed in the temp home."). To run later in a local-mode home such as `h-local`:
  `run.sh h-local node <repo>/bin/codemie-codex.js --task "Reply with ok"` and
  `run.sh h-local node <repo>/bin/codemie-gemini.js --task "Reply with ok"` (with `codex` / `gemini` on the wrapper's
  `PATH`), then check that no file of those sessions appears in `$CODEMIE_HOME/analytics/spool/` or
  `$CODEMIE_HOME/analytics/sessions/`.
- **S3a Q2** (Copilot in the local folder): see case 1.

## 8. Rules for cases 1 and 2 (consent, resend, disconnect, deprecations)

### Shown

| Command | Home | EXIT | Output |
|---|---|---|---|
| `proxy analytics consent grant --yes` | h-sso | 1 | `✗ No background destination is saved, so there is no project to answer for. Nothing was changed.` / `Save one — run: codemie proxy connect` |
| `proxy analytics consent list` | h-sso | 1 | `✗ Sign in to CodeMie first (codemie profile login): the consent is tied to your account and backend.` |
| `proxy analytics consent revoke` | h-sso | 1 | the same sign-in refusal |
| `proxy analytics resend --yes` | h-sso | 1 | the same sign-in refusal |
| `proxy disconnect --claude-otlp` (nothing connected) | h-sso | 0 | `Claude Desktop: nothing to disconnect (Claude Desktop config not found).` / `Claude Code OTLP: nothing to disconnect (no Claude Code settings file found).`; stderr empty |

**Deprecated form 3 (unattended `disconnect --claude-otlp` without `--yes`), seeded.** In `h-disc`,
`$HOME/Library/Application Support/Code/User/settings.json` was seeded with a CodeMie route:

```
{
  "claudeCode.disableLoginPrompt": true,
  "claudeCode.environmentVariables": [
    { "name": "ANTHROPIC_BASE_URL", "value": "http://127.0.0.1:48911" },
    { "name": "ANTHROPIC_AUTH_TOKEN", "value": "codemie-proxy" }
  ]
}
```

- `run.sh h-disc codemie proxy disconnect --claude-otlp </dev/null` → EXIT=0; stdout
  `This removes the CodeMie proxy route from:` / `  - VS Code Claude Code extension` / `✓ VS Code Claude Code disconnected (…/h-disc/home/Library/Application Support/Code/User/settings.json)` / …;
  **stderr**: `Deprecated: codemie proxy disconnect --claude-otlp without --yes in a non-interactive run — use codemie proxy disconnect --claude-otlp --yes instead (removal on 2026-12-31)`.
  The settings file is `{}` afterwards (removed as in 0.17.5).
- Re-seeded, `run.sh h-disc codemie proxy disconnect --claude-otlp --yes </dev/null` → EXIT=0, same stdout, stderr empty.

### Not verified

- **S3b G4** (AC14, deprecated form 2: unattended `resend` without `--yes`). Reason: `resend` refuses at
  `requireIdentity()` ("Sign in to CodeMie first", shown in section 3) before it reaches the question, so the notice
  cannot be reached signed out. Commands (verbatim, `ac19-gaps.local.md`): after sign-in, produce a consent-held session
  (G1 in a folder without consent), `cm proxy analytics consent grant` for it, then
  `cm proxy analytics resend </dev/null >out.txt 2>err.txt` (no `--yes`, no TTY). Expected: stdout
  `✓ Released N session(s)...`, the `Deprecated:` notice naming `codemie proxy analytics resend --yes` on stderr only.
  Unit evidence (not a real session): `analytics-resend-command.test.ts` "unattended without --yes: prints the header,
  releases as before and writes the deprecation notice to stderr" passes in the suite of section 4.
- **S3b G3** (deprecated form 4: `connect --claude-otlp` routing Claude Desktop and the VS Code extension). Reason: the
  notice prints after the credential check (`connect-orchestrator.ts:1291-1294`, after `verifySsoCredentials` at :1235),
  which refuses signed out (section 6). Commands: see G3 in section 6. Unit evidence: `connect-orchestrator.test.ts`
  "the --claude-otlp app-routing deprecation notice › routing Desktop and the extension prints one Deprecated line naming
  both flags" passes.

## 9. AC9 — v0.17.5 flags and the four deprecated forms

**Every v0.17.5 command and flag still parses.** `$V/helptree.mjs` walks `<bin> [cmd…] --help` recursively and lists
each command's flags. It was run in `h-flags` through the wrapper against the v0.17.5 build
(`scratchpad/ac13/v0175`, files identical to tag `v0.17.5`: `src/cli/commands/proxy/index.ts` and `CHANGELOG.md` shasums
match `git show v0.17.5:…`) and against the branch build:

```
$ run.sh h-flags node $V/helptree.mjs <v0175>/bin/codemie.js > help-v0175.tsv     # EXIT=0
$ run.sh h-flags node $V/helptree.mjs <repo>/bin/codemie.js > help-branch.tsv     # EXIT=0
v0.17.5 commands: 188 flags: 823
branch commands: 188 flags: 826
v0.17.5 commands not in branch help: []
v0.17.5 flags not in branch help: []
added in branch: ["hook --source","proxy analytics resend --yes","proxy disconnect --yes"]
```

Commands that also ran end to end in this report: `proxy connect` (`--claude-otlp`, `--vscode`, `--profile`, `--yes`),
`proxy disconnect --claude-otlp`, `proxy start --profile --port`, `proxy stop`, `proxy status`, `proxy doctor`,
`proxy analytics status|resend|consent grant|list|revoke`, `analytics sync install|run|status|uninstall`,
`codemie-claude --task`.

**The four deprecated forms** (registry strings; removal 2026-12-31):

| Form | Result |
|---|---|
| `codemie proxy connect --yes without --profile` | **shown** (section 6): runs, notice on stderr, absent with `--profile` |
| `codemie proxy analytics resend without --yes in a non-interactive run` | **not verified** on a real session (G4, section 8); unit test passes |
| `codemie proxy disconnect --claude-otlp without --yes in a non-interactive run` | **shown** (section 8): runs and removes the route as before, notice on stderr only, absent with `--yes` |
| `codemie proxy connect --claude-otlp routing Claude Desktop and the VS Code extension` | **not verified** on a real session (G3, section 8); unit test passes |

## 10. Observations, not changed

No source, test or doc file was changed by this task. The review of this slice (CR-007) later corrected the two help
texts below (first and third item) and listed F1 in `follow-ups.md`; CR-002 corrected the docs sentence of the second.

- From Task 6: the `proxy connect --include-personal-subscriptions` help text (`src/cli/commands/proxy/index.ts:402`)
  still says "for this repository (--scope project) or any repository (--scope user)", which contradicts the
  per-project consent model.
- From Task 6: `docs/ANALYTICS-SYNC.md` "Settings that do not load" says Claude Code's hooks then gather nothing; not
  traced at head beyond the CR-020 exception (hooks take the backend path).
- F4 is still present at head: `analytics sync install --help` says "on a machine with no CLI profile also turn on the
  local analytics mode", while step 1 of case 3 turned it on with a CLI profile present.
- F1 is still present at head: `sync install --task-name com.example.verify3c-throwaway` booted out the default label
  `gui/501/com.epam.codemie.analytics-sync` (seen only in the fake `launchctl` log). On a real machine that unloads the
  user's default job, across homes.
- F2 as in 3a: a failed connect on a local machine leaves the local daemon stopped until the next hook (case 3 steps 4
  and 5).
- A finished local-mode session can wait up to about 30 minutes before it is moved (15-minute grace after its end,
  checked by a sweep every 15 minutes): here 29.5 minutes.
- A hand-written profile with `codeMieProject` is rewritten by migration 007 into the workspace config, after which
  connect warns `CodeMie profile "v-sso" has no project of its own; this session uses project "verify-proj" (last saved by
  setup, possibly for another profile)`. Seen only because the test config was written by hand.
- `proxy connect` creates `$CLAUDE_CONFIG_DIR/.claude.json` (and a backup) even when it then refuses at the credential
  check; the file is Claude Code's own and stayed inside the isolated home.

## 11. Safety record

- Every CLI, git-delivery and Claude command ran through `$V/run.sh`; the only commands outside it were read-only
  (`ps`, `lsof`, file listings, `git --git-dir=$V/h-local/remote.git` reads, and the plumbing that seeded that
  scratch repository).
- No credential was copied; no keychain secret was read (existence probes only); no browser sign-in was started; no
  request went to a CodeMie environment (the only SSO address was a closed loopback port; the only model endpoint was
  the local mock).
- Processes started by this task: local daemons 76513 and 22503 (h-local, port 48911; both stopped by the product's own
  leave, `proxy stop` afterwards printed `Proxy is not running.`), mocks 67474 and 67477 (stopped by pid), one
  `claude -p` session (wrapper pid 19202, exited by itself). `proxy stop` was run in every isolated home. No kill by
  process name. Ports 48911, 48912, 48920, 48921, 48999 have no listener at the end.
- The real `~/.claude` and `~/.codemie` were not written by this task (every command's `HOME`, `CODEMIE_HOME` and
  `CLAUDE_CONFIG_DIR` were under `$V`). The isolated homes are kept under `$V`.
