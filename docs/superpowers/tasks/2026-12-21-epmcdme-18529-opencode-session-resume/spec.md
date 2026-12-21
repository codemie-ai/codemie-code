# Spec: `--resume` accepts the banner CodeMie id and a native `ses_*` id (codemie-code, opencode)

Ticket EPMCDME-18529 (GitHub #724). Story: `story.md` (approved). Size M. Numbering: the Jira ticket's AC3 (clear error) and AC4 (tests) are this spec's AC3 and AC4; the story numbers them AC4 and AC7, so each item below carries its story ids.

## Problem

`codemie-code --resume <banner uuid>` is wrapped as `run --resume <uuid>` (`codemie-code.plugin.ts:426-428`), a flag OpenCode `run` lacks, so OpenCode prints its help and exits 1. The same happens with `--resume ses_*` and with an unknown id (manual reproduction log). Neither codemie-code nor opencode implements `resolveResumeOwnership`, so `AgentCLI.ts:545-604` passes the id on as typed. opencode maps `--resume` to `-s` (`opencode.plugin.ts:245-250`), so only a `ses_*` id works there.

## Verified facts

- In a finished codemie-code record, `correlation.agentSessionId` equals the CodeMie `sessionId` (a placeholder). `resolveResumeSession` and `usableNativeId` (`session-ownership.ts:50-56,134-171`) therefore cannot map the id.
- The `ses_*` id is in `sync.conversations.conversationId` (the last conversation sent, `syncProcessor.ts:153,253`) and as keys of `historyIndexByConversation` (insertion order). A normal exit wrote both (real record `completed_2950db9b-…json`). A failed run (`exit(1)`) or an offline run has no `sync` block.
- Time data: the record holds no per-`ses_*` time (`lastSyncAt` belongs to the whole record). OpenCode storage does: `OpenCodeSession.time.updated` and `time.created`, in ms (`opencode-message-types.ts:9-18`). It is read from the sqlite `session` table with `readSessionsFromDb(dbPath, {id})` (`opencode.sqlite-reader.ts:228-277`), and from v1 JSON `storage/session/<project>/ses_*.json` (`opencode.session.ts:153`).
- `codemie-code --session ses_… --task "…"` resumes (reproduction log). `--session` without a task fails with "You must provide a message or a command", because `enrichArgs` wraps it as `run`.
- The OpenCode binary prints `Continue  codemie -s ses_…` on exit (reproduction log), and `docs/COMMANDS.md:482` documents `codemie-opencode -s <id>` as resuming the TUI. This is the only confirmed no-task form. Top-level `--session` was not run and is not relied on.
- `enrichArgs` runs before `transformFlags` (`BaseAgentAdapter.ts:840-850`), and codemie-code has no `flagMappings`. A `-s` that `enrichArgs` emits is final argv, so it does not meet the wrapper's `--silent` meaning of `-s`.
- Storage per agent: `getAgentOpenCodeStoragePath(agentName)` (`opencode.paths.ts:30`). codemie-code uses its private `~/.codemie/opencode-storage`, and opencode uses the user's XDG data home.

## Behaviour

1. **Resolver.** codemie-code and opencode implement `resolveResumeOwnership` through one new shared module in `src/agents/plugins/opencode/`. Each plugin passes its own storage path (`getAgentOpenCodeStoragePath(this.metadata.name)`). opencode-acp overrides it to `{supported: false}` and keeps today's behaviour.
2. **Shared matcher.** The ranked record matcher in `session-ownership.ts` (exact displayed id, usable id, newest file) is exported and used by both `resolveResumeSession` and the new module. claude and agy results do not change.
3. **CodeMie id form.** Match a record of the plugin's own agent name. Candidates are `conversationId` plus every key of `historyIndexByConversation`, each checked against `^ses_[A-Za-z0-9]+$` before it reaches argv. The most recent candidate is the one with the greatest `time.updated` in OpenCode storage. Rules:
   - One candidate: use it, with no storage read.
   - Several: read `time.updated` for each from storage. A candidate with a time beats one without. Equal times: prefer `conversationId`, then the greater id string.
   - No candidate has a time (storage absent, unreadable, or none of them found there): use `conversationId`, else the greater id string. This is sync order, a weaker proxy, used only as the fallback.
   - Limits: `time.updated` is when OpenCode last wrote the session, so a session touched later by something other than the user counts as newer. A candidate deleted from storage is skipped.
   - No candidate at all: AC3 (b).
4. **`ses_*` form.** A record of the same agent that holds the id proves it. The result is known and owned, and storage is not read, so a locked or missing storage does not affect it. Otherwise OpenCode storage is checked read-only through the existing sqlite and v1 JSON readers. Found there means known but not owned. Storage absent, or read and lacking the id, means not found. Storage that exists but cannot be read (locked, permission, corrupt) means a storage-access error.
5. **Result values** (`ResumeOwnershipResult`, `core/types.ts:763`). The resolver never throws, because `AgentCLI.ts:557` turns a throw into pass-through.

   | Case | supported | owned | Outcome |
   |---|---|---|---|
   | Own record, not external resume | true | true | resume |
   | External-resume record | true | false | existing prompt, external origin, not ingested |
   | `ses_*` in storage only | true | false | same prompt |
   | Matches nothing, or storage absent | true | false + not-found | AC3 (a), exit 1 |
   | Record without a usable `ses_*` id | true | false + not-found | AC3 (b), exit 1 |
   | Storage exists but cannot be read | true | false + error | AC3 (c), exit 1 |
   | opencode-acp | false | - | unchanged |

   `ResumeOwnershipResult` gains one optional failure field carrying the message. `AgentCLI` checks it before the prompt and before the external-origin env is set, prints the message and exits 1. Nothing starts and nothing is ingested.
6. **Launch (codemie-code).** `enrichArgs` handles `--resume <ses_*>` itself, with no `flagMappings` entry. With `--task`, or with a bare message (`--resume X "hello"`), it emits `run --session <id> <message>`. With neither, it emits top-level `-s <id>` (the TUI, the confirmed form). An owned subcommand keeps its existing branch. opencode keeps its `-s` mapping.

## Acceptance criteria

- AC1: `--resume <banner CodeMie id>` of a finished session resumes its OpenCode session in codemie-code and opencode, with no help text. Precondition: the run's conversation sync completed. When the run used several sessions, the one with the latest OpenCode `time.updated` is resumed (Behaviour 3). (story AC1, AC3)
- AC2: `--resume <ses_*>` resumes that session in codemie-code (interactively as `-s <id>`, with a message as `run --session <id> <message>`) and in opencode, and is never passed on as `--resume`. (story AC2, AC3)
- AC3: The command exits 1, prints no OpenCode help, and starts no session, with one of three distinct messages. (a) `No session found for id <id>`. (b) `Session <id> exists but has no recorded OpenCode session id (its conversation did not finish syncing), so it cannot be resumed by this id`. (c) `OpenCode storage at <path> cannot be read (<reason>), so id <id> cannot be checked`. This applies to codemie-code and opencode only. (story AC4)
- AC4: Unit tests cover both id forms and the unknown id for codemie-code and for opencode. They also cover: one test per row of the Behaviour 5 table, including AC3 (c) for a locked or unreadable storage and an own-record `ses_*` hit that resolves with storage unreadable; a record with two `ses_*` ids where the older id is `conversationId` and is listed last in the map, and storage times show the other is newer, proving recency and not key or sync order; the no-time fallback and the equal-time tie-break; each plugin against its own storage path; `--resume` with `--task`, with a bare message and with an owned subcommand; and an opencode-acp regression. (story AC7)
- AC5: `--resume` with no value still gives "--resume requires a session id". (story AC5)
- AC6: claude, agy, codex, gemini, opencode-acp and other agents behave as before. (story AC6)

## Limitation

A session whose conversation sync never completed (offline, sync off, crash, failed run) has no `ses_*` id in its record. Resuming it by CodeMie id gives the AC3 (b) error. Its `ses_*` id still resumes through OpenCode storage.

## Non-goals

- NG1: The banner keeps printing the CodeMie id. (story NG1)
- NG2: No resume for agents other than codemie-code and opencode. opencode-acp is unchanged and covered by regression tests only. (story NG2)
- NG3: No listing or browsing of resumable sessions. (story NG3)
- NG4: No search of OpenCode storage by working directory or time to find a session for the CodeMie-id form. Storage is read only for the ids the record names.
- NG5: No change to session hooks, and no new data written to records.
- NG6: Plain `--session` of codemie-code without `--resume` keeps today's behaviour, including the "You must provide a message or a command" failure when no task is given.

## Decisions

- D1: codemie-code and opencode, with opencode-acp keeping today's behaviour, over codemie-code only — user
- D2: Unknown id gives a clear error and a non-zero exit, over pass-through or a new session — user
- D3: CodeMie id resolved from the record's `sync.conversations` fields, over a storage search or hook changes — user
- D4: Lookup goes through `resolveResumeOwnership`, over a flag-mapping-only fix
- D5: The banner stays unchanged over showing the `ses_*` id
- D6: Native `ses_*` validated against stored records and read-only OpenCode storage, over records only — user
- D7: A new shared lookup module that uses the exported matcher, over changing `resolveResumeSession` or copying its rule
- D8: The not-found signal is an optional field on `ResumeOwnershipResult`, over a throw (the hook swallows throws)
- D9: codemie-code `--resume` without a message emits top-level `-s <id>` from `enrichArgs`, over `--session`, which is untested at top level
- D10: Own record is owned, external-resume record and storage-only id are not owned and go through the existing prompt, over treating all found ids as owned
- D11: Storage that exists but cannot be read gives its own error, exit 1, over passing the id through unverified; absent storage stays not found
- D12: "Most recent" of several `ses_*` ids is the greatest `time.updated` in OpenCode storage, with `conversationId` as the tie-break and fallback, over sync or key order
- D13: opencode-acp resolver returns `{supported: false}`, over inheriting the resolver
- D14: An own-record `ses_*` hit resolves without reading storage, over always checking storage

## Risks

- Top-level `-s <id>` was seen in the binary's own exit hint but not run. A manual run belongs in the plan's first step.
- D11 is stricter than today: a valid `ses_*` that is not in a stored record, with OpenCode holding the database locked, now fails with AC3 (c) instead of passing through.
- Recency by `time.updated` can pick a session OpenCode touched later without the user. With no storage time the fallback is sync order.
- Read-only SQLite open under a live WAL writer, and `loadRecords` time on a large sessions folder, are unmeasured.
