# CodeMie Connect Runtime Architecture

**Version**: 1.0
**Date**: 2026-12-11
**Status**: Production

Troubleshooting runbook for the gateway's CLI version gate: [426 Unsupported CLI Version](#7-troubleshooting-426-unsupported-cli-version).

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [The Runtime Tree](#2-the-runtime-tree)
3. [The Shims](#3-the-shims)
4. [Three `codemie` Installs — Know Which Is Which](#4-three-codemie-installs--know-which-is-which)
5. [What the Gateway Gate Reads](#5-what-the-gateway-gate-reads)
6. [How Updates Move the Runtime](#6-how-updates-move-the-runtime)
7. [Troubleshooting: 426 Unsupported CLI Version](#7-troubleshooting-426-unsupported-cli-version)

---

## 1. Executive Summary

CodeMie Connect does not run the CLI from the app bundle. It installs a private Node + CLI
runtime and keeps the version in use behind the `cli` symlink (macOS) or a key-named runtime
directory (Windows). The CLI version the **gateway sees** is that runtime's version — not
necessarily the `codemie` first on your PATH, and not the global npm package. Confusing these
three is the root of most "I updated but it still fails" reports around the gateway's version
gate.

## 2. The Runtime Tree

The app installs a private Node + CLI runtime on first launch — not inside the app bundle. The
two platforms differ in how the runtime in use is named.

**macOS** — `~/Library/Application Support/CodeMie/runtime/`, with `node`/`cli` symlinks into
versioned directories:

```
~/Library/Application Support/CodeMie/runtime/
├── cli -> cli-0.17.7            # ← the version in use; THE component the gateway gate sees
├── cli-0.17.7/
│   ├── .complete                # install finished (contains the version)
│   ├── node_modules/@codemieai/code/
│   │   ├── codemie-connect.json # ← "managed by Connect": the CLI never self-updates this tree
│   │   └── bin/codemie.js       # what the shims exec
│   └── package.json             # pins @codemieai/code
├── node -> node-22.23.2
└── node-22.23.2/bin/{node,npm,npx}
```

**Windows** — `%LOCALAPPDATA%\CodeMie\runtime\<key>\`: one directory per CLI+Node version pair,
**no symlinks** (they would need Developer Mode or admin). The `<key>` is `<cli>-node<node>`
(e.g. `0.17.7-node22.23.2`); the app writes it to a `runtime-key` file next to each `.cmd` shim,
and the shim reads that file to find its runtime directory:

```
%LOCALAPPDATA%\CodeMie\runtime\
└── 0.17.7-node22.23.2/          # ← the version in use; THE component the gateway gate sees
    ├── .complete                # install finished
    ├── node\
    │   ├── node.exe
    │   └── npm.cmd              # runtime npm, kept off the user's PATH on purpose
    └── cli\
        └── node_modules\@codemieai\code\
            ├── codemie-connect.json # ← "managed by Connect" marker (same as macOS)
            └── bin\codemie.js       # what the .cmd shims exec
```

- The app downloads a pinned Node (SHA-256 verified) and installs the pinned CLI from npm. On
  macOS it points the `cli` (and `node`) symlink at the versioned directory; on Windows the key
  directory *is* the version in use.
- `codemie-connect.json` next to the package's `package.json` marks an **app-managed** install:
  the CLI's built-in auto-updater returns early for it (`utils/cli-updater.ts`), so nothing but
  the app ever moves that tree.

## 3. The Shims

On macOS the app ships small POSIX shims under `CodeMie Connect.app/Contents/Resources/bin/`
(`codemie`, `codemie-claude`, `proxy-daemon`, …). Each one:

1. resolves the runtime root (`$RT`),
2. picks the CLI entry point by the shim's own file name (`codemie` → `codemie.js`,
   `codemie-code` → `agent-executor.js`, everything else → `<name>.js`),
3. execs `$RT/node/bin/node $RT/cli/node_modules/@codemieai/code/bin/<entry>.js`.

On Windows the same shims are `.cmd` files. Each reads the runtime key from the `runtime-key`
file next to it, sets `RT=%LOCALAPPDATA%\CodeMie\runtime\<key>`, picks the entry point by the
shim's file name (same rule), and execs `%RT%\node\node.exe %RT%\cli\node_modules\@codemieai\code\bin\<entry>.js`.

Claude Code hooks and the proxy daemon call these shims, so **the `cli` symlink (macOS) or the
runtime key directory (Windows) decides which CLI version actually runs** for hooks, the proxy,
and everything they start.

## 4. Three `codemie` Installs — Know Which Is Which

| Install | Location | Moves when | Sees the gateway version gate? |
|---|---|---|---|
| **App-managed runtime** | `runtime/cli-<ver>/` via the `cli` symlink (macOS); `runtime\<key>\` (Windows) | only the Connect app (update schedule) | **yes — this is the gated one** |
| **Global npm package** | `npm prefix -g`/bin | `npm update` / CLI auto-update | only when no app install exists |
| **PATH shadowing** | the app's bin dir precedes npm dirs on PATH | — | the app shim wins resolution |

`npm install -g @codemieai/code` changes the **global** package. With CodeMie Connect installed
it does **not** change what the gate sees — and the second `codemie` on PATH has a side effect:
Connect stops auto-moving its own runtime copy (its update schedule becomes notify-only when a
user-owned CLI is detected).

Find out which is which (macOS):

```sh
codemie --version                                                        # first on PATH
readlink "$HOME/Library/Application Support/CodeMie/runtime/cli"         # runtime in use
ls "$HOME/Library/Application Support/CodeMie/runtime/"                 # versioned trees present
"/Applications/CodeMie Connect.app/Contents/Resources/bin/codemie" --version   # via the app shim
```

On Windows the runtime in use is the key directory, named by the `runtime-key` file next to the
`.cmd` shims; `dir` lists the versioned trees present:

```bat
codemie --version
dir "%LOCALAPPDATA%\CodeMie\runtime"
```

## 5. What the Gateway Gate Reads

The proxy daemon (started from the runtime tree) injects attribution headers into every gateway
request, including:

```
X-CodeMie-CLI: codemie-cli/<runtime package version>
```

The server enforces a minimum supported CLI version on that header and answers older clients with
`426 {"detail":"Unsupported CodeMie CLI version 'X'. Please upgrade to CodeMie CLI Y or higher. …"}`.
The CLI keeps that 426 visible to the agent and appends guidance that matches the install type
(the `version-gate` proxy plugin); `codemie doctor` reports the same comparison up front
(the `CLI Version Gate` check).

## 6. How Updates Move the Runtime

- The **app** owns the runtime: its update schedule checks the npm registry and moves the `cli`
  symlink to a newer versioned tree (installing it beside the old one first, then switching).
- The **CLI** never self-updates an app-managed tree (`codemie self-update` says so and stops).
- A **user-owned** CLI on PATH suppresses the schedule's auto-install (notify-only), so the
  runtime can stay behind while `codemie --version` looks current — check the symlink, not PATH.

## 7. Troubleshooting: 426 Unsupported CLI Version

**Symptom.** Agents die with:

```
API Error: 426 {"detail":"Unsupported CodeMie CLI version 'X'. Please upgrade to CodeMie CLI Y or higher. …"}
```

**What it is.** A server-side version gate on the `X-CodeMie-CLI` header — not a bug in your
project, and not fixed by editing anything in it.

**Fix, by install type:**

1. Determine which install is gated (§4): the runtime version is what counts — the `cli` symlink
   target on macOS, the runtime key directory on Windows.
2. **App-managed runtime** (has `codemie-connect.json`): update via the CodeMie Connect app
   (menu bar → updates), or reinstall Connect. The npm command will not help.
3. **Standalone** (no marker): `codemie self-update`, or `npm install -g @codemieai/code@latest`.

**Verify:**

```sh
codemie --version          # ≥ the required version
codemie proxy restart      # the daemon re-execs from the runtime in use
codemie proxy doctor       # daemon version + "CodeMie reachable through the proxy"
codemie doctor             # full health, including the CLI Version Gate check
```

If 426 persists on a compliant version, it is an auth/gateway problem, not version: re-run SSO
(`codemie setup`), then `codemie proxy doctor` for the delivery report, and reach
`support@codemieai.com` if it still fails.