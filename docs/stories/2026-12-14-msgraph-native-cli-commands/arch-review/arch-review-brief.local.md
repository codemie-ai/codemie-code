# Architecture review: native `codemie msgraph` CLI commands (story)

**Recommendation: request changes.** Confidence: medium. Only the intent lens runs on a story review, and it ran.

## Verdict

The story mostly solves the problem it was written for. The command surface, the stable output shapes and the dry-run routine give the agent cheaper output and a single implementation in this repository. The exception is the promise that nothing is sent without the user's approval. It holds only when someone exports a variable that no part of CodeMie sets, so in an unattended run (`--task`, `--silent`, no prompts) an agent can add `--yes` itself and send. That finding is high. Six medium points are each a one-line edit to the contract. One of them needs an answer from the requester: who retires the public-skills copy of the old script.

No common root: the findings do not trace back to one shared decision. The shared token file sits behind two of them (AR-2, AR-3), but changing it would remove only one kind of problem.

## Findings

### AR-1 (high): nothing tells a command that the run is unattended, so the headless refusal never switches on
*Write safety (every command that changes data)*

A user starts `codemie claude --task "answer the vendor thread and tell the team in Teams"` and walks away. The agent gets the dry run, has nobody to show it to, adds `--yes`, and the mail and the Teams post go out unseen. This follows from the requester's decision D2: "Dry run unless `--yes` for every write; refused under `CODEMIE_MSGRAPH_HEADLESS` (drafts allowed)".

The refusal works only through `CODEMIE_MSGRAPH_HEADLESS`, and I confirmed that no code sets it. The launcher already knows when a run cannot ask anyone (`types.ts:864`, `AgentCLI.ts:991`), but it passes only `CODEMIE_AGENT` to the agent's processes (`BaseAgentAdapter.ts:736`). That variable is also set in interactive sessions, so it cannot mean "unattended". AC19 and AC20 can both pass while the promise fails.

- **Plan 1, recommended (revisit how D2 is triggered):** in the runs the launcher already treats as unable to ask (`--task`, `--silent`, `CODEMIE_NO_PROMPTS=1`), it exports `CODEMIE_MSGRAPH_HEADLESS=1`. The variable stays available as a manual override. Add an AC: given `codemie claude --task …`, `mail send … --yes` exits 3 and sends nothing, while `mail draft` still succeeds. It costs one sentence in D2, one in the headless row and one AC.
- **Plan 2 (keep D2 as written):** document that users must export the variable themselves. Every user who does not know about it stays exposed, and adding the launcher export later changes behaviour that people will have come to rely on.

### AR-2 (medium): other programs write the shared token file without the client id, so an overridden client id makes sign-in flip back and forth
*Decisions (D5, D8)*

A user sets `CODEMIE_MSGRAPH_CLIENT_ID` and also uses the public msgraph skill. Each tool in turn reports them as signed out and opens the Microsoft sign-in, and each sign-in breaks the other tool. This follows from the requester's decision D5 (same file, add `client_id`) and the PO's decision D8 (environment override).

The public-skills script writes the same file with the default client id hard-coded, no `client_id` field, and a plain non-atomic write (`public-skills msgraph.js:42, :57, :179`). AC5 accepts a file that has no `client_id`. Minimal change: in D5/AC7, accept a token without `client_id` only when the configured client is the default, and treat an unreadable or partly written file as signed out. In D8, state that with an override the file is still shared and other tools will need their own sign-in.

### AR-3 (medium, needs the requester): the public-skills mirror stays upstream and keeps the old script, with no follow-up named
*Out of Scope (NG1)*

On release day nothing changes for a CodeMie user. The next routine "sync msgraph with codemie-public-skills" (the last one was commit `9510b61d`) would bring the `node …/msgraph.js` examples back. Meanwhile, users of the public skill keep a version that sends immediately and asks for fewer scopes (`Mail.ReadWrite` is missing). This follows from the requester's decision D1, "the public-skills mirror is retired separately". D1 reverses the direction of the existing sync without saying so. Minimal change: state in D1 that the bundled skill becomes the source and is no longer synced from public-skills, and name the follow-up in NG1. The question for the requester is in Open questions.

### AR-4 (medium): exit code 2 covers two failures that need different fixes
*Global behaviour (every command)*

The agent hits a scope the tenant has not granted, sees exit 2, and asks the user to run `auth login`. The user signs in and the command fails again, because only a tenant admin can fix it. This follows from the PO's decision D9. Minimal change: name the `error.code` values (for example `not_signed_in` and `scope_not_granted`), and require in AC9 that the hint says whether `auth login` can help.

### AR-5 (medium): the token-saving goal has no criterion that fails on an expensive default
*Command surface*

The agent asks for the week's calendar without `--limit` and gets hundreds of lines back, which is the cost the change was meant to remove. Only `search` (10) and `people find` (8) state a default, no hard maximum is stated anywhere, and AC10 checks the format but not the size. Minimal change: add a column with each command's default and hard maximum (the analysis lists Echo's: calendar 500, chat messages 400, chats 50, drive 200, people 25). Extend AC10 so that a command run without `--limit`/`--all` prints no more than its default.

### AR-6 (medium): retrying 503 on every command can send a message twice
*Global behaviour (every command)*

The user approves a mail to a client. Graph accepts it but answers 503, the command retries, and the client receives the mail two or three times. A 429 is a refusal before anything is processed, so retrying it is safe. A 503 on a send may come after Graph has already accepted the message. This is likely but not shown: it would be shown by a 503 that arrives after a delivered send. Minimal change: in the retries row and in AC23, retry 503 only for reads. A write that gets 503 is reported, with a hint to check Sent Items or the chat, and is not sent again.

### AR-7 (medium): AC11 and AC15 contradict each other for `graph get`
*Acceptance Criteria*

AC11 forbids every raw Graph field in `--json` output, and AC15 requires `graph get` to print Graph's JSON. An implementer who follows AC11 removes `@odata.nextLink`, and the agent can never get past the first page. Minimal change: add to AC11 "(except `graph get`, which prints Graph's JSON as returned)".

## Decided by the requester

- AR-1 questions D2 (headless refusal through `CODEMIE_MSGRAPH_HEADLESS`). When D2 was decided, the question did not mention that nothing sets the variable.
- AR-2 questions D5 (keep the shared file and add `client_id`) together with the PO's override decision D8.
- AR-3 questions D1/NG1 ("the mirror is retired separately"). When D1 was decided, the question did not mention that the mirror is the upstream of the sync.

## For the plan

None.

## Also noted

- The technical analysis calls the mirror "byte-identical". It is not: its scope list lacks `Mail.ReadWrite`.
- The analysis names `canPromptUser()` as the only signal that no user is present. It misses the launcher's own no-prompt notion, which covers `--task` and `--silent`. That notion is what AR-1 builds on.
- The fake-Graph test switch in AC24 has no name in the contract. Naming it would let the skill and the tests refer to it.

## Decision register

| Verdict | Decision | Who | Note |
|---|---|---|---|
| Reconsider | D2: dry run unless `--yes`; refusal through `CODEMIE_MSGRAPH_HEADLESS` | user | **Bears on the purpose**, which is no send without approval. The requester has to decide whether the launcher switches the refusal on in unattended runs (AR-1). |
| Reconsider | NG1: the mirror keeps its `msgraph.js` until it is "retired separately" | user (via D1) | No owner, no date and no end state. The mirror stays the upstream of the sync (AR-3). |
| Acceptable, with a risk | D1: `msgraph.js` removed here; the skill calls only `codemie msgraph` | user | Holds for this repository; the risk sits in NG1. |
| Acceptable, with a risk | D4: compact output, stable shapes, `--fields`, `--limit` | user | Defaults and maximums are not stated (AR-5); AC11 contradicts AC15 (AR-7). |
| Acceptable, with a risk | D5: same token file, adds `client_id`, atomic write, mode 0600 | user | Other writers of the file are not covered (AR-2). |
| Acceptable, with a risk | D8: client id and tenant overridden by environment variables | PO | Conflicts with other writers that use the default client (AR-2). |
| Acceptable, with a risk | D9: exit codes 0/1/2/3 | PO | Code 2 covers two causes (AR-4). |
| Acceptable, with a risk | Retry 429/503 on every command | PO (contract) | Not safe for sends (AR-6). |
| Acceptable, with a risk | Plain token file shared by several programs | existing code | Holds while the token shape, client and scopes agree. |
| Sound | D3, D6, D7, NG2, NG3, NG4, NG5, NG6 | user / PO | — |

## Open questions

1. Who retires the public-skills msgraph copy, and by when? Which end state do you want: its SKILL.md points to `codemie msgraph`, or the copy is frozen? (AR-3, for the requester)
2. Do ACP sessions, where a user is present in the IDE, count as unattended for the write refusal? Or does the refusal apply only to `--task`, `--silent` and `CODEMIE_NO_PROMPTS` runs? (AR-1)

## Not verified

- Whether a refresh by the mirror, which asks for fewer scopes, narrows the cached token. Echo's reference says a token carries all consented scopes, which argues against it. To check, refresh through the mirror and decode `scp`.
- Whether `auth login` run from an agent's shell tool finishes before the tool times out. Login waits up to 5 minutes for the browser. To check, time it from an agent session.
- Whether an upgrade leaves `~/.claude/skills/msgraph/SKILL.md` pointing at the removed script until the next proxy connect or start re-syncs it. To check, see whether the plugin installer deletes stale files and whether every launch path re-syncs.
- Whether `codemie` is on the agent shell's PATH for every install method, including Windows and user-local npm prefixes.
- Whether the "notify skill" that shares the token file exists, and which client and scopes it uses.
