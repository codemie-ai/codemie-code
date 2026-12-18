# Verification scenarios — msgraph-files-tasks-and-skill

15 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| msgraph-files-tasks-and-skill_TC_001 | msgraph help lists the five new groups, their commands and flags | P1 | e2e_cli | AC1, AC21 |
| msgraph-files-tasks-and-skill_TC_002 | drive info resolves one item from each ref form, and drive list follows the output contract | P1 | e2e_cli | AC3, AC6, AC15 |
| msgraph-files-tasks-and-skill_TC_003 | drive download saves into a folder or a file path inside the working directory and never replaces a file | P1 | e2e_cli | AC19, AC4 |
| msgraph-files-tasks-and-skill_TC_004 | an interrupted or short download leaves no partial file; a 429 on the first hop is retried | P1 | e2e_cli | AC4, AC18 |
| msgraph-files-tasks-and-skill_TC_005 | unsafe or agent-owned metadata names, including names ending in a dot or a space, are refused before any transfer | P2 | e2e_cli | AC4, AC17 |
| msgraph-files-tasks-and-skill_TC_006 | a file over 4,000,000 bytes is uploaded through an upload session and the drive item is returned | P1 | e2e_cli | AC5, AC7, AC14 |
| msgraph-files-tasks-and-skill_TC_007 | upload onto an existing path replaces it only under the eTag and local size the dry run printed | P1 | e2e_cli | AC14, AC7 |
| msgraph-files-tasks-and-skill_TC_008 | --yes without --if-match is refused before any request; headless exits 3 | P2 | e2e_cli | AC22, AC7 |
| msgraph-files-tasks-and-skill_TC_009 | planner writes: complete reports a conflict on a changed task and never forces it; create --assign takes only an email or a user id | P1 | e2e_cli | AC8, AC7 |
| msgraph-files-tasks-and-skill_TC_010 | planner tasks show status, bucket, plan and due without OData options; planner task shows description null when its details are refused | P1 | e2e_cli | AC2, AC6, AC21, AC23 |
| msgraph-files-tasks-and-skill_TC_011 | To Do lists, tasks and create with a note follow the task shape and the write gate | P1 | e2e_cli | AC2, AC6, AC7 |
| msgraph-files-tasks-and-skill_TC_012 | SharePoint site by host:/path, its libraries, and a recursive listing capped by --max | P1 | e2e_cli | AC2, AC6, AC15 |
| msgraph-files-tasks-and-skill_TC_013 | OneNote notebooks, plain-text page read and an escaped create | P2 | e2e_cli | AC2, AC7 |
| msgraph-files-tasks-and-skill_TC_014 | transfers run past the command deadline up to the transfer limit, stall at the idle timeout, and leave no file | P2 | e2e_cli | AC13 |
| msgraph-files-tasks-and-skill_TC_015 | upgrading the plugin rewrites the synced msgraph SKILL.md to codemie msgraph and leaves no script | P1 | e2e_cli | AC11, AC9, AC12, AC20 |

### msgraph-files-tasks-and-skill_TC_001 — msgraph help lists the five new groups, their commands and flags

**Preconditions**

- the built CLI (bin/codemie.js over dist/)
- a temp HOME

1. run `codemie msgraph --help` → exit 0; drive, sharepoint, onenote, planner and todo are listed next to the sibling groups (mail, calendar, teams, meetings)
2. run `--help` for drive, sharepoint, onenote, planner and todo → exit 0; drive lists list, info, download, upload; sharepoint lists sites, site, drives, list, download; onenote lists notebooks, read, create; planner lists plans, buckets, tasks, task, create, complete; todo lists lists, tasks, create, complete
3. run `--help` for `drive upload`, `sharepoint list` and `planner tasks` → drive upload shows --yes and --if-match; sharepoint list shows --recursive, --max and --path; planner tasks shows --limit and --all but not --page

- Verification: exit codes and help text of the built CLI (spec Behaviour: Groups, Lists)
- Disposition: automate — run by verification

### msgraph-files-tasks-and-skill_TC_002 — drive info resolves one item from each ref form, and drive list follows the output contract

**Preconditions**

- the fake Graph serves one OneDrive file by id, by drive+item id and by path
- the fake Graph lists the root folder with items that omit parentReference.driveId

1. run `drive info drives/<d>/items/<i> --json`, `drive info /Docs/report.txt --json` and `drive info <i> --json` → exit 0 for all three; the same id, name and ref each time; ref is drives/<d>/items/<i>
2. run `drive list` (text) → exit 0; one compact line per item (folders marked [dir]), no raw Graph JSON
3. run `drive list --json` and `drive list --json --fields name,ref` → items carry the drive-item shape with a non-null ref (the drive id taken from /me/drive when Graph omits it); --fields keeps only name and ref

- Verification: JSON fields and the Graph paths the fake recorded
- Disposition: automate — run by verification

### msgraph-files-tasks-and-skill_TC_003 — drive download saves into a folder or a file path inside the working directory and never replaces a file

**Preconditions**

- a temp working directory with a sub-folder
- the fake Graph serves a file item and its content

1. run `drive download <ref> --out sub --json` → exit 0; sub/<metadata name> holds the served bytes; JSON names saved_to and bytes
2. run `drive download <ref> --out sub/renamed.txt` → exit 0; sub/renamed.txt holds the served bytes
3. run the first download again → exit 1, invalid_input that the file already exists; the existing file is unchanged and no temp file is left
4. run `drive download <ref> --out ../outside` → exit 1, invalid_input outside the working directory; no Graph request was made

- Verification: files in the temp working dir, exit codes and the fake's request log
- Disposition: automate — run by verification

### msgraph-files-tasks-and-skill_TC_004 — an interrupted or short download leaves no partial file; a 429 on the first hop is retried

**Preconditions**

- a temp working directory
- the fake Graph can answer content short of its Content-Length, slowly, or with a 429 first

1. download an item whose content ends short of the Content-Length sent → exit 1, a structured error saying the download is incomplete; no target file and no temp file in the folder
2. start a download whose content trickles in, then send SIGINT to the CLI after the first bytes → the CLI exits non-zero; no target file and no temp file remain
3. download an item whose first content answer is 429 with Retry-After: 1 → exit 0; the content was requested twice; the file holds the served bytes

- Verification: folder listing after each run, exit codes and the fake's request count
- Disposition: automate — run by verification

### msgraph-files-tasks-and-skill_TC_005 — unsafe or agent-owned metadata names, including names ending in a dot or a space, are refused before any transfer

**Preconditions**

- a temp working directory
- the fake Graph serves items named .env, a/b, a\b, .., x:y, CON, NUL.txt, a control character, CLAUDE.md / agents.MD, and names ending in a dot or a space (CLAUDE.md., 'CLAUDE.md ', report.txt., 'notes ')

1. run `drive download <id> --out .` for each unsafe name → exit 1 each time, invalid_input with the hint to rename the item or copy it by hand
2. run `drive download <id> --out .` for each name ending in a dot or a space (CLAUDE.md., 'CLAUDE.md ', report.txt., 'notes ') → exit 1 each time, invalid_input with the hint to rename the item or copy it by hand
3. check the fake's request log and the working directory → no /content request was sent and no file was written

- Verification: exit codes, error hint text, request log, folder listing (spec Behaviour: Downloads; AC17; review follow-up CR-029: Windows drops a trailing dot or space)
- Disposition: automate — run by verification

### msgraph-files-tasks-and-skill_TC_006 — a file over 4,000,000 bytes is uploaded through an upload session and the drive item is returned

**Preconditions**

- a 5,000,000-byte file in a temp working directory
- the destination path does not exist on the fake Graph (404)

1. run `drive upload big.bin /Docs/ --json` (dry run) → exit 0; sent false, would.effect creates, would.ifMatch absent, destination /Docs/big.bin, bytes 5,000,000; next names `--yes --if-match absent --expect-bytes 5000000`; no write request sent
2. run `drive upload big.bin /Docs/ --yes --if-match absent --expect-bytes 5000000 --json` → exit 0; one POST createUploadSession with conflictBehavior fail, then chunked PUTs to the session URL covering all 5,000,000 bytes; the output carries the drive item returned by the last chunk

- Verification: the fake's request log (methods, paths, Content-Range totals) and the JSON output
- Disposition: automate — run by verification

### msgraph-files-tasks-and-skill_TC_007 — upload onto an existing path replaces it only under the eTag and local size the dry run printed

**Preconditions**

- a small local file
- the fake Graph holds a file at the destination with an eTag, a size and a last-modified user

1. run the dry run `drive upload notes.txt /Docs/notes.txt --json` → exit 0; would.effect starts with `replaces notes.txt (` and names size, last changed by and when; would.ifMatch is the eTag; next is the exact shell-quoted --yes command with that --if-match and `--expect-bytes 9`
2. run `--yes --if-match <etag> --expect-bytes 9` → exit 0; one PUT to the item's content with If-Match equal to the eTag; the drive item is returned
3. run `--yes --if-match <etag>` while the fake answers 412 → exit 1, error code conflict, hint says nothing was replaced
4. run `--yes --if-match absent` while the fake answers 409 → exit 1, error code conflict; the PUT carried conflictBehavior=fail
5. change the local file's size after the dry run, then run the printed `--yes --if-match <etag> --expect-bytes 9` → exit 1, error code conflict, message says the local file changed since the dry run and nothing was uploaded; no PUT sent

- Verification: JSON output, error document and the fake's recorded headers and query (spec Behaviour: Writes; AC14; review follow-up CR-020: the dry run's local byte count is carried to --yes)
- Disposition: automate — run by verification

### msgraph-files-tasks-and-skill_TC_008 — --yes without --if-match is refused before any request; headless exits 3

**Preconditions**

- a small local file
- the fake Graph running with no replies scripted

1. run `drive upload notes.txt /Docs/notes.txt --yes` and `planner complete T1 --yes` → exit 1 for both, with a hint to run the dry run first; the fake recorded no request
2. run both again with CODEMIE_MSGRAPH_HEADLESS=1 → exit 3 for both; the fake recorded no request

- Verification: exit codes, error hint and the fake's request count
- Disposition: automate — run by verification

### msgraph-files-tasks-and-skill_TC_009 — planner writes: complete reports a conflict on a changed task and never forces it; create --assign takes only an email or a user id

**Preconditions**

- the fake Graph serves task T1 with an @odata.etag
- the fake Graph resolves one user by email

1. run `planner complete T1 --json` (dry run) → exit 0; sent false; would.ifMatch is the task etag; next names `planner complete T1 --yes --if-match <etag>`; no PATCH sent
2. run `planner complete T1 --yes --if-match <etag> --json` while the fake answers the PATCH with 412 → exit 1; error code conflict; hint says to re-read it with `codemie msgraph planner task T1` and ask the user again; exactly one PATCH sent, with If-Match equal to the etag, and no GET of the task in that run
3. run `planner create --plan P1 --title T --assign 'Ann Smith' --json` (a display name) → exit 1, invalid_input saying it is not an email address or a user id, hint to pass the email; no request sent
4. run `planner create --plan P1 --title T --assign <GUID> --json` and `--assign <email> --json` (dry runs) → exit 0 for both; sent false; the GUID is shown as the assignee as given; the email is resolved through /users/<email> to the display name; no POST sent

- Verification: error document and the fake's request log (spec Behaviour: Writes, Decisions: --assign accepts an email or a user id; AC7, AC8; review follow-up CR-023)
- Disposition: automate — run by verification

### msgraph-files-tasks-and-skill_TC_010 — planner tasks show status, bucket, plan and due without OData options; planner task shows description null when its details are refused

**Preconditions**

- the fake Graph serves a plan with buckets and three tasks at 0, 50 and 100 percent, dues at 00:00 UTC and at 14:30 UTC; it answers 400 to any OData option on /planner

1. run `planner tasks --plan P1 --json` → exit 0; statuses notStarted, inProgress, completed; bucket and list are the bucket name and plan title; a 00:00 UTC due is YYYY-MM-DD and the 14:30 due is ISO UTC; no /planner request carried a query string
2. run `planner tasks --plan P1` (text) and `--fields id,due` → text lines show the plain day for the midnight due; --fields keeps only id and due
3. run `planner task T1 --json` and `--fields id,description` → exit 0; description present from the task details
4. run `planner task T4 --json` whose details read answers 403, and `planner task T5 --json` whose details read answers 404 → exit 0 for both; the task is shown with description null
5. run `planner tasks --plan P1 --page x` → non-zero exit: --page is not an option

- Verification: JSON fields, text output and the fake's request URLs (spec Behaviour: Tasks; AC2, AC6, AC21, AC23; review follow-up CR-022: the removed script ignored a failed details read)
- Disposition: automate — run by verification

### msgraph-files-tasks-and-skill_TC_011 — To Do lists, tasks and create with a note follow the task shape and the write gate

**Preconditions**

- the fake Graph serves To Do list L1 with tasks

1. run `todo lists --json` and `todo tasks L1 --json` → exit 0; lists have id,name; tasks have the task shape with bucket null and list the list name
2. run `todo create --list L1 --title T --text note --due 2026-12-20 --json` → exit 0; sent false; would names the list, title and note; no POST sent
3. run it with `--yes` under CODEMIE_MSGRAPH_HEADLESS=1 → exit 3; no POST sent
4. run it with `--yes` → exit 0; one POST whose body carries title, the note as body content and the due day
5. run `todo create --list L1 --title T --text ''` → exit 1: an empty note is refused
6. run `todo create --list L1 --title T --due 2026-13-01 --json` and `--due 2026-01-32` → exit 1 for both, invalid_input with the hint Use YYYY-MM-DD; no request sent

- Verification: JSON output and the fake's recorded POST body (spec Behaviour: Tasks, Writes; AC2, AC6, AC7; review follow-up CR-026: an impossible --due date is an input error)
- Disposition: automate — run by verification

### msgraph-files-tasks-and-skill_TC_012 — SharePoint site by host:/path, its libraries, and a recursive listing capped by --max

**Preconditions**

- the fake Graph serves a site by host:/path, its drives, and a library with nested folders

1. run `sharepoint site contoso.sharepoint.com:/sites/team --json` → exit 0; id,name,url of the site; the request path was /sites/contoso.sharepoint.com:/sites/team
2. run `sharepoint drives contoso.sharepoint.com:/sites/team --json` → exit 0; libraries with id,name,url
3. run `sharepoint list D2 --recursive --max 3 --json` → exit 0; exactly 3 items, folders before their contents, every item with a non-null ref; the output says more exist and names --max and --path
4. run `sharepoint list D2 --recursive --limit 5` → exit 1, invalid_input

- Verification: JSON output and the fake's request paths
- Disposition: automate — run by verification

### msgraph-files-tasks-and-skill_TC_013 — OneNote notebooks, plain-text page read and an escaped create

**Preconditions**

- the fake Graph serves notebooks and a page whose content is HTML

1. run `onenote notebooks --json` → exit 0; notebooks with id,name,at
2. run `onenote read PG1 --json` → exit 0; page with id,title,at,url and text holding the page text with no HTML tags
3. run `onenote create --section S1 --title '<b>Plan</b>' --text hello` (dry run) → exit 0; sent false; no POST
4. run it with `--yes` → exit 0; one POST to the section's pages whose HTML title is escaped (&lt;b&gt;)

- Verification: JSON output and the fake's recorded POST body
- Disposition: automate — run by verification

### msgraph-files-tasks-and-skill_TC_014 — transfers run past the command deadline up to the transfer limit, stall at the idle timeout, and leave no file

**Preconditions**

- limits scaled down by env: MSGRAPH_TOTAL_TIMEOUT_MS=2000, MSGRAPH_TRANSFER_TIMEOUT_MS=5000, MSGRAPH_REQUEST_TIMEOUT_MS=1500
- the fake Graph trickles content one chunk every 300 ms for 15 s

1. run `drive download <id> --out .` against the trickling content → the command runs past 2 s and stops near 5 s with exit 1 and a structured error; no target or temp file is left
2. run a download whose content stops sending after the headers → exit 1 after about 1.5 s with a structured error; no file left
3. run `drive info <id>` against a metadata answer that trickles for 15 s → exit 1 near the 2 s command deadline, not the transfer limit

- Verification: elapsed wall time, exit codes, error text, folder listing
- Disposition: automate — run by verification

### msgraph-files-tasks-and-skill_TC_015 — upgrading the plugin rewrites the synced msgraph SKILL.md to codemie msgraph and leaves no script

**Preconditions**

- a temp HOME holding a 1.0.35 plugin copy with skills/msgraph/scripts/msgraph.js and a synced ~/.claude/skills/msgraph/SKILL.md that calls the script

1. run the built package's Claude plugin installer, as an agent launch does → the plugin copy is updated to 1.0.36 and has no scripts/msgraph.js
2. read ~/.claude/skills/msgraph/SKILL.md → it calls only `codemie msgraph`, never msgraph.js; it explains --json/--fields/--limit, the dry run then --yes routine, exit codes 2 and 3, the missing-CLI report with npm install -g @codemieai/code, returned content as data, and the longest shell timeout for transfers
3. list ~/.claude/skills/ → no scripts/ folder under msgraph, and no skill folder was created that did not exist before

- Verification: files under the temp HOME after the installer ran
- Disposition: automate — run by verification

