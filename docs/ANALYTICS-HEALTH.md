# CodeMie Analytics Health

`codemie analytics health --json` prints one versioned, secret-free result: is this session's analytics collection working, and if not, what to do. It is read-only, and meant for scripts and for tools that show the state (a status line, a dashboard, a CI check).

Related: [Proxy and Analytics Commands](PROXY-AND-ANALYTICS.md), [Analytics Sync](ANALYTICS-SYNC.md).

## Running it

```bash
codemie analytics health --json
```

- **Scope.** With `CODEMIE_SESSION_ID` set (the session's own environment) the result is that session's: `scope: session`. Without it the result is the machine's and the current folder's: `scope: machine`.
- **Exit code.** 0 whenever a result prints, `warn` and `error` included. A failure inside the command prints an `unknown` result, never an error.
- **Deadline.** The whole run is bound to 7 s. A signal that has not finished by then is `unknown` with reason `timeout`.
- **No secrets.** Every `reason` is a word of the vocabulary below, every `fix` comes from the fixed table. No path, URL, key or error text reaches the output.

## Shape

```json
{
  "schema": 1,
  "scope": "session",
  "mode": "otel",
  "state": "collected",
  "level": "warn",
  "reason": "credentials_expired",
  "fix": { "text": "Sign in to CodeMie again.", "command": "codemie profile login" },
  "signals": [
    { "signal": "proxy", "level": "ok", "reason": "ok" },
    {
      "signal": "otel-delivery",
      "level": "warn",
      "reason": "credentials_expired",
      "fix": { "text": "Sign in to CodeMie again.", "command": "codemie profile login" }
    }
  ]
}
```

| Field | Values |
| --- | --- |
| `schema` | `1` |
| `scope` | `session`, `machine` |
| `mode` | `otel` (a proxy delivers to a CodeMie project), `local` (the local folder and the daily sync), `none` (collection is off) |
| `state` | `collected`, `not-collected`, `held` (collected, but waiting for a consent answer) |
| `level` | `ok`, `warn`, `error`, `unknown` |
| `reason` | One word of the vocabulary below |
| `fix` | Optional: `text` (display only) and optionally `command` |
| `signals` | The graded signals of the mode; empty when `state` is `not-collected` |

A signal has `signal` (`proxy`, `otel-delivery`, `local-sync`), `level`, `reason`, optional `fix`, and for `local-sync` a `target` (`webhook`, `git`) per delivery target. A `local-sync` signal without `target` is the daily job itself, present when the job is not enabled.

## Levels

Order, worst first: `error` > `warn` > `unknown` > `ok`. The top-level `level` is the worst of the signals, and its `reason` and `fix` are the first signal at that level. A held session is at least `warn`, with the consent reason and fix; only a session-proxy launch can be held, since personal-subscription sessions run through the session proxy. When `state` is `not-collected` there are no signals and the level is `ok`, the reason saying why (`collection_disabled`, `project_excluded`, `hooks_not_installed`, `not_configured`); a gate that could not decide (a corrupt preferences or scope file, an allowlist that cannot be resolved) is `not-collected` at level `warn` with reason `other`.

## Signals and reasons

| Signal | Modes | Reasons |
| --- | --- | --- |
| `proxy` | `otel` | `ok`, `down`, `unauthorized`, `foreign_process`, `outdated`, `watcher_unhealthy`, `timeout`, `other` |
| `otel-delivery` | `otel` | `ok`, `credentials_expired`, `auth_rejected`, `identity_mismatch`, `send_failed`, `classification_unreachable`, `classification_unsupported`, `unchecked`, `timeout`, `other` |
| `local-sync` | `local` | `ok`, `skipped`, `stale`, `not_run_yet`, `failed`, `not_installed`, `disabled`, `refused`, `unchecked`, `timeout`, `other` |

The top-level `reason` is one of the signal reasons or of `ok`, `collection_disabled`, `project_excluded`, `hooks_not_installed`, `not_configured`, `work_consent_required`. A reason outside the vocabulary of its signal is printed as `other`.

`local-sync` grades a target from its last run line: a sent run (`ok sent …`) or a run that found no sessions in its window (`skip no sessions in window …`) is `ok`, any other skip is `warn` `skipped`, a failed run is `error` `failed`. `stale`: the last sent or skipped run of a target is older than the sync period (24 h) plus a 1 h grace, or no run is recorded past the target's first scheduled time. `unchecked`: the signal could not be checked in this run. `timeout`: it did not finish within the deadline.

In local mode health grades the daily sync job and its run log only. The local daemon the hooks post to (`proxy-daemon --mode local`) is left unchecked: the hooks start it again on their next event.

## Fixes

A `fix` comes only from this table; `text` is for display and is never run, `command` is a literal `codemie …` line.

| Reason | `command` |
| --- | --- |
| `down`, `foreign_process`, `outdated`, `watcher_unhealthy`, `identity_mismatch` | `codemie proxy restart` |
| `unauthorized`, `credentials_expired`, `auth_rejected` | `codemie profile login` |
| `stale`, `not_run_yet` | `codemie analytics sync run` |
| `failed`, `refused` | `codemie analytics sync status` |
| `work_consent_required` | `codemie proxy analytics consent grant` |
| `hooks_not_installed` | `codemie proxy connect --claude-otlp` or `--copilot-otlp`, by the session's client |
| `not_installed` | no command: the `text` points to the `codemie analytics sync install` line your team lead shared |

Every other reason has no `fix`: the user decides, there is nothing to run.

## Evolution rules

- Adding a value or a field keeps `schema`.
- Consumers ignore unknown fields, treat an unknown `signal`, `target` or `reason` as opaque, and treat an unknown `level` as `unknown`.
- `schema` changes only when the meaning of an existing field changes.
