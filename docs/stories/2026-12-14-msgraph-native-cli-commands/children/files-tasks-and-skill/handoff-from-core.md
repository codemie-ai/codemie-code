# Handoff from EPMCDME-19073 (core and communication) to EPMCDME-19074

What the core ticket left for this one to build on. Paths are under `src/cli/commands/msgraph/` unless they say otherwise.

## Seams to reuse (do not re-create)

| Need | Use | Where |
|---|---|---|
| Register a new group | One `registerXGroup(parent, deps)` per file, one small `addX` function per subcommand; add the call to the list | `index.ts:34-42`, e.g. `groups/teams.ts` |
| Token, scope check, Graph client | `createRuntime(deps)` then `await authorise(rt, needs)`; type the deps as `GroupDeps` | `runtime.ts:29`, `runtime.ts:40` |
| Paths and OData values | `encodeSegment` (refuses empty and dot-only segments), `odataString`, `buildTarget`, `validateNextLink` | `graph/target.ts:20`, `:27`, `:98` |
| List output, `--json/--fields/--limit/--all/--page` | `registerShaper` + `declareCommand`, then `resolveListFlags`, `resolveListTarget`, `emitList`. Set `$top` with `pageTop(limit, max)` so a page ends on the limit: `page()` gives no `--page` token for a page it cut part way | `output.ts`, `graph/send.ts` `page()` |
| Terminal safety | Write through the sink, never `process.stdout` directly: `processSink` drops control characters from text written by others | `output.ts` `processSink` |
| Drive items (AC3, AC6) | `shapeDriveItem`; its `ref` is already `drives/<d>/items/<i>`, and `search --in files` emits the same form | `groups/drive-item.ts:22` |
| Writes (AC7) | `runWrite` gives the dry run, `--yes`, and the headless refusal (exit 3). Put sign-in and scope checks in `validate`: they run only with `--yes`, after the headless refusal, so a preview needs no write permission. `would` may be async and may GET what the write targets, as `calendar respond` does | `write.ts` `runWrite` |
| Upload session (AC5) | `uploadFileInChunks`: chunks are multiples of 320 KiB as OneDrive requires; refuses a file that shrinks mid-upload. Returns the last response, which for a drive upload is the drive item | `graph/upload.ts:12`, `:29` |
| Download (AC4) | `rt.client.download(url)` then `writeLocalFile(path, data, { force })`, which never replaces an existing file without `force` | `graph/send.ts:325`, `write.ts:114` |
| Dates | `parseInstant`, `parseDay`, `parseWallTime`, `parseDays`: strict, so `2026-02-30` is refused instead of rolling over | `time.ts` |
| Errors | `MsgraphError` (extends `CodeMieError`), `invalidInput`, and `graphStatus(error)` for the HTTP status; never parse the message | `errors.ts:65` |
| Tests | The fake Graph harness: `startFakeGraph`, `spawnMsgraph` | `tests/helpers/fake-graph.ts:57`, `:187` |

## Rules the core follows

- A group imports only shared modules, never another group. A large group splits into its own helper file (`teams-shape.ts`, `mail-write.ts`).
- Functions stay under 50 lines where practical, and none over 100; files under 500 lines.
- A write that fails before its Graph call says "nothing was sent", not "outcome unknown". Only a write cut off in flight reports an unknown outcome.
- The token already carries `Files.ReadWrite`, `Sites.ReadWrite.All`, `Notes.ReadWrite`, `Tasks.ReadWrite` and `Group.Read.All`, so planner, todo, onenote and drive need no new scope.

## Planner (AC8)

A Planner PATCH needs the task's `@odata.etag` in `If-Match`. Answer a 412 with a clear conflict message and a hint to re-read the task; never retry with a fresh etag. `send` does not retry a write on 412.

## Known gaps carried over

- `teams members <team>` returns member ids only. With the requested scopes, Graph hides user names on `/groups/{id}/members` (`User.ReadBasic.All` is not requested), and `/teams/{id}/members` answers 403 (it needs `TeamMember.Read.All`). `msgraph.js` has the same gap. `--chat` members are complete.
- The mail `auth` verdict is `pass | fail | none` only: `internal` was never checked against a live mailbox.
- The success path of the meeting transcript download was not exercised against live Graph.
- `meetings transcript` and `meetings insights` find a meeting through `/me/onlineMeetings`, so they serve only meetings the user organised, as `msgraph.js` does. An attendee gets an error that says so and suggests asking the organiser. Attendee access would need another Graph path and was left out of this story.

## When removing `msgraph.js` (AC10, AC11)

The token cache `~/.ms_graph_token_cache.json` and its `client_id` stay as they are: the native sign-in reads and writes the same file, so users who signed in with `msgraph.js` stay signed in.
