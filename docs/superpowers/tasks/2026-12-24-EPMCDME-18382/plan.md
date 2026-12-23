# Native Install Verification With Spaced Paths Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** `codemie install agy | kimi | claude` no longer reports failure when the install path contains spaces (EPMCDME-18382).

**Architecture:** `verifyInstallation` stops using a shell for absolute paths, so `spawn` receives the path as one argument. The shared `exec` primitive and the agent plugins stay unchanged.

**Tech Stack:** TypeScript (ES modules), Node `path`, Vitest.

## Acceptance criteria

- [ ] An absolute verify path is run directly, without a shell.
- [ ] Verification for agy, kimi and claude succeeds when the install path contains spaces.
- [ ] Unit tests cover a path with spaces on Windows and on POSIX.

## Global Constraints

- Keep the change as small as the acceptance criteria allow.
- Run tests only with `npx vitest run --project unit` or `--project cli`. Never `npm test`, a bare `vitest run`, project `agent`, `npm link`, global installs or `codemie install`.
- The repository is public: no machine paths, internal addresses, e-mail addresses or people's names in code or commit messages.
- No push, no PR, no Jira.
- Commit per task using the repository's existing convention (`commitlint.config.cjs`), ticket key at the end of the subject.

## Review Focus

- A non-absolute verify path (`~/...` or relative) must keep running through the shell, as today (pinned in Task 1).
- A bare command name (`claude` on Windows) must keep running without a shell (pinned in Task 1).

---

### Task 1: Run absolute verify paths without a shell

**Files:**
- Modify: `src/utils/native-installer.ts:214-220`
- Test: `src/utils/__tests__/native-installer.test.ts`

**Test-first: yes** — an absolute verify path with spaces, on `win32` and on `linux`/`darwin`, reaches `exec` with `shell: false`; today it gets `shell: true`.

- [ ] **Step 1: Write the failing test** (append to the test file; it already has `setPlatform`, `execMock`, `claudeUrls`)

```typescript
describe('install verification command', () => {
  it.each([
    ['win32', 'C:\\Users\\John Doe\\.kimi-code\\bin\\kimi.exe', false],
    ['linux', '/home/john doe/.local/bin/claude', false],
    ['darwin', '/Users/John Doe/.local/bin/claude', false],
    ['linux', '~/.local/bin/claude', true],
    ['win32', 'claude', false],
  ])('on %s runs %s with shell: %s', async (platform, target, shell) => {
    setPlatform(platform);
    execMock.mockResolvedValue({ code: 0, stdout: '1.2.3', stderr: '' });

    const result = await installNativeAgent('claude', claudeUrls, undefined, {
      verifyCommand: 'claude',
      verifyPath: target,
    });

    expect(result).toMatchObject({ success: true, installedVersion: '1.2.3' });
    expect(execMock).toHaveBeenLastCalledWith(target, ['--version'], { timeout: 5000, shell });
  });
});
```

- [ ] **Step 2: Run it and see it fail**

Run: `npx vitest run --project unit src/utils/__tests__/native-installer.test.ts`
Expected: the three absolute-path cases FAIL (`shell: true` received); the `~` and bare-name cases pass.

- [ ] **Step 3: Implement in `verifyInstallation`**

Set `useShell` to true only when the command contains `/` or `\` **and** is not absolute. Test absoluteness with `(isWindows ? path.win32 : path.posix).isAbsolute(verifyCommand)`, not plain `path.isAbsolute`: CI runs these tests on both Linux and Windows with a faked `process.platform`. `path` is already imported. Update the two comments at `:215` and `:219` to say the shell is only for non-absolute paths (`~`, relative).

- [ ] **Step 4: Run the same command and see all tests pass**, then commit (suggested subject: `fix(utils): run absolute verify paths without a shell (EPMCDME-18382)`).
