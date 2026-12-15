# msgraph files, notes, tasks and skill migration (EPMCDME-19074) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `drive`, `sharepoint`, `onenote`, `planner` and `todo` to `codemie msgraph`, move the bundled msgraph skill onto them and delete `msgraph.js`.

**Architecture:** There is one streaming byte path: `client.download` feeds `writeLocalFile`, which sits on a save core extracted from `sdk/hosted/download.ts`. There is one write gate, with an `--if-match` precondition. Five `registerXGroup` files sit on non-group helpers (`drive-location.ts`, `drive-transfer.ts`, `drive-walk.ts`, `task-item.ts`, `users.ts`). `M/` = `src/cli/commands/msgraph/`.

**Tech Stack:** TypeScript ESM, commander, Node fetch/streams, Vitest.

**Spec:** `docs/superpowers/tasks/2026-12-15-msgraph-files-tasks-and-skill/spec.md` (code facts: `technical-analysis.md` beside it).

## Global Constraints

- ES modules with `.js` imports, `@/` alias, no `any`, explicit return types on exports. Failures are `MsgraphError`/`invalidInput`; debug output goes through `logger.debug` only. Functions stay under 50 lines and files under 500.
- Groups never import each other; shared code lives in non-group files.
- Single-PUT ceiling 4,000,000 bytes; drive-upload chunks 4 × 320 KiB = 1,310,720 bytes.
- `drive download`, `drive upload` and `sharepoint download` run under the transfer limit: 570 s (`MSGRAPH_TRANSFER_TIMEOUT_MS`), 60 s idle. Every other command keeps 100 s.
- Caps: `drive list`/`sharepoint list` 50, 200 per folder, `--recursive --max` default 50, at most 1000. `planner tasks`, `todo tasks`, `onenote pages` 10/200. Other lists 20/200.
- Shapes:
  - drive item `id,name,folder,size,at,by,url,ref`
  - task `id,title,status,due,assignees,bucket,list,url`
  - site/library `id,name,url`
  - notebook/section `id,name,at`
  - page `id,title,at,url` (+`text` on read)
  - plan `id,title`; bucket `id,name`; To Do list `id,name`
- Exit codes are 0/1/2/3. The new error code `conflict` exits 1.
- Verification (SentinelOne host): only `npx vitest run <the task's test files>`, `npx tsc --noEmit` and `npx eslint <changed files>`. Never the full suite. `npm run build` runs once, in Task 17.
- Commits: no commit steps. The calling flow commits using the repository's Conventional Commits convention.
- Unit tests follow `M/__tests__/teams.test.ts:40-58` (`registerXGroup` with `{env, sink, fetch, tokens}`). A streamed body is `new Response(new ReadableStream(…))`.

## Review Focus

1. ETags such as `W/"JzEtVGFzayBAQEA=",1` must survive the shell quoting of the dry run's `next` command (Task 5).
2. Paths with spaces, `#`, `%`, `?` or non-ASCII characters are encoded segment by segment (Task 6).
3. `drive download report.docx` (a root-level name with no `/`) is read as an id. Its 404 hint suggests `/report.docx` (Task 8).
4. Office files whose bytes differ from the metadata `size`, and answers with no Content-Length: the byte check uses only Content-Length (Task 8).
5. A 0-byte file uploads by single PUT; the session path refuses empty files (Task 9).

---

### Task 1: Shared safe save core

Test-first: yes — `never replaces a file that appears during the transfer` fails until the link commit exists.

**Files:** Create `src/utils/safe-save.ts`, `src/utils/__tests__/safe-save.test.ts`. Modify `src/cli/commands/sdk/hosted/download.ts:21-99,176-335` and `src/cli/commands/sdk/hosted/__tests__/download.test.ts` (imports, plus `:257-295`).

**Produces:**
```ts
export interface CreatedFile { path: string; dev: number; ino: number }
export interface SaveSource { stream: Readable; contentLength?: number }
export interface SaveOptions { force: boolean; signal?: AbortSignal; created?: Set<CreatedFile> }
export class TargetExistsError extends ConfigurationError {}
export class DownloadSizeMismatchError extends CodeMieError {}          // moved
export function isUnsafeName(name: string): boolean;   // empty, '.', '..', '/', '\', control char
export function isPortableName(name: string): boolean; // no leading dot, no ':', not a device name
export async function saveStream(source: SaveSource, target: string, opts: SaveOptions): Promise<number>;
export function trapSignals(onForcedExit?: () => void): SignalTrap;     // moved
export function removeCreatedSync(file: CreatedFile): void;             // moved
```

- [ ] Write failing tests:
  - `refuses a target that exists before the transfer`: TargetExistsError, and the stream is never read.
  - `never replaces a file that appears during the transfer`: the original content is unchanged and no `.codemie-download-*.tmp` is left.
  - `falls back to an exclusive reservation when link is unsupported`: mock `link` to reject with `EPERM`, using dynamic-import mocking.
  - `refuses a stream shorter than contentLength`: the folder is left empty.
  - `removes the temp file on abort`
  - `force renames over an existing file`
- [ ] Run them. Expected: FAIL (the module is missing).
- [ ] Move the core out of hosted `download.ts`. Without `force`:
  - lstat pre-check
  - write a `wx` temp file in the target folder, through the byte counter
  - compare the byte count with `contentLength` when one was given
  - commit with `link(temp, target)`, then unlink the temp file
  - `EEXIST` → TargetExistsError
  - `EPERM|ENOTSUP|EOPNOTSUPP|ENOSYS|EXDEV|EMLINK` → reserve the target `wx`, then rename the temp file over it

  With `force`, rename. Hosted `saveDownload` becomes a wrapper over `saveStream`. It re-exports the moved symbols and keeps its messages, exit 130 and the refusal before the download. Hosted's test cases at `:257-295` now expect one created file during the transfer instead of two.
- [ ] Run `safe-save.test.ts` and the hosted `download.test.ts`. Expected: PASS.

### Task 2: Streaming `client.download`

Test-first: yes — `streams chunks to the consumer without buffering`.

**Files:** Modify `M/graph/send.ts:62-71,176-229,335-362`. Test `M/__tests__/send.test.ts` (the download cases near `:319`).

**Produces:**
```ts
export interface DownloadBody { chunks: AsyncIterable<Uint8Array>; contentLength?: number }
download(url: URL, consume: (body: DownloadBody) => Promise<void>): Promise<void>;
```

- [ ] Write failing tests:
  - `streams chunks to the consumer without buffering`: 3 chunks; `contentLength` comes from the header.
  - `retries a 429 then a 503 on the first hop before any byte`: the consumer is called once and `sleep` gets the Retry-After value.
  - `a stall mid-body fails as a timeout`
  - `an error from the consumer surfaces unchanged`
  - The existing redirect and bearer-on-first-hop cases keep passing.
- [ ] Run them. Expected: FAIL.
- [ ] Give `attempt` an optional consumer:
  - On a 2xx it passes an async iterator over `reader.read()` that re-arms the idle timer on each chunk.
  - Non-2xx bodies are still buffered.
  - When the controller was aborted, the existing timeout/deadline mapping applies. Otherwise the consumer's error propagates as it is.

  `download` retries 429/503 on the bearer hop only, using `retryAfterMs`, `waitBeforeRetry` and `MAX_TRIES`.
- [ ] Run them. Expected: PASS.

### Task 3: `writeLocalFile` on the core; download target and name check

Test-first: yes — `a stream that fails midway leaves nothing at the target`.

**Files:** Modify `M/write.ts:117-161` and `M/groups/meetings.ts:158` (pass `forceFlag: true`). Test `M/__tests__/write.test.ts`.

**Consumes:** Task 1 (`saveStream`, `trapSignals`, the predicates) and Task 2 (`DownloadBody`).

**Produces:**
```ts
export async function writeLocalFile(target: string, data: string | Uint8Array | DownloadBody, options?: { force?: boolean; forceFlag?: boolean }): Promise<number>;
export function checkMetadataName(name: string | undefined): string;
export async function resolveDownloadOut(out: string | undefined, cwd: string): Promise<{ folder: string; file?: string }>;
export function downloadTarget(out: { folder: string; file?: string }, metadataName: string | undefined): string;
```

- [ ] Write failing tests:
  - `checkMetadataName` refuses each of `''`, `.`, `..`, `a/b`, `a\b`, `a:b`, `a\u0007b`, `.env`, `CON`, `nul.txt`, `COM1`, `claude.md`, `CLAUDE.local.md`, `agents.md` and `Gemini.MD` with `invalid_input`. Its hint contains "rename the item or copy it by hand". `report.docx` passes.
  - `resolveDownloadOut`: an existing folder takes the metadata name; a file path is kept; a path outside cwd and a missing folder are refused.
  - The writer:
    - a stream that fails midway leaves nothing
    - an existing file is refused, exits 1 and is left unchanged; the message names `--force` only when `forceFlag` is set
    - a failing buffer write leaves no partial file (the meetings path)
    - `process.emit('SIGINT')` during a stream leaves no temp file and releases the trap
- [ ] Run them. Expected: FAIL.
- [ ] Implement. The writer turns any input into a `SaveSource` and holds `trapSignals` (cleanup through `removeCreatedSync`) while it runs. Errors map as follows:

  | Error | Becomes |
  |---|---|
  | TargetExistsError | `invalid_input` |
  | DownloadSizeMismatchError | `graph_error` "The download is incomplete; nothing was saved." |
  | abort | `graph_error` "The transfer was interrupted; nothing was saved." |
  | PathSecurityError | `invalid_input` |

  The metadata-name check is `isUnsafeName`, then `isPortableName`, then the agent-file list.
- [ ] Run them. Expected: PASS. `meetings-people.test.ts` also passes.

### Task 4: Transfer limit and `cwd` seam

Test-first: yes — `a transfer that keeps receiving data runs past the command limit`.

**Files:** Modify `M/env.ts:15-20,40-42,91-92` and `M/runtime.ts:14-34`. Test `M/__tests__/env.test.ts` and a new `M/__tests__/transfer-limit.test.ts`.

**Produces:**
- `MsgraphEnv.transferTimeoutMs`, default 570_000, set by `MSGRAPH_TRANSFER_TIMEOUT_MS`
- `createRuntime(deps, options?: { transfer?: boolean })`: `transfer` swaps in `transferTimeoutMs` as `totalTimeoutMs`
- `GroupDeps.cwd?: string`, defaulting to `process.cwd()`

- [ ] Write failing tests. Use env values TOTAL=100, TRANSFER=400 and REQUEST=60 ms, with a fetch that sends a chunk every 20 ms:
  - A 200 ms stream succeeds under `transfer` and fails with the time limit without it.
  - A 600 ms stream stops with a structured `graph_error`.
  - `createRuntime(deps)` keeps `totalTimeoutMs`.
  - The default is 570000 and the variable overrides it.
- [ ] Run them. Expected: FAIL.
- [ ] Implement.
- [ ] Run them. Expected: PASS.

### Task 5: Write-gate precondition, `conflict`, `checkAt`

Test-first: yes — `a --yes run without --if-match is refused before validate`.

**Files:** Modify `M/errors.ts:9-23` and `M/write.ts:163-201`. Test `M/__tests__/write.test.ts`.

**Produces:**
```ts
// WriteGateOptions additions
precondition?: { given: string | undefined; command: readonly string[] }; // would() returns ifMatch: string
checkAt?: string; // replaces the hint of an outcomeUnknown error thrown by perform
export function shellQuote(value: string): string;
export function asConflict(error: unknown, statuses: readonly number[], hint: string): unknown;
```

- [ ] Write failing tests:
  - A dry run with a precondition prints `would.ifMatch`. Its `next` is `DRY_RUN_NEXT` + ` Run: codemie msgraph <quoted command> --yes --if-match <quoted value>`.
  - `shellQuote('W/"JzEtVGFzayBAQEA=",1')` is `'W/"JzEtVGFzayBAQEA=",1'`, and `it's` becomes `'it'\''s'`.
  - `--yes` with no `given`: exit 1, hint "Run the command without --yes first; it prints the --if-match value.", and neither `validate` nor `perform` is called.
  - Headless plus `--yes` with no `given`: `write_refused`, exit 3.
  - `checkAt` replaces the hint.
  - `conflict` exits 1.
- [ ] Run them. Expected: FAIL.
- [ ] Implement. The precondition check runs after the headless refusal. `OUTCOME_UNKNOWN_HINT` and `calendar respond` stay unchanged.
- [ ] Run them. Expected: PASS.

### Task 6: Drive location and `<ref>` resolver

Test-first: yes — `maps the three <ref> forms to item paths`.

**Files:** Create `M/groups/drive-location.ts` and `M/__tests__/drive-location.test.ts`.

**Produces:**
```ts
export type DriveLocation = { kind: 'me' } | { kind: 'drive'; id: string } | { kind: 'site'; id: string };
export function driveBase(loc: DriveLocation): string;                // /me/drive | /drives/{id} | /sites/{id}/drive
export function pathTarget(loc: DriveLocation, path: string): string; // `${base}/root:/a/b:`, or `${base}/root` for '' or '/'
export function itemTarget(loc: DriveLocation, id: string): string;   // `${base}/items/{id}`
export function resolveRef(ref: string): { target: string; form: 'ref' | 'path' | 'id' };
export function siteTarget(site: string): string;                     // /sites/{id} | /sites/{host}:/{path}
export function withDriveId<T extends RawDriveItem>(items: T[], driveId: string): T[];
```

- [ ] Write failing tests:
  - `drives/d1/items/i1` → `/drives/d1/items/i1`; `/Docs/a b.docx` → `/me/drive/root:/Docs/a%20b.docx:`; `ABC` → `/me/drive/items/ABC`.
  - `Q4 #1/100%/résumé?.docx` is encoded per segment with `encodeSegment`, and a `..` segment is refused.
  - `contoso.sharepoint.com:/sites/Team` → `/sites/contoso.sharepoint.com:/sites/Team`.
  - `withDriveId` fills only a missing `parentReference.driveId`.
- [ ] Run them. Expected: FAIL.
- [ ] Implement.
- [ ] Run them. Expected: PASS.

### Task 7: Task shape, due rule, shared user lookup

Test-first: yes — `a due at 00:00 UTC is a plain date`.

**Files:** Create `M/groups/task-item.ts`, `M/users.ts` and `M/__tests__/task-item.test.ts`. Modify `M/time.ts`, `M/groups/calendar.ts:83-94` and `M/groups/teams.ts:75-79` (import the moved `lookupUser`).

**Produces:**
```ts
export function isoDay(dateTime: string): string; // time.ts
export function dueValue(raw: string | { dateTime?: string; timeZone?: string } | null | undefined): string | null;
export function fmtDue(due: string | null): string; // a day as it is, otherwise fmtZoned
export async function lookupUser(rt: Runtime, email: string): Promise<{ id: string; displayName: string }>; // users.ts
export const TASK_FIELDS: readonly string[];
export interface TaskRecord { id: string | null; title: string | null; status: string | null; due: string | null; assignees: string[]; bucket: string | null; list: string | null; url: string | null; description?: string | null }
export function fromPlanner(raw: RawPlannerTask, names: { plan: string; buckets: ReadonlyMap<string, string> }): TaskRecord;
export function fromTodo(raw: RawTodoTask, listName: string): TaskRecord;
// registers shapers 'task' (TASK_FIELDS) and 'planner task' (TASK_FIELDS + description)
```

- [ ] Write failing tests:
  - `dueValue('2026-11-21T00:00:00Z')` and `{dateTime:'2026-11-21T00:00:00.0000000',timeZone:'UTC'}` both give `'2026-11-21'`.
  - `'2026-11-21T10:00:00Z'` gives `'2026-11-21T10:00:00.000Z'`, and its `fmtDue` equals `fmtZoned(new Date(...))`.
  - `percentComplete` 0, 25, 100 → `notStarted`, `inProgress`, `completed`.
  - The bucket name falls back to its id; `assignees` are the assignment keys.
  - To Do tasks have `bucket` null and `list` set to the list name.
  - `--fields description` is accepted only by `planner task`.
- [ ] Run them. Expected: FAIL.
- [ ] Implement. `url` comes from `webUrl`, or is null. Calendar's `edge`/`lastDay` use `isoDay`, and its output does not change.
- [ ] Run `task-item.test.ts`, `calendar.test.ts` and `teams.test.ts`. Expected: PASS.

### Task 8: `drive` group (list, info, download)

Test-first: yes — `download fails midway and leaves the folder empty`.

**Files:** Create `M/groups/drive.ts`, `M/groups/drive-transfer.ts` and `M/__tests__/drive.test.ts`. Modify `M/index.ts:34-42` (register the group).

**Produces:**
- `getItem(rt, ref): Promise<RawDriveItem & { target: string }>`
- `downloadItem(rt, item, out, cwd): Promise<{ saved_to: string; bytes: number; ref: string | null; name: string }>`

Both live in `drive-transfer.ts`, so sharepoint can use them. The caller must pass a runtime built with `createRuntime(deps, { transfer: true })`. Read scopes are any-of `Files.Read`, `Files.ReadWrite`.

- **`list [path]`** is declared at 50/200, uses `$top` from `pageTop(limit, 200)` and a page token. When an item lacks `driveId`, one `GET /me/drive?$select=id` feeds `withDriveId`.
- **`info <ref>`** prints a single item the way `calendar.ts:225-235` does.
- **`download <ref> [--out]`** has no `--force`. It uses the transfer runtime, and `--out` is resolved before any request. Folders and unsafe names are refused before `/content`. The body goes through `client.download(…, async (b) => { bytes = await writeLocalFile(target, b); })`. JSON output is `{saved_to, bytes, ref, name}`; text is `Saved <path> (<n> bytes)`. A 404 on an id-form ref gives the hint `give a OneDrive path such as /<ref>`.

- [ ] Write failing tests, using `deps.cwd` set to a temp dir:
  - The three ref forms resolve the same item for `info` and `download`.
  - A stream that errors after 2 chunks leaves the folder empty.
  - An existing target is left untouched and the command exits 1.
  - Unsafe names and folders never reach `/content`.
  - A stall past REQUEST fails and leaves no file; data still arriving past TOTAL succeeds under the transfer runtime.
  - A 429 on the first hop is retried.
  - `list` refs are non-null, using one `/me/drive` read.
  - `download report.docx` returns the 404 hint.
  - Metadata `size` 10 with Content-Length 12 saves 12 bytes, and an answer with no Content-Length saves.
- [ ] Run them. Expected: FAIL.
- [ ] Implement.
- [ ] Run them. Expected: PASS.

### Task 9: `drive upload` with upload sessions

Test-first: yes — `a file over 4,000,000 bytes goes through an upload session`.

**Files:** Modify `M/groups/drive.ts`, `M/groups/drive-transfer.ts` and `M/graph/upload.ts:14-23,45-54`. Test a new `M/__tests__/drive-upload.test.ts` and `M/__tests__/upload.test.ts`.

**Produces:**
- `uploadFile(rt, loc: DriveLocation, file: string, dest: string, ifMatch: string): Promise<Shaped>`
- `ChunkedUpload.onChunkSent?: (sentBytes: number) => void`

**Setup:**
- It uses `runWrite` with `precondition {given, command: ['drive','upload',file,dest]}` and `checkAt` "the OneDrive folder <parent of dest>".
- It runs in the transfer runtime and needs the `Files.ReadWrite` scope.
- A `dest` ending in `/` gets the local base name appended. A local path that is not a regular file is `invalid_input`, refused before any request.

**Dry run:** a GET of `pathTarget`:
- 200 → `replaces <name> (<size> bytes, last changed by <by>, <at>)`, with `ifMatch` = eTag
- 404 → `creates`, with `ifMatch` = `absent`
- any other failure → rethrown

**`--yes`:**
- Up to 4,000,000 bytes: PUT `…/content` with `If-Match`, or with `?@microsoft.graph.conflictBehavior=fail` when the value is `absent`.
- Larger: POST `…/createUploadSession` with `{item:{'@microsoft.graph.conflictBehavior':'replace'|'fail'}}` (plus `If-Match` when replacing). Then `uploadFileInChunks` with `chunkBytes` 1,310,720.

**Failures:**
- A 409 or 412 → `asConflict(…, 'Nothing was replaced. Run the dry run again and show the user the new state.')`.
- A chunk failure before the last chunk → a best-effort DELETE on the upload URL, then `graph_error` "The upload stopped before its last part; nothing was replaced."
- A failure on the last chunk stays outcome-unknown.

- [ ] Write failing tests:
  - A 4,000,001-byte file → a session and 4 chunks, the last one 67,841 bytes; the item is printed.
  - Exactly 4,000,000 bytes → one PUT, and a 0-byte file → one PUT.
  - The dry run says "replaces" and carries the eTag.
  - `--yes --if-match <etag>` sends `If-Match` on both paths, and a 412 → `conflict`, exit 1.
  - `absent` with a 409 → `conflict`.
  - A trailing `/` appends the file name.
  - The dry run sends no write request and exits 0; a headless run exits 3.
  - `--yes` without `--if-match` exits 1 with zero requests.
  - A failure on chunk 2 of 4 sends the DELETE.
  - `onChunkSent` receives cumulative byte counts.
- [ ] Run them. Expected: FAIL.
- [ ] Implement.
- [ ] Run them. Expected: PASS. `mail-write` tests also pass.

### Task 10: `sharepoint` group with recursive walk

Test-first: yes — `a recursive list stops at --max and names --max and --path`.

**Files:** Create `M/groups/sharepoint.ts`, `M/groups/drive-walk.ts` and `M/__tests__/sharepoint.test.ts`. Modify `M/output.ts:152-192` (`EmitListInput.hint?: string` replaces "use --limit / --page" in the footer) and `M/index.ts`.

**Produces:** `walkDrive(rt, loc, path, max, marginMs = WALK_MARGIN_MS /* 10_000 */): Promise<{ items: RawDriveItem[]; cut: 'max' | 'time' | null }>`.

Shapers `sharepoint site` and `sharepoint library` (`id,name,url`). Scopes are any-of `Sites.Read.All`, `Sites.ReadWrite.All`.

**Commands:**
- `sites [--search q]` reads `/sites?search=q`. Without a query it reads `/me/followedSites`, then `/sites?search=*` when that is empty.
- `site <id|host:/path>` reads `siteTarget`.
- `drives <site>` reads `/sites/{id}/drives` for an id. For the host:/path form it reads `/sites/{host}:/{path}:/drives`: the path is closed with `:` before the sub-resource.
- `list <drive> [--path] [--recursive --max N]` applies `withDriveId` to every item.
- `download <ref> [--out]` goes through `downloadItem`, on a runtime built with `{ transfer: true }`.

**Recursive walk:**
- It runs breadth-first, reading one `$top=200` page per folder, and stops at `max`.
- It stops before a folder when `remainingMs() < marginMs`.
- `--limit`, `--all` and `--page` are refused when combined with it, and `--max` must be in 1..1000.
- The cut footer names `--max` and `--path`, plus the time limit when time ran out.

- [ ] Write failing tests:
  - `--recursive --max 3` over two levels gives 3 items and the footer. This is the native counterpart of `msgraph-existing-invocations.test.ts:33`.
  - Refs are non-null when Graph omits `driveId`.
  - `--recursive --limit 5` gives `invalid_input` with no request.
  - `walkDrive` with a stub `remainingMs` below the margin after the first folder returns `cut:'time'`.
  - host:/path: `site contoso.sharepoint.com:/sites/Team` requests `/sites/contoso.sharepoint.com:/sites/Team`, and `drives contoso.sharepoint.com:/sites/Team` requests `/sites/contoso.sharepoint.com:/sites/Team:/drives`.
  - `sites` falls back to `search=*`.
  - `download` saves through the shared writer.
- [ ] Run them. Expected: FAIL.
- [ ] Implement.
- [ ] Run them. Expected: PASS.

### Task 11: `onenote` group

Test-first: yes — `read prints plain text, never HTML`.

**Files:** Create `M/groups/onenote.ts` and `M/__tests__/onenote.test.ts`. Modify `M/index.ts`.

Shapers: `onenote notebook` and `onenote section` (`id,name,at`), `onenote page` (`id,title,at,url`), `onenote page text` (adds `text`). Scopes: `Notes.Read` for reads, `Notes.ReadWrite` for writes.

**Commands:**

| Command | Graph route | Limits |
|---|---|---|
| `notebooks` | `/me/onenote/notebooks` | 20/200 |
| `sections <nb>` | `…/notebooks/{id}/sections` | 20/200 |
| `pages <section>` | `…/sections/{id}/pages` | 10/200 |
| `read <page>` | metadata, then `/content` through `getText` → `htmlToText` | — |
| `search <q>` | `/me/onenote/pages?$search=q` | 20/200 |
| `create --section --title (--file\|--text) [--yes]` | POST `…/sections/{id}/pages` | — |

For `create`, the body is `text/html`: `<!DOCTYPE html><html><head><title>${escapeHtml(title)}</title></head><body>${body.html}</body></html>`. The dry run's `would` is `{section,title,text}`, and `checkAt` is "the OneNote section".

- [ ] Write failing tests:
  - `<p>Hi &amp; bye</p>` reads as `Hi & bye`.
  - The title `<b>x</b>` is escaped in the POST.
  - The dry run sends no POST and exits 0; a headless `--yes` exits 3.
  - `pages` shows 10 items and a footer.
- [ ] Run them. Expected: FAIL.
- [ ] Implement.
- [ ] Run them. Expected: PASS.

### Task 12: `planner` group

Test-first: yes — `no Planner request carries an OData option`.

**Files:** Create `M/groups/planner.ts` and `M/__tests__/planner.test.ts`. Modify `M/output.ts:104-110` (`addListFlags(command, { page?: boolean })`) and `M/index.ts`.

**Consumes:** Task 5 (gate, `asConflict`, `checkAt`), Task 7 (`fromPlanner`, `lookupUser`, due rule) and Task 10 (`hint`).

**Rules for every request:**
- No request carries `$top`, `$select`, `$filter`, `$orderby` or `$expand`.
- Lists use `client.page(url, {limit})` and follow `@odata.nextLink` as given, up to 200.
- There is no `--page`; the footer hint is "use --limit / --all".
- Plan title and buckets are read once per plan per command; when a read fails, the id is shown.
- Scopes: reads any-of `Tasks.Read`, `Tasks.ReadWrite`; writes `Tasks.ReadWrite`.

**Commands:**
- **`plans`**: 20/200.
- **`tasks (--mine | --plan id)`**: 10/200; exactly one of the two flags.
- **`buckets <plan>`**: 20/200.
- **`task <id>`**: the task plus `/details` (description), shaped as `planner task`.
- **`create --plan --title [--bucket --due --assign]`**:
  - due is `YYYY-MM-DDT00:00:00Z`
  - one helper, `resolveAssignee(rt, value)`, runs `lookupUser` for a value containing `@` and returns any other value as the id. `would` calls it to show the name, and `perform` calls it again, because `would` does not run under `--yes`.
  - the assignment is `{'@odata.type':'#microsoft.graph.plannerAssignment',orderHint:' !'}`
  - `checkAt` is "the plan's tasks (`codemie msgraph planner tasks --plan <plan>`)"
- **`complete <id>`**:
  - the dry run GETs the task, and its `would` is `{task,title,ifMatch:@odata.etag}`
  - `--yes --if-match` sends a PATCH `{percentComplete:100}` with `If-Match` and no GET
  - a 412 → `conflict` with the hint "re-read it with `codemie msgraph planner task <id>` and ask the user again"
  - `checkAt` is "the task (`codemie msgraph planner task <id>`)"

- [ ] Write failing tests:
  - No recorded URL has a `$` key, and `tasks --help` lacks `--page`.
  - A due of `00:00Z` prints `2026-11-21` in text and JSON; `10:00Z` uses `fmtZoned` in text and ISO in JSON. This is the native counterpart of `msgraph-utc-labels.test.ts:35`.
  - Three tasks in one plan cause exactly one plan GET and one buckets GET.
  - AC8: the dry run shows etag E1, then the fake moves the task to E2. `--yes --if-match E1` gets a 412 → `conflict`, exit 1, the hint, exactly one PATCH and no GET.
  - `--yes` without `--if-match` exits 1 with no request.
  - `--all` stops at 200 across nextLinks.
  - `create --assign a@b.com --yes` sends a POST whose `assignments` is keyed by the id `lookupUser` returned.
- [ ] Run them. Expected: FAIL.
- [ ] Implement.
- [ ] Run them. Expected: PASS.

### Task 13: `todo` group

Test-first: yes — `create sends the note and refuses an empty one`.

**Files:** Create `M/groups/todo.ts` and `M/__tests__/todo.test.ts`. Modify `M/index.ts`. The scope is `Tasks.ReadWrite`.

**Commands:**
- **`lists`**: 20/200, shaper `todo list`.
- **`tasks <list>`**: 10/200. The list name is read once, with the id as fallback.
- **`create --list --title [--due] [--file|--text] [--yes]`**:
  - due is `{dateTime:'YYYY-MM-DDT00:00:00.0000000',timeZone:'UTC'}`
  - when either body flag is given, the note goes through `resolveBody` and is sent as `body:{content:text,contentType:'text'}`
  - `checkAt` is "the To Do list"
- **`complete <list> <task>`**: the dry run GETs the title; `--yes` sends a PATCH `{status:'completed'}`. `checkAt` is "the To Do list (`codemie msgraph todo tasks <list>`)".

- [ ] Write failing tests:
  - Tasks have `bucket` null and `list` set to the name, and follow the due rule.
  - `create` sends the note; `--text ""` exits 1 with no request.
  - The dry run exits 0 and a headless run exits 3.
  - `complete` sends the PATCH body above.
- [ ] Run them. Expected: FAIL.
- [ ] Implement.
- [ ] Run them. Expected: PASS.

### Task 14: Skill docs and versions

Test-first: yes — `SKILL.md never mentions msgraph.js`.

**Files:** Modify `src/agents/plugins/claude/plugin/skills/msgraph/SKILL.md`, its `README.md` and `src/agents/plugins/claude/plugin/.claude-plugin/plugin.json:8` (set to `1.0.36`; at merge, use main's version + 1 if main has moved). Test a new `src/agents/plugins/claude/__tests__/msgraph-skill.test.ts`.

- [ ] Write failing tests:
  - SKILL.md has no `msgraph.js`, `scripts/` or `node `.
  - It contains `codemie msgraph`, `--if-match`, `npm install -g @codemieai/code` and `command not found`.
  - The README names every `DEFAULT_SCOPES` entry and has no `device code`.
  - `plugin.json` version is not `1.0.35`, and SKILL.md `metadata.version` is `1.0.0`.
- [ ] Run them. Expected: FAIL.
- [ ] Rewrite SKILL.md to cover every point in spec Behaviour → Skill, with `codemie msgraph` examples for all 14 groups. Say that Planner lists have no `--page`. Rewrite the README to cover browser sign-in (`auth login`, PKCE), the shared token cache and all 24 scopes. It makes no claim that SharePoint is writable.
- [ ] Run them. Expected: PASS.

### Task 15: Remove the script, its runner and its six tests

Test-first: no — this is a removal. The new meeting-label test covers behaviour that already exists.

**Files:**
- Delete:
  - `…/skills/msgraph/scripts/msgraph.js`
  - `tests/helpers/msgraph-runner.ts`
  - `tests/integration/msgraph-{calendar-timezone,email-read,existing-invocations,meeting-start-timezone,teams-list,utc-labels}.test.ts`
- Modify:
  - `src/cli/commands/skills/setup/__tests__/sync-plugin.test.ts:50-60`: the fixture becomes `codemie msgraph auth status`
  - the script comments listed in TA §2: `M/auth/*`, `time.ts`, `calendar.ts`, `teams*.ts`, `mail-write.ts`, `scopes.test.ts:12`, `teams.test.ts:244`
- Test: `M/__tests__/meetings-people.test.ts`

- [ ] Add `meetings list prints the start as local time with a (UTC±h) label`, expecting `fmtZoned(start)`. This replaces `msgraph-meeting-start-timezone.test.ts:31`.
- [ ] Delete the files and reword the comments ("the former skill script"). Grep `msgraph\.js|msgraph-runner|MSGRAPH_SCRIPT_UNDER_TEST` in `src/` and `tests/`. Expected: the only hits are the negative assertions in `msgraph-skill.test.ts`.
- [ ] Run `meetings-people`, `sync-plugin`, `scopes` and `teams` tests. Expected: PASS.

### Task 16: Re-sync existing SKILL.md on a plugin copy

Test-first: yes — `rewrites an existing synced SKILL.md after an updated install`.

**Files:** Create `src/agents/plugins/claude/claude.skill-sync.ts` and `src/agents/plugins/claude/__tests__/claude.skill-sync.test.ts`. Modify `src/agents/plugins/claude/claude.plugin-installer.ts:32` (override `install()`) and `src/cli/commands/skills/setup/sync-plugin.ts:31-62` (use the helper).

**Produces:** `writeBundledSkills(pluginRoot: string, options: { onlyExisting: boolean; skillsDir?: string }): Promise<string[]>`. It writes only `SKILL.md`, replaces `${CLAUDE_PLUGIN_ROOT}`, never creates a file when `onlyExisting` is set and never deletes anything.

**Override:** after `super.install()`, when `success` is true and the action is `copied|updated`, it calls `writeBundledSkills(targetPath, {onlyExisting: true})`. A failure is logged with `logger.debug` and never thrown. The version gate is untouched.

- [ ] Write failing tests:
  - A temp `msgraph/SKILL.md` that calls the script calls only `codemie msgraph` after the helper runs.
  - A skill folder that is absent is not created, and no `scripts/` is created.
  - An unrelated file in the folder is kept.
  - With `super.install` stubbed to `updated`, the helper is called; with `already_exists`, it is not.
- [ ] Run them. Expected: FAIL.
- [ ] Implement.
- [ ] Run them and `sync-plugin.test.ts`. Expected: PASS.

### Task 17: Fake Graph, CLI surface and integration coverage

Test-first: yes — `lists all fourteen groups under msgraph --help`.

**Files:** Modify `tests/helpers/fake-graph.ts:57-88,109-118,162-200`, `tests/integration/msgraph-cli-surface.test.ts:11-21,44,80` and `M/index.ts:22` (the description lists every group). Create `tests/integration/msgraph-cli-files-tasks.test.ts`.

**Fake Graph changes:**
- The default `scp` is `DEFAULT_SCOPES.join(' ')`.
- `SpawnMsgraphOptions.cwd?: string`.
- It answers 400 to `$top|$select|$filter|$orderby|$expand` on any path containing `/planner`.

- [ ] Change the surface test to 14 groups. Add a check that every `codemie msgraph <group> <command> --flag` in SKILL.md appears in that command's `--help`. Run it. Expected: FAIL.
- [ ] Implement the fake changes and the description. Write the integration cases:
  - `drive download <ref> --out .` saves into a temp cwd.
  - `planner tasks --mine` passes the 400 rule.
  - A `todo create` dry run exits 0, and `--yes` with `CODEMIE_MSGRAPH_HEADLESS=1` exits 3.
- [ ] Run `npm run build` once. Then run `npx vitest run tests/integration/msgraph-cli-surface.test.ts tests/integration/msgraph-cli-files-tasks.test.ts tests/integration/msgraph-cli-foundation.test.ts tests/integration/msgraph-cli-mail-write.test.ts`. Expected: PASS.

---

## Negative constraints (from the spec)

Each line is a constraint, followed by the task that honours it.

- `meetings transcript --out` keeps its flags and meaning; only the writer under it changes → T3.
- The agent-file names apply only in msgraph, and hosted download keeps its behaviour → T1, T3.
- Nothing is ever replaced without force → T1. Downloads have no `--force` → T8.
- Every other command, mail sends included, keeps the 100 s limit → T4 (opt-in option; mail is not touched).
- No second fetch loop or writer → T8 and T10 use `client.download` and `writeLocalFile`.
- Only a 404 means "creates" → T9.
- `--yes` never re-reads the etag or the destination → T9, T12. A 412 is never retried → T12 (one PATCH).
- A `--yes` without `--if-match` is refused before any request → T5.
- Planner requests carry no OData options and its lists have no `--page` → T12, T17.
- `onenote read` never prints HTML → T11. An empty To Do note is refused → T13.
- `--limit`, `--all` and `--page` are refused with `--recursive` → T10.
- The README makes no claim that SharePoint is writable → T14. There are no SharePoint uploads → T9 (OneDrive only).
- The sync never deletes or creates files, and the version gate is unchanged → T16.
- Calendar output does not change → T7. `calendar respond` is not moved onto the precondition → T5.
- No task touches the codemie-public-skills copy, adds aliases for script flags, or covers `$batch`, a per-tenant client, cache encryption or notes-to-self.
