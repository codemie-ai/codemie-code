# Spec — slice 3a: local-folder mode coexists with launchers, setup and a profile

Size M (20). Source: `requirements.local.md` "Slice 3a scope"; target state: proposal case 3, table "What changes on a machine with the local folder".

## Why

Today a machine in local-folder mode (`codemie analytics sync install`, `local: true`) refuses every agent launcher, `codemie setup`, and `proxy connect`, and `sync install` stays out of local mode when a CLI profile exists (`ac/local.ts:92,225`; `ac/resolve.ts:148-186`). The proposal's rule: setting up the local folder must not stop any agent from working. The background proxy still has one destination, a project or the local folder, never both; session proxies run beside it.

## Behaviour

Paths: `ac/` = `src/cli/commands/shared/analytics-collection/`, `px/` = `src/cli/commands/proxy/`.

1. **Launches and setup.** On a local-mode machine every `codemie-<agent>` launcher, `codemie --task` and `codemie setup` run. A CodeMie-inference (SSO) launch reports through its own session proxy to its profile's project (the slice-1 overlay, `ac/resolve.ts:63-71`) and is not written to the local folder. A launch with no session proxy (LiteLLM, Bedrock, personal subscription) follows the background destination: the local folder, under the lead's `--include-external` setting and the developer's folder filters, like plain `claude`. A JWT launch stays unreported (slice 1). Creating a profile changes nothing of the local install. On a local machine no launch starts or replaces a backend daemon: the launcher's pre-spawn refresh (`src/agents/plugins/claude/claude.plugin.ts:705-716`) goes through the collection's launcher, as the hook does.
2. **`analytics sync install`.** A CLI profile no longer decides the mode, on a first install and on a re-install of a local machine. Only a live project connection does: the machine is not local and a client holds a connector `proxy connect` wrote. The install then keeps the project, installs the daily JSON-report job alone, and prints that local-folder mode was not turned on and that `codemie proxy disconnect` followed by the same command turns it on. No prompt. A running daemon with no connector left is not a connection (the local install's daemon step replaces it), nor is a stored destination, consent or connection record. On a local machine the install never reads connectors (its own install wrote them) and re-installs. An install that turns local mode on for a machine with a CLI profile prints one line: it now gathers into the local folder where earlier versions installed the report job only, with `codemie analytics sync uninstall` as the way back. The texts that tell the developer to delete the profile (`ac/resolve.ts:156-182`) go; `resolveUninstallCollection` (`:195`) follows the same border.
3. **`proxy connect`.** On a local-mode machine, every form of connect shows that the project replaces the local folder and asks first. The confirm-replace rules are reused (Confirm/Decline list, one `--yes` line, the non-interactive stop; `px/connect-destination.ts:298-353`), not the function `confirmConnectDestination`, which does not ask when nothing is stored or for non-background targets. The question and the leave are a member of the collection, called where the connect guard is called today (`px/index.ts:371`), before any side effect: the backend collection does nothing; the local one runs, in order:
   a. show the replacement, listing the clients whose local-install entries this connect form does not itself write and will remove, and ask; Decline changes nothing;
   b. under the daemon lock, before the local daemon is replaced: one final move of the whole local spool into the folder, ignoring the grace; then remove the spool and the exclusion marks;
   c. in the same lock hold, clear `local` in the sync settings, before the daemon swap;
   d. the existing connect; every client entry the local install wrote that this form does not write is removed;
   e. a connect that fails after (c) restores `local`.
   A session open at connect is cut where it stands: its part so far goes to the folder, later events follow the project's rules. The daily job stays and reads the analytics folder whatever the mode, so it delivers what the leave moved, with the JSON report. The leave reuses the lock-held part of the uninstall teardown (`ac/local.ts:124-152`) with the move in place of the removal.
4. **One-time switch notice.** After a scheduled run switched an older install to local mode (`ac/local-switch.ts:122`), the next command the developer runs prints once that it happened and what it means. The switch writes a "notice pending" field into the sync settings; the check runs in the root command's pre-action and at the launch seam (`src/cli/launch-agent.ts:13-24`, which stays with this occupant); printing clears the field with a write that keeps every key the file holds, and a failed write is silent. A machine never switched pays one read and no write. Hooks, the scheduled run and machine-readable output never print it. The switch's own conditions do not change: its no-profile check lives in the switch itself, read from the CLI config, and it no longer reads the install's `note` (`ac/local-switch.ts:87-88`).
5. **Still refused.** `proxy disconnect` and `proxy start|restart --profile` on a local machine, with today's message. The launch-only variant of the refusal text is removed.
6. **Unreadable sync settings** on a machine with a local trace (`ac/resolve.ts:75`) no longer block launches or setup; connect, disconnect and start/restart still stop, naming the file.

## Acceptance criteria

- AC1 On a local-mode machine each launcher and `codemie --task` starts its agent with no local-mode refusal.
- AC2 An SSO launch there is reported to its profile's project and does not appear in `analytics/sessions/` or the local spool.
- AC3 A Claude Code or Copilot launch with no session proxy there is captured by the local background proxy and reaches the folder under the `--include-external` setting and folder filters; launchers the local folder does not gather today run and stay ungathered.
- AC4 `codemie setup` runs there; afterwards `local: true`, the local daemon and the job are unchanged.
- AC5 `sync install` on a machine with a profile and no live project connection turns local mode on; run again on a local machine that gained a profile, it succeeds.
- AC6 `sync install` on a machine with a live project connection installs the JSON-report job only, prints the note with the disconnect instruction, asks nothing, and leaves the project connection as it was. After `proxy disconnect`, the same command turns local mode on although the stored destination and consent remain and the proxy is still running.
- AC7 `proxy connect` on a local machine shows the replacement and asks; Decline leaves settings, daemon and clients as they were; `--yes` prints one line; non-interactive without `--yes` stops.
- AC8 After a confirmed connect, every session captured before it is delivered by the next daily job, although `local` is cleared; a session open at the connect is delivered up to the connect.
- AC9 The switch notice appears once, on the first developer-run command after the switch, and never from a hook, the scheduled run or `--json` output.
- AC10 `proxy disconnect` and `proxy start|restart --profile` on a local machine are refused as before.
- AC11 With unreadable sync settings and a local trace, launches and setup run; connect, disconnect and start/restart stop naming the file.
- AC12 The project sent on proxied model requests has the same source as before this slice.
- AC13 Real sessions in an isolated home (own `HOME`, `CLAUDE_CONFIG_DIR`, `CODEMIE_HOME`) show AC2, AC3, AC7 and AC15 (the home: connect, disconnect, `sync install`, then `codemie-claude` on a non-SSO profile); steps needing the user's login are returned as questions.
- AC14 No code path, text or test remains for the launch refusal or the delete-the-profile messages.
- AC15 After a launch with no session proxy on a local machine that holds a connection record and a profile, the daemon state still says `mode: local`.
- AC16 A scheduled run on an older install with a CLI profile and no connection does not switch and writes nothing.
- AC17 After `proxy connect --vscode --yes` on a local machine, plain `claude` has no CodeMie hook entry and no CodeMie OTel endpoint.
- AC18 `sync install` that turns local mode on for a machine with a CLI profile prints one line saying it now gathers into the local folder where earlier versions installed the report job only, with `codemie analytics sync uninstall` as the way back.
- AC19 After a confirmed connect the local spool and the exclusion marks are gone, and a connect that fails after `local` was cleared leaves `local: true`.

## Decisions

- A live project connection keeps the project at `sync install` (JSON-report job only, a note, no prompt) over asking before the local folder replaces it or refusing; question: what a connected machine gets from the lead's install command. Answered by the product-owner stand-in — user
- A live connection, not a stored destination alone, is what counts as "connected" over treating a leftover `background-destination.json` as a border; question: whether disconnect then install works. Answered by the product-owner stand-in — user
- A launch with no session proxy goes to the local folder under the local policy over not being collected; composed from two proposal statements ("one destination for the background proxy", "no launcher session proxy means the background proxy"), the proposal has no direct line. Answered by the product-owner stand-in — user
- "Live" means the machine is not local and a client holds a connect-written connector, over a running daemon with an upstream or the connection record; question: disconnect leaves the daemon running, and the local install writes the same entries.
- Any connect-written connector counts for "live", the inference-only ones included, over background connectors alone; question: the local install's daemon step would otherwise replace a daemon a `--vscode` connect still uses.
- The local collection's guard is narrowed to the names still refused over mode checks at call sites; question: where the difference lives (`ac/types.ts:77` convention).
- The unattended one-time switch keeps its own no-profile condition, in the switch itself, over following the relaxed install rule or keeping a profile branch in the install resolver; question: whether a scheduled job may start gathering on a profile machine.
- The switch notice prints once on the next interactive command over repeating until acknowledged; question: how often.
- "Once" is a sync-settings field the switch sets and the print clears over deriving it from `localSwitchTried` and `localJob`; question: those marks change at the next `sync install`.
- Every form of connect on a local machine asks, the `--vscode`, `--codex-desktop` and `--omp` only forms included, over asking for background connectors alone; question: one daemon cannot be local and run on a backend.
- Connect reuses the confirm-replace rules, not `confirmConnectDestination`, over a new prompt style; question: `--yes` and non-interactive behaviour.
- Connect's question and leave are a member of the collection over a mode check inside connect; question: a guard can only return or throw.
- Sessions in the local spool at connect finish into the folder over being sent to the project; question: they were gathered with no project consent.
- The daily job stays after connect over being removed; question: who delivers the folder's remainder.
- Unreadable settings stop refusing launches and setup over keeping that refusal; question: consistency with item 1.
- The folder's delivery stops being a member of the local mode (the daily job always includes the folder source) over a third stored state "folder still to deliver"; question: how AC8 holds once `local` is cleared. Chosen at the spec gate by the stand-in — user, answers AR-1
- A session open at connect is cut where it stands over being dropped whole; question: the proposal speaks only of sessions already in the folder. Chosen at the spec gate by the stand-in — user, answers AR-1
- A confirmed connect removes the local install's client entries its form does not write over leaving them to send to the project proxy or offering the background connectors; question: no destination or analytics confirmation was shown for those clients. Chosen at the spec gate by the stand-in — user, answers AR-4
- A `sync install` that turns local mode on for a profile machine says so in one line over a CHANGELOG note alone; question: the released form's meaning changes (0.17.4, `CHANGELOG.md:46`). Chosen at the spec gate by the stand-in — user
- A backend machine that still has an old analytics folder delivers the sessions in it that fall in a run's window, over skipping the folder there; question: what the always-on folder source leaves behind. The plan confirms or returns it.

## Non-goals

- Per-session status, the project access check, "`--claude-otlp` never adds app inference", resend confirmation, the Copilot own-login question (3b).
- Removing slice 1-2 dead code, triage of review findings, docs, guides and CHANGELOG, whole-target verification (3c).
- A project and the local folder at once for the background proxy.
- Changing when the one-time switch runs.
- Changing what the local folder gathers; the sweep's interval and grace, the file formats and the delivery targets do not change.
- Changing the source of model-request attribution headers.
- Touching the user's real `~/.claude/settings.json` or `~/.codemie`, stopping running daemons, global installs, push or PR.
- A new reader of the connection record (3c removes its readers).

## Notes for the plan

- One reader of the border facts (profiles, connectors, the local flag) with two named rules over it, "install keeps the project" and "the switch may try"; uninstall on the first.
- If a second reader of the stored destination must behave differently on a local machine, `ac/` gets one function answering local folder, project or none, with the local flag winning.
- `src/cli/__tests__/launch-agent.test.ts:140-154` asserts the `bin/` text AC14 removes; `ac/__tests__/resolve.test.ts:216` pins the old border.
- When the per-launch settings file cannot be written, an SSO launch's OTel reaches the local spool: decide whether AC2 tolerates it or the launch turns telemetry off.
- AC13 homes to add: an SSO `codemie-copilot` session on a local machine; a session open across a confirmed connect; daemon pid and `mode` logged before the launch, after the pre-spawn step and after the first hook.

## Assumptions and risks

- Fact: local analytics mode shipped in 0.17.4 "for a machine with no CodeMie profile" (`CHANGELOG.md:46`), so `sync install` on a profile machine changes meaning; AC18 is the notice, the CHANGELOG row stays in 3c. Assumption: the launcher and setup refusals are not in v0.17.5 (proposal; unverified).
- Local install writes OTel values into Claude user settings, which beat the process environment; signal-specific endpoints there override a generic one in a per-launch file (`step0-precedence.local.md`). AC2 and AC3 hold only if the real-session check shows them.
- What the local collection's hook launcher (`ac/local.ts:218`) does inside a session-proxy launch was not traced.
- Whether a launch with no session proxy needs the single background daemon to have an upstream was not traced; if it does, item 1 conflicts with "one destination" and returns as a question.
- Not traced: whether Copilot CLI passes the session-analytics variables to its hooks on an SSO launch; whether the gateway key survives the daemon swap at connect; the start-up cost of the notice check.
