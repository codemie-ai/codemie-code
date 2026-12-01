# Spec: OTLP analytics sessions take their project from the proxy profile

## Problem

Contributors work in repos that commit `.codemie/codemie-cli.config.json` with a profile whose project is
`epm-cdme`. An OTLP analytics session gets its CodeMie project from the hook's cwd config
(`resolveSessionProject`, `src/agents/core/event-fields/identity-fields.ts:113`: `CODEMIE_PROJECT` → session
pin → nearest `.codemie` config), and that project is frozen at the first stamp (`src/agents/core/evidence/stamp.ts:41`).
Contributors are not members of epm-cdme, so their sessions are held and lost. Members' sessions are
misattributed to epm-cdme instead of their own project.

## Behaviour

**Target profile.** A single `coldStartTarget()` decides which profile the proxy runs on: the `profile` of a
live or restartable daemon state, else the connection record's profile, else the cwd's active profile. Three
callers use it: `ensureOtlpProxy` (`otlp-cold-start.ts:228-243`), `resolveHookCredentials`
(`hook-credentials.ts:45-54`) and the analytics resolver. So one stamp's login and project always come from
the same profile. A local-mode daemon has no target profile.

**Proxy's analytics project.** Nothing new is stored. The analytics project is `analyticsProjectOf(profileName)`.
It reads the global config only, through the global branch of the identity rule (`src/utils/config.ts:483-537`):
- an `own` profile gives its `codeMieProject`;
- an `unowned` or `not-applicable` profile gives the shared project;
- a `none` profile, or a profile missing from the global config, gives no analytics project.

A profile that exists only in a repo therefore never sets it. This applies even when a cold start or a
`proxy connect` without `--profile` selected that profile, so a repo's `workspace.codeMieProject` cannot spread
to other folders. `DaemonState.project` and header injection (`header-injection.plugin.ts:168`) do not change.

**Analytics project.** One resolver, `resolveAnalyticsProject()`, lives next to `resolveSessionProject`. It
returns `{project, origin}` from the first of:
1. The session pin, with the origin stored in it.
2. `analyticsProjectOf(coldStartTarget())`, pinned with origin `proxy`.
3. Today's chain: `CODEMIE_PROJECT` → cwd config, pinned as today with no origin.

Step 1 also comes first for sessions that end up on the fallback, so a resumed session keeps its pinned project.

The resolver is the only source for three consumers: the stamp (`stamp.ts:50`), `codemie_project_name` on
unstamped events (`identity-fields.ts:98-109`), and the consent default (`consent-project.ts:18`). Managed
launches (`codemie-claude --profile Y`) follow the same rule. Their `CODEMIE_PROJECT` still labels LLM requests
only.

**Pin.** A pin entry carries an optional `origin: 'proxy'`. An absent origin means config or env, so pins
written before this change read correctly. `readPinnedProjectName` and `pinProjectName` return
`{project, origin}`, and a writer that loses the race takes the winner's entry. A `proxy`-origin pin refreshes
`pinnedAt` on a read once it is an hour old, so it lasts as long as its session is active. Every adapter whose events carry
a session id passes that id in its hook context so the pin applies: `copilot-chat-otlp` from `session_id`
(`copilot-chat-otlp.plugin.ts:50-54,72-74`), and `copilot-cli-otlp` when it has no evidence inputs.

**Record.** The stamp takes the origin from the resolver's result, never from `projectSource()` (`stamp.ts:93`).
A `proxy`-origin record carries the local-only marker `po: 'p'` (`isProxyOrigin`). It follows the precedent of
`session_folder` and `projectBinding` (`record-store.ts:46-56`) and is never sent. Its `project_source` is
`'profile'`. The same single value goes on the pin, the owner-pending fields and the record, with no second
boolean. If the backend ever wants a distinct source, it is mapped from this value at send time in
`evidenceHeaders` (`evidence-send.ts:89`), never stored as a new enum value, because older `validate` rejects
unknown values (`record-store.ts:164`).

**Folder-change check.** `scopeViolation` (`session-scope.ts:38`) skips the project comparison (`:41`) for
`proxy`-origin records. Its consent folder-coverage branch (`:44,46`) still applies. This covers
`claude-code-otlp.plugin.ts:302-326` and `copilot-cli-otlp.plugin.ts:158-160`. Owner-pending entries set
`project_at_cwd` as follows:
- a `proxy`-origin entry writes the record's own project, so replay passes on every daemon version
  (`owner-pending-replay.ts:122`);
- a cwd-sourced entry keeps `resolveProjectAtCwd` (`OtlpAgentAdapter.ts:288,317`).

Cwd-sourced records are compared with the cwd project only, never with the daemon's.

**Cowork.** The Cowork producer runs in the daemon. It applies `analyticsProjectOf` to the daemon's profile,
which it already gets from its spawn args (`CoworkRunner.ts:28`); it never reads its own state file. When that
profile has no analytics project, it keeps today's `resolveProject` (`CoworkEventProducer.ts:390`).

**CLI surface.** `proxy start|connect|restart` print `Analytics project: <name> (profile <p>)`. If the profile
has no analytics project, including a repo-only profile, they print a warning that sessions fall back to the
folder's project. `proxy status` and `doctor` show the same line. When there is no proxy state and no
connection record, they print a hint: `codemie proxy connect --profile <yours>`. All five commands also list each
connected folder whose work consent, granted for another project, covers the analytics project (see **Consent**).
None of this is printed while no analytics connector is connected.

**Consent.** When the session's project is the proxy profile's (`po: 'p'`, a `proxy`-origin pin,
`Session.analyticsProjectOrigin`), a folder consent granted for any project covers it, as the all-folders consent
covers every project. Folder coverage, owner, backend and the Latin-1 rule still apply. Nobody re-grants after the
upgrade; `consent revoke <folder>` stops it.

**Docs.** `docs/ARCHITECTURE-OTLP-PLUGIN.md:100,118-120,303-309` currently states the opposite rule; it is
rewritten. `docs/COMMANDS.md` gets the consent default, plus a note that a folder consent granted for another
project covers proxy-project sessions.

## Acceptance criteria

- AC1: If the proxy profile's analytics project is P, a new session in a repo whose config says epm-cdme is
  stamped with P, `project_source: 'profile'` and `po: 'p'`. This holds with `CODEMIE_PROJECT`
  set, and when the first hook pinned before any owner or record existed (sign-in after the session started).
- AC2: The repo defines a local `codemie-sso` with project epm-cdme, and the user's global `codemie-sso` owns P.
  The daemon is started on `codemie-sso`. Result: the analytics project is P, and `DaemonState.project` is
  epm-cdme, as today.
- AC3: If the proxy profile has no analytics project, or in local mode, a session without a pin gets the
  project that today's chain gives.
- AC4: Restarting the proxy on another profile mid-session does not change an existing session's project or its
  events' `codemie_project_name`, and produces no spool `project_conflict`. This covers adapters with and without
  an evidence record, and sessions active past 24h. Adapters whose events carry no session id are not covered.
- AC5: If the daemon is dead but its state is restartable, the analytics project comes from that state's
  profile. Otherwise it comes from the connection record's profile, else the cwd's active profile. The hook's
  credentials come from the same profile.
- AC6: A `proxy`-origin session that changes folder is not stopped by the project comparison, including on
  owner-pending replay. The consent's folder coverage still applies.
- AC7: The consent grant default is the analytics project, and `--project` overrides it. `resolveConsent` at
  stamp uses the stamped project.
- AC8: The Cowork producer attributes a session to the daemon profile's analytics project. When the profile has
  none, it uses today's resolution.
- AC9: Start, connect, restart, status and doctor show the analytics-project line, the no-project warning or the
  connect hint, and list each folder whose consent for another project covers the analytics project (no grant
  command). Nothing is printed while no analytics connector is connected.
- AC10: `po` is never sent to the backend. Records carrying it still fit within `MAX_RECORD_CHARS`
  (`record-store.ts:134`), and `session_folder` is kept even at the maximum field lengths.
- AC11: A cold start, or a `proxy connect` without `--profile`, on a profile defined only in the repo produces
  no analytics project and the no-project warning. Its sessions are stamped cwd-sourced, with the folder check
  on.
- AC12: An `unowned` global proxy profile gives the shared project as the analytics project.

## Verification (does not block)

- Before release, confirm with the backend owner, or by a staging send, that a session with
  `project_source: 'profile'` and a project absent from the folder's config is accepted and attributed. Record
  the answer in the task directory.

## Non-goals

- Personal-project consent 422 (`docs/superpowers/specs/2026-11-30-personal-project-consent-design.md`).
- Backend changes, or any new `project_source` value.
- Re-attributing sessions that are already stamped, held or pinned.
- Changing LLM request attribution (`DaemonState.project`, header injection, launcher `CODEMIE_PROJECT`).
- Moving CLI Insights (legacy `/v1/metrics`) of managed launches: they keep the launch profile's project, the real
  budget use, so a session can appear under two projects. Only the gated `anthropic-subscription` path, which spends
  no CodeMie budget, follows the analytics project (PR review).
- Migrating consent entries: a folder consent for another project covers proxy-project sessions as it is (AC9).

## Decisions

- Proxy profile's project for all analytics sessions over the cwd/launch project — user
- Fall back to env → pin → cwd when the proxy has no project over holding the session — user
- Freeze at the first stamp with a local-only `po: 'p'` marker over re-resolving per event — user
- Cold-start profile's project when there is no daemon state over no proxy project — user
- Consent default is the analytics project, with `--project` override, over the cwd project — user
- One `resolveAnalyticsProject()` over per-consumer resolution — user
- Analytics project kept separate from `DaemonState.project` and taken from the profile's global record over reusing `DaemonState.project` — user
- Trust a state file cold start would relaunch from over a pid-liveness check — user
- Pin the proxy project in the existing session pin, read first, over per-adapter freezing — user
- Accept the cold-start profile's project with a doctor/status hint when no proxy was ever connected over withholding analytics — user
- Derive the analytics project from the target profile's name with one global-only rule over storing a field in `DaemonState` (AR-1)
- A profile defined only in a repo yields no analytics project over letting the repo's workspace project set it for all sessions (AR-1)
- An `unowned` global profile yields the shared project over no analytics project (AR-1)
- One extracted `coldStartTarget()` shared by cold start, credentials and the resolver over a third copy of the order (AR-1)
- A single local-only origin on pin (`origin: 'proxy'`), pending fields and record (`po: 'p'`) over a separate boolean marker (AR-2)
- A `proxy`-origin pin refreshes on read (at most hourly) over the fixed 24h TTL (AR-3)
- A `proxy`-origin owner-pending entry writes the record's project as `project_at_cwd` over the cwd project (AR-5)
- Cowork applies the rule to the daemon's spawn-arg profile and falls back to today's `resolveProject` over the hook resolver (AR-8)
- A folder consent for another project covers the proxy profile's project over asking everyone to re-grant (PR review; supersedes AR-4's "surface the mismatch")

## Risks

- In-flight sessions keep a pre-upgrade cwd pin for up to 24h.
- Backend acceptance of `project_source: 'profile'` for a project absent from the cwd config is not verified
  (see Verification).
- Members' sessions are held as `work_consent_required` until they grant consent for the analytics project.
- Adapters whose events carry no session id cannot be frozen. A proxy switch mid-session can still split them.
