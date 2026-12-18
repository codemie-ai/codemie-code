# Claude Profile Switch Review Fixes (Round 2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development or superpowers:executing-plans.

**Goal:** Close the five PR #1040 findings (`spec.md`, AC1-AC15) with the smallest change.

**Architecture:** All code stays in `bin/` (plain ESM, lazy `dist/` imports). State-dir checks and signal relaying get their own modules; both launchers share one ownership gate.

**Rules for every task**
- Commit per task using the repository's existing convention.
- Code files under 500 lines, functions under 50 (`describe` callbacks in new tests included). New tests go in new files; `launcher-stream-restart.test.ts` (425 lines) gets fixture edits only.
- Tests set `CODEMIE_HOME` and `CLAUDE_CONFIG_DIR` to temp dirs. Never touch real `~/.codemie` or `~/.claude`.
- Run only the named suites: `npm run build`, then `npx vitest run --project cli <files>`. `T/` below is `tests/integration/claude-profile-switch/`.

---

### Task 1: Ownership gate before stopping the child (AC1-AC3)

Test-first: yes — switching a chat with no session record is refused in both modes; the same child keeps answering, and no second child starts.

**Files:**
- Create: `tests/integration/claude-profile-switch/helpers.ts`
- Test: `tests/integration/claude-profile-switch/ownership.test.ts`
- Modify: `bin/claude-profile-process.js`
- Modify: `bin/claude-profile-stream.js:186-189,229-282`
- Modify: `bin/claude-profile-terminal.js:55-68`
- Modify: `tests/integration/claude-profile-switch/launcher-stream.test.ts:24-44`
- Modify: `tests/integration/claude-profile-switch/launcher-stream-restart.test.ts:24-51`
- Modify: `tests/integration/claude-profile-switch/launcher-terminal.test.ts:67-88`

- [ ] **Step 1: Harness and failing tests.** `helpers.ts` exports:
  - `seedSession(home, nativeId)`: writes `<home>/sessions/<uuid>.json` as `{ sessionId: <other uuid>, agentName: 'claude', correlation: { agentSessionId: nativeId } }`.
  - `startRelay({ home, entry, args, env })`: spawns `node` (detached, piped stdio) on a small driver that imports `bin/claude-profile-switch.js` and calls `handleClaudeProfileSwitch`; a `FAKE_UID` env makes the driver override `process.getuid` (Task 2). Returns the process, `send(frame)`, `until(predicate)`, output frames, stderr, the fake's record lines, and a cleanup that kills the group.
  - A fake Claude entry that records starts, lines and signals.

  Cases: unrecorded stream chat via the slash command and via `switch-profile` (`error` returned); `external-resume` record refused; a recorded chat switches; after a switch the check uses the fork id (seed only the original: second switch refused). Terminal (in-process, forced `isTTY`, as `launcher-terminal.test.ts`): the hook socket replies with the refusal `reason` and no restart happens.
- [ ] **Step 2: Fix existing fixtures.** The fake entries in both stream suites write a session record for their own session id at start (covers chained forks). The terminal suite seeds `TEST_SESSION_ID`.
- [ ] **Step 3: Run `T/ownership.test.ts`; expect the refusal cases to fail.**
- [ ] **Step 4: Implement.** Add to `claude-profile-process.js`:

```js
export async function assertResumable(id) {
  let owned = false;
  try {
    const { resolveClaudeResumeSession } = await import('../dist/agents/core/session/session-ownership.js');
    owned = resolveClaudeResumeSession(id).owned;
  } catch { /* unconfirmed counts as not owned */ }
  if (!owned) throw new Error('CodeMie has no record of this chat, so its profile cannot be switched.');
}
```

  - Stream: `await assertResumable(state.activeId)` in `prepareSwitch`, inside the `try` (after `switching = true`).
  - A child that exits while `switching` is true must still end the session: in `startChild` store the exit code on the returned object (`child.code`), and add `settle(state)` = `if (state.child.code !== undefined) state.finish(state.child.code)`. Call it wherever `switching` is reset to false (`prepareSwitch` catch, `changeProfile` finally).
  - Terminal: `await assertResumable(id)` after the transcript check and **before** the restart guard at `:63`, so no await separates the guard from `state.next`.
- [ ] **Step 5: Run `T/ownership.test.ts` and the three launcher suites; expect PASS.**

### Task 2: Trusted state directory (AC4-AC6)

Test-first: yes — an existing 0755 directory becomes 0700 and keeps its saved selection; a 0770 directory, a symlink and a foreign owner each stop the launch with no child and no socket.

**Files:**
- Create: `bin/claude-profile-state-dir.js`
- Modify: `bin/claude-profile-stream.js:353-356`
- Test: `tests/integration/claude-profile-switch/state-dir.test.ts`
- Modify: `tests/integration/claude-profile-switch/launcher-stream-restart.test.ts:79-82,401`

- [ ] **Step 1: Write the failing tests** with `startRelay`: the four cases above (set modes with `chmodSync`; foreign owner via `FAKE_UID`). Refusals assert non-zero exit, stderr naming the directory, no record lines, directory mode unchanged.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement** and replace the `mkdir` in `runSwitchable` with `await ensureStateDir(stateDir)`, before `loadSelection`:

```js
export async function ensureStateDir(dir) {
  const refuse = (why) => new Error('Cannot use the profile switch directory ' + dir + ': ' + why + '.');
  await mkdir(dir, { recursive: true, mode: 0o700 }).catch((error) => {
    if (error.code !== 'EEXIST') throw refuse(error.message);
  });
  const info = await lstat(dir);
  if (!info.isDirectory()) throw refuse('it is not a real directory');
  if (info.uid !== process.getuid()) throw refuse('another user owns it');
  if (info.mode & 0o022) throw refuse('group or others can write to it');
  if ((info.mode & 0o777) !== 0o700) {
    await chmod(dir, 0o700).catch((error) => { throw refuse(error.message); });
  }
}
```

- [ ] **Step 4: Give the restart suite's pre-created directories `mode: 0o700`** (a 002 umask would otherwise be refused).
- [ ] **Step 5: Run `T/state-dir.test.ts T/launcher-stream-restart.test.ts`; expect PASS.**

### Task 3: Signal pass-through in the stream relay (AC7-AC9)

Test-first: yes — one SIGINT, sent to the relay or its process group, reaches the child exactly once as SIGINT and the session goes on; SIGTERM during a switch spawns nothing new and ends the session.

**Files:**
- Create: `bin/claude-profile-signals.js`
- Modify: `bin/claude-profile-stream.js:168-190,245-270,327-369`
- Test: `tests/integration/claude-profile-switch/signals.test.ts`
- Modify: `tests/integration/claude-profile-switch/helpers.ts`

- [ ] **Step 1: Write the failing tests.**
  - Via `startRelay` (never signal the Vitest process): SIGINT to the relay; SIGINT to its group; SIGINT after a switch reaches the new child; SIGINT before the child's first output and during a delayed switch is not forwarded and the session survives; SIGTERM during the old child's delayed exit, and during the new child's delayed settings replay, ends the relay with no further start; a second SIGINT within 2 s is a shutdown; an exit by restart failure leaves no child process alive. The fake entry needs env switches for these delays.
  - Direct on the module with a fake child and fake timers: no kill at 29 s after a shutdown, group `SIGKILL` at 30 s, none after a single SIGINT.
- [ ] **Step 2: Run; expect FAIL.**
- [ ] **Step 3: Implement the module.** One instance per session; `receive` is the only policy:

```js
const DOUBLE_INTERRUPT_MS = 2000; // the wrapper's window
const BACKSTOP_MS = 30000; // above its 10 s kill, 2 s grace and session end

export function relaySignals(state) {
  let interruptedAt = -Infinity;
  let timer;
  const receive = (signal) => {
    const shutdown = signal !== 'SIGINT' || Date.now() - interruptedAt < DOUBLE_INTERRUPT_MS;
    if (signal === 'SIGINT') interruptedAt = Date.now();
    const child = state.child;
    if (shutdown) {
      state.shutdown = true;
      timer ??= setTimeout(() => killGroup(state.child, 'SIGKILL'), BACKSTOP_MS).unref();
    } else if (state.switching || state.shutdown || !child?.ready || child.process.stdin.writableEnded) {
      return;
    }
    child?.process.kill(signal);
  };
  // register receive for SIGINT, SIGTERM, SIGHUP with process.on (not once)
  // register process.on('exit') -> killGroup(state.child, 'SIGTERM')
  return { receive, dispose }; // dispose: stop a live child, clear the timer, remove every listener
}
```

  `killGroup(child, signal)` does nothing when there is no child or `child.code` is set; otherwise `process.kill(-child.process.pid, signal)`, ignoring `ESRCH`.

- [ ] **Step 4: Wire it into `claude-profile-stream.js`.**
  - `startChild`: spawn with `detached: true`; set `ready = true` on the first stdout line that parses as JSON.
  - `runSwitchable`: install before `claimSocket`, `dispose()` in a `finally` covering everything after it; if `state.shutdown` is set before the first spawn, spawn nothing and return 1.
  - `startSwitched`: after `await state.child.exited`, if `state.shutdown`, `finish` with that code and throw `The session is shutting down.`
  - `restartPrevious`: if `state.shutdown`, `finish(1)` and return, checked after its own `await` and before `startChild`.
  - `relayInput`: delete `terminate` and its listeners.
- [ ] **Step 5: Run `T/signals.test.ts` and both stream suites; expect PASS.**

### Task 4: Dispatcher: subcommand flags and `--switchable` (AC10-AC12)

Test-first: yes — `switch-profile --print` and `['--switchable']` make `handleClaudeProfileSwitch` return `false` without throwing.

**Files:**
- Modify: `bin/claude-profile-switch.js:56-77`
- Test: `tests/integration/claude-profile-switch/dispatch.test.ts`

- [ ] **Step 1: Write the failing tests** in process (as `options.test.ts:66`): the two above, plus `switch-profile --help` returns `true` and `switch-profile <uuid>` throws the usage error. Run; expect FAIL.
- [ ] **Step 2: Implement.** Enter the subcommand branch only when `args[0] === 'switch-profile'` and either no later argument starts with `-`, or the arguments are exactly one `--help`/`-h`. Delete the `--switchable` filter and its error (`:70,75-77`) and pass `args` to the terminal launcher; `supportsTerminalSwitching` is unchanged.
- [ ] **Step 3: Run `T/dispatch.test.ts T/options.test.ts T/launcher-errors.test.ts`; expect PASS.**

### Task 5: Document the refusal (AC15)

Test-first: no — documentation only.

**Files:**
- Modify: `docs/COMMANDS.md:660-750`

- [ ] In the profile-switching section, state that a chat CodeMie has no record of cannot be switched, including chats on providers without session hooks (LiteLLM, Bedrock, Ollama, Moonshot-subscription) and confirmed external resumes, and that a switch into such a provider cannot be switched back.

---

## Negative constraints checked

- AC2, neither stop nor restart on refusal: Task 1 gates before `stdin.end()` and `current.send`.
- AC6, no child or socket for an untrusted directory: Task 2 runs before both.
- AC8/AC9, no second signal supervisor, no first-SIGINT shutdown: Task 3 forwards only and arms its kill on shutdown alone.
- Non-goals: no record creation in product code (only test fixtures), no `src/` change (`AgentCLI`, resolver), no caller authentication or in-directory checks, terminal signal handling untouched, no Windows behavior change (both launchers already exclude win32).
