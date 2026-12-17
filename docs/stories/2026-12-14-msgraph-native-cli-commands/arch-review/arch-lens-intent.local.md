# Lens: intent

## What I looked at

- Story `docs/stories/2026-12-14-msgraph-native-cli-commands/story.md` (all sections), with `technical-analysis.md` as the facts layer.
- Code checked for findings: `src/agents/plugins/claude/plugin/skills/msgraph/scripts/msgraph.js:30-59` (client id, scopes, cache path), `.../msgraph/SKILL.md` (shared-cache note :46-60, send examples), `src/utils/interactive.ts:1-37`, `src/agents/core/types.ts:864`, `src/agents/core/AgentCLI.ts:990`, `src/agents/core/BaseAgentAdapter.ts:736`, `src/cli/commands/skills/setup/sync-plugin.ts`, `src/cli/commands/proxy/launch-daemon.ts:19-32`.
- The public-skills mirror: `codemie-public-skills/skills/productivity/msgraph/scripts/msgraph.js:42-57,179` and `README.md:39`.
- Part D does not apply: the story is the only document describing the change. The technical analysis is the facts layer, not a design document.

## Errors in the analysis

- **The mirror is a live second writer of the shared token cache, and it already differs from the bundled copy.** The analysis calls the mirror "byte-identical", citing an older task doc (§2 Task Statements), and leaves the overlap as "Speculative" (§6). Today the mirror's `msgraph.js` asks for a narrower scope set: `Mail.ReadWrite` is missing (`public-skills .../msgraph.js:46-49` against bundled `:39-49`). It writes the same `~/.ms_graph_token_cache.json` (`:57`, `:179`) with a non-atomic `writeFileSync` and no `client_id`. The mirror is also published as a product skill (`public-skills README.md:39`). The analysis does not name the mirror as a writer to the token file that the new commands will own.
- **The analysis also missed that the product already knows a run is unattended.** It names `canPromptUser()` as the only headless signal (§2 Purpose C). The launcher has a separate "no question may be asked" notion that covers `--task`, `--silent`, ACP and `CODEMIE_NO_PROMPTS` (`types.ts:864`, `AgentCLI.ts:991`), but it is not exported to the agent's child processes. Only `CODEMIE_AGENT` is exported (`BaseAgentAdapter.ts:736`). This matters for D2 (PUR-1).
- **Sync direction.** The analysis records the manual sync (`9510b61d` "sync msgraph with codemie-public-skills 0.2.0"). It does not point out that this makes public-skills the upstream of the bundled skill, so D1 reverses the direction of an existing process.

## Findings

### PUR-1 The promise "never sends anything without my explicit approval" holds only as far as the agent follows SKILL.md, and in unattended runs nothing turns on the headless refusal
- Anchor: Story ("never sends anything on my behalf without my explicit approval"); Write safety "headless"; D2; AC19, AC20
- Evidence: AC20 is written for "Given `CODEMIE_MSGRAPH_HEADLESS=1`". No launcher sets that variable. Unattended runs (`--task`, `--silent`, ACP, `CODEMIE_NO_PROMPTS`) are recognised only inside the launcher (`types.ts:864`, `AgentCLI.ts:991`). Child processes receive only `CODEMIE_AGENT` (`BaseAgentAdapter.ts:736`), and that is set in interactive sessions too, so it cannot mean "headless".
- Established by: read (env propagation). The claim that the agent can add `--yes` itself is inferred from the contract: `--yes` is an ordinary flag on the agent's own command line.
- Consequence: Ground (c): AC19 and AC20 can both pass while this facet stays unsolved. The dry run's `next` text is an instruction to the model, not a gate. In a `codemie claude --task …` or scheduled run there is no user to show the dry run to. The agent then either stops or reruns with `--yes`, and the variable that would refuse it is unset unless the user knew to export it. The user meets it as a mail or Teams post they never saw, which is the exact harm the Background names. It also creates a second "unattended" concept beside `CODEMIE_NO_PROMPTS`/`--task` (concepts: Parallel) that nobody reconciles.
- Status: on paper
- Cost now: document edit
- Minimal change: Add to D2 and the Write safety table: "a write is also refused (exit 3) when the launching run cannot prompt (`--task`, `--silent`, ACP, `CODEMIE_NO_PROMPTS=1`); the launcher exports `CODEMIE_MSGRAPH_HEADLESS=1` to the agent in those runs". Add an AC: "Given `codemie claude --task …`, when the agent runs `mail send … --yes`, then it exits 3 and nothing is sent."

### DEC-1 D1/NG1 retire the public-skills mirror "separately" with no follow-up, and the change reverses the sync direction and leaves the mirror as a second implementation that writes the shared token cache
- Anchor: D1, NG1, AC3
- Evidence: commit `9510b61d` "sync msgraph with codemie-public-skills 0.2.0" (the mirror is upstream). The mirror's `msgraph.js:46-49` requests scopes without `Mail.ReadWrite`, and `:179` does a plain `writeFileSync` of `~/.ms_graph_token_cache.json`. NG1: "keeps its own `msgraph.js` until it is retired separately". No ticket and no owner are named.
- Established by: read (mirror code, commit message). Inferred: refresh by the mirror narrows the cached access token to its own scopes.
- Consequence: The reason ("retired separately") is a process reason, so it is judged by what waiting costs. There is no follow-up with an owner, and this change raises that cost:
  - the bundled SKILL.md permanently diverges from its upstream, so the next "sync with public-skills" brings `node …/msgraph.js` examples back, or has to be done by hand against the grain;
  - mirror users keep a second implementation with immediate writes, which is the unsafe behaviour this story removes;
  - the mirror stays a writer of the cache that `codemie msgraph` now treats as its own (D5).

  A user with both skills meets two problems. First, `mail draft` exits 2 naming `Mail.ReadWrite` after the mirror refreshes the token. Second, the mirror's non-atomic write can race the new atomic one.
- Status: on paper
- Cost now: document edit
- Minimal change: In D1, state that the bundled skill becomes the source and the mirror is no longer synced into this repo. In NG1, name the follow-up (ticket and owner) and what it does: the mirror's SKILL.md points to `codemie msgraph`, or the mirror is frozen. Add to D5: "the mirror (and any skill) may still write the file without `client_id` and with fewer scopes; such a token is accepted (AC5) and a missing scope is reported per AC9".

### DEC-2 D9 gives one exit code to two failures that need different fixes, although its stated reason is to let the agent branch without parsing text
- Anchor: D9; Global behaviour "exit codes"; AC8, AC9
- Evidence: "`2` not signed in, or the tenant has not granted a scope". D7: the same scope set is requested, so a missing scope comes either from a narrower token (another writer, see DEC-1) that `auth login` fixes, or from tenant consent, which `auth login` cannot fix.
- Established by: inferred from D7, D9 and AC9
- Consequence: An agent that branches on exit 2 and runs `auth login` opens the user's browser again and again for a scope only the tenant admin can grant. The `--json` `error.code` could tell the two apart, but the contract names no code values, and text mode has nothing to branch on.
- Status: on paper
- Cost now: document edit
- Minimal change: Name the `error.code` values in the Global behaviour row, for example `not_signed_in` and `scope_not_granted`. In AC9, require the hint to say whether `auth login` helps.

### PUR-2 The token-efficiency facet has no criterion that fails on a costly default
- Anchor: Global behaviour `--limit N` ("each command has its own default and hard maximum"); AC10–AC12
- Evidence: Only `search` (10) and `people find` (8) state a default. No hard maximum is stated anywhere. AC10 checks the line format and the footer, not the size.
- Established by: read
- Consequence: Grounds (b) and (e): the facet the requester named ("efficient usage in terms of tokens and cost") is measured only by a proxy, "is compact". `teams read --days N`, `calendar events`, `drive list` or `--all` could default to hundreds of items and still pass every AC. The agent then pays the same token cost the story sets out to remove.
- Status: on paper
- Cost now: document edit
- Minimal change: Add a default and hard-max column to the Command surface table. The analysis §8 has Echo's caps to start from (calendar 500, chat messages 400, chats 50, drive 200 per page, people ≤25). Add to AC10: "and prints no more than the command's default without `--limit`/`--all`".

### PUR-3 AC11 and AC15 conflict on raw Graph output
- Anchor: AC11, AC15, `graph` row
- Evidence: AC11: "Given any command with `--json` … no raw Graph field (`@odata.*` …) appears". AC15: "Graph's JSON for that path is printed".
- Established by: read
- Consequence: Ground (d): under AC11 as written, `graph get` fails its own criterion, or an implementer strips `@odata.nextLink` and the escape hatch loses paging. Whoever checks acceptance has to guess which criterion wins.
- Status: on paper
- Cost now: document edit
- Minimal change: Add to AC11 "(except `graph get`, which prints Graph's JSON as returned)".

### DEC-3 D8's environment override shares one cache file with readers bound to the default client
- Anchor: D8, D5, AC7
- Evidence: D8 adds `CODEMIE_MSGRAPH_CLIENT_ID`. The cache path stays the same (D5). The mirror and "other skills" refresh with the hard-coded `3d7688c6-…` (`public-skills msgraph.js:42`; SKILL.md:59). AC7 covers a `client_id` that differs, but not one that is absent while an override is set.
- Established by: inferred from D5, D8 and the mirror's constant client id
- Consequence: When the override is set, another reader refreshes a token issued to the overriding client. That refresh fails, so the reader signs in again and overwrites the file. `codemie msgraph` then sees a mismatch (AC7) and reports signed out, and the two keep alternating. Only users who set the override are affected.
- Status: on paper
- Cost now: document edit
- Minimal change: In D8 or AC7, add "an absent `client_id` is accepted only when the configured client id is the default". Add to NG5 or D8 that an override shares the file at the user's risk.

## Decision register

| # | What | Who decided | Reason | Holds? | Makes dearer later | Verdict | If changed: touches |
|---|---|---|---|---|---|---|---|
| D1 | msgraph.js removed here; skill calls only `codemie msgraph`; mirror retired separately | user | one maintained implementation | Holds for this repo. Does not hold for the system: the mirror stays upstream and keeps writing the cache | Yes: SKILL.md diverges from its upstream, and mirror users keep immediate writes | Reconsider (DEC-1). Decided by the user; the cost of the missing follow-up was not part of the question | NG1, D5, sync practice, public-skills mirror |
| D2 | Dry run unless `--yes`; refused under `CODEMIE_MSGRAPH_HEADLESS`; `--file`/`--text`; `--ai` | user | safety model for agent use | Partly: nothing sets the variable in unattended runs | Yes: a second "unattended" concept beside `CODEMIE_NO_PROMPTS`/`--task` | Reconsider (PUR-1). Decided by the user; the unset variable was not part of the question | Write safety, launcher env, AC20 |
| D3 | Unified search, `graph get`, invite answers, transcripts, threads, upload sessions | user | requested capabilities | Yes. Scopes already cover them (`msgraph.js:39-48`: Calendars.ReadWrite, Files.ReadWrite, Chat.Read, Sites.Read.All, OnlineMeetingTranscript.Read.All) | No | Sound | AC14–AC18 |
| D4 | Compact text default; `--json` stable shapes; `--fields`; `--limit`/`--page` | user | token cost | Yes in principle; per-command defaults and caps are not stated | No | Acceptable, with a risk (PUR-2, PUR-3) | Command surface table, AC10–AC12 |
| D5 | Same cache file plus `client_id`, atomic, 0600; mismatch counts as signed out | user | existing sign-ins and other skills keep working | Yes for this CLI; other writers stay non-atomic and narrower (DEC-1) | No | Acceptable, with a risk | AC5–AC7 |
| D6 | Browser opens on its own only in an interactive terminal; agents exit 2 | PO | `canPromptUser()` is false for agents; a surprise browser | Yes | No | Sound | AC8 |
| D7 | Same delegated scope set | PO | avoid tenant re-consent | Yes (verified against D3's capabilities) | No | Sound | AC9 |
| D8 | Client id and tenant overridden by env vars | PO | Echo has both; NG4 | Partly: the cache is shared with default-client readers | No | Acceptable, with a risk (DEC-3) | AC7, D5 |
| D9 | Exit codes 0/1/2/3 | PO | let the agent branch without parsing | Partly: 2 merges two failures with different fixes | No | Acceptable, with a risk (DEC-2) | Global behaviour, AC8, AC9 |
| NG1 | Mirror keeps its `msgraph.js` | user (via D1) | retired separately | No follow-up and no owner | Yes | Reconsider (DEC-1) | as D1 |
| NG2 | No aliases for old flag forms | PO | skill and CLI ship in one package | Yes: the skill is version-locked to the CLI | No | Sound | `msgraph-existing-invocations` tests (removed per AC3) |
| NG3 | No `$batch`, photos, org-domain detection | PO | scope | Yes | No | Sound | — |
| NG4 | No per-profile client id or tenant | PO | env override is enough | Yes | No | Sound | D8 |
| NG5 | Cache not encrypted | PO / code (msgraph.js:239) | shared with other skills; a keychain re-prompts | Yes | No | Sound | — |
| NG6 | No notes-to-self or mail-to-self beyond `teams send --self` | PO | scope | Yes | No | Sound | — |
| (code) | Plain-file shared cache has several writers | inherited (SKILL.md:59) | other skills reuse sign-in | Holds while the token shape and scopes agree | No | Acceptable, with a risk (DEC-1, DEC-3) | D5 |

## Facets

| Facet | Criteria | Behaviour | First step lost | Verdict |
|---|---|---|---|---|
| The agent reaches the same M365 data and actions through native commands | AC1, AC4 | Mapped surface, with a parity list for the known tricky cases | — | solved (on paper, story) |
| Token- and cost-efficient output | AC10–AC13, AC11 | Compact lines and stable shapes; defaults and caps unstated | The default `--limit` size, not stated for most commands (PUR-2) | partly |
| Nothing is sent without the user's explicit approval | AC19–AC22 | Dry run by default; `--yes` is an agent-controlled flag; the headless variable is set by no one | An unattended run: the agent adds `--yes` (PUR-1) | partly |
| Sign-in and token reuse across tools | AC5–AC9 | Same file, `client_id` check, atomic write | Another writer (mirror) refreshes with fewer scopes; override with default-client readers (DEC-1, DEC-3) | partly |
| The skill uses only the CLI | AC2, AC3 | SKILL.md rewritten; script and tests removed | — | solved in this repo |
| What the system holds after the change | AC3, NG1 | One TS implementation here, plus `msgraph.js` in public-skills (upstream of the sync, published), plus a cache file both write | The mirror is not retired and is still upstream (DEC-1) | partly: two implementations remain with no follow-up |
| Testability without real Graph | AC24 | Loopback fake-Graph switch; the switch's name is not in the contract | — | solved, except the switch is unnamed |
| Agent can tell failures apart without parsing text | AC8, AC9, D9 | Exit 2 for two different causes | Scope missing vs signed out (DEC-2) | partly |

## Passed on

- arch-lens-design: how the command family is cut (shared Graph client, shape mappers, reuse of `writePrivateJson` and the callback server, where `/callback` versus a no-path redirect matters).
- arch-lens-runtime: retrying 503 on non-idempotent writes (`sendMail`, channel post) may duplicate a send. Also the concurrent writers of `~/.ms_graph_token_cache.json` (atomic rename against the mirror's in-place write), and the trust boundary of `graph get` path validation.

## Not verified

- Whether `auth login` run by an agent through its Bash tool completes before the tool's timeout. Login waits up to 5 minutes for the browser, and Claude Code's Bash default is shorter. To decide it, run `codemie msgraph auth login` from an agent session and time it against the tool's timeout.
- Whether a plugin reinstall on upgrade (`ClaudePluginInstaller.install`) removes `scripts/msgraph.js` while an older `~/.claude/skills/msgraph/SKILL.md` still points at it. That copy is refreshed only by `syncPluginSkills`, on proxy connect or start (`launch-daemon.ts:28`). To decide it, check whether the installer deletes stale files, and whether every launch path re-syncs the skill copies.
- Whether `codemie` is on the agent shell's PATH for every install method. SKILL.md used an absolute node path before; it will now depend on PATH. To decide it, check the installer and npm-prefix layouts, including Windows.
- Whether the "notify skill" that shares the cache (SKILL.md:59) exists and which client id and scopes it refreshes with. It is outside this repo.
- Whether a refresh by the mirror narrows the cached access token to its own scope set. This is inferred from the scope parameter; confirm it against the mirror's refresh call.
