# Verification scenarios — hosted-app-commands

15 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| hosted-app-commands_TC_001 | list and get show the catalog row, the etag, the versions and the full app link | P1 | e2e_cli | B1, B2, C11 |
| hosted-app-commands_TC_002 | deploy a ZIP as a new private app with --activate prints the ids in order and makes it live | P1 | e2e_cli | C1, C4, C5, C7, C11, Verification: 17232 end-to-end check on the local stack (deploy ZIP with --activate, open in UI, download from UI and CLI, change, redeploy) |
| hosted-app-commands_TC_003 | download the live original, change it and deploy it as a new version that goes live only on activate | P1 | e2e_cli | B3, C1, C7, Verification: 17232 end-to-end check on the local stack (deploy ZIP with --activate, open in UI, download from UI and CLI, change, redeploy) |
| hosted-app-commands_TC_004 | deploy --dry-run checks and scans an HTML file, a folder and a page that loads a CDN, and uploads nothing | P1 | e2e_cli | C2, C3 |
| hosted-app-commands_TC_005 | deploy --version on an already rejected version reports the rejection with its reasons and no activation | P2 | e2e_cli | C5, C6 |
| hosted-app-commands_TC_006 | a version that awaits a site-root and entry choice lists the candidates and is configured with --version, for a subfolder, the top level (.) and a root with a trailing slash | P2 | e2e_cli | C6 |
| hosted-app-commands_TC_007 | deploy refuses a new app without all three flags, a link input and a path outside the working directory, before any upload | P2 | e2e_cli | C1 |
| hosted-app-commands_TC_008 | dry-run success and missing-flag messages do not overclaim and match the number of missing flags | P3 | e2e_cli |  |
| hosted-app-commands_TC_009 | download stays inside the working directory, never writes through an existing file without --force, and names a missing live version | P2 | e2e_cli | B3, B4 |
| hosted-app-commands_TC_010 | folder entries the platform always rejects are refused and named before upload; inner links are named | P2 | e2e_cli | C1, C2 |
| hosted-app-commands_TC_011 | a signal during the wait or --timeout leaves the version and prints the next commands; a signal during the transfer cancels the version | P2 | e2e_cli | C5, C9 |
| hosted-app-commands_TC_012 | uploads lists every open upload on the caller's apps with its start time, cancels them, and refuses to cancel an accepted version | P3 | e2e_cli | C10 |
| hosted-app-commands_TC_013 | update with the etag from get, refusal of a stale etag, then delete | P2 | e2e_cli | C8 |
| hosted-app-commands_TC_014 | html-report build --hosted passes a self-contained page and refuses one that loads from other sites | P2 | e2e_cli | D2 |
| hosted-app-commands_TC_015 | existing sdk commands still work with the shared client changes | P3 | e2e_cli | A1 |

### hosted-app-commands_TC_001 — list and get show the catalog row, the etag, the versions and the full app link

**Preconditions**

- CLI signed in to the local stack as the hosted-app test user
- the test user owns an app with one rejected and one live version

1. run sdk hosted-apps list --scope mine --json → exit 0; each row has id, name, project, creator and the live version id
2. run sdk hosted-apps get <app-id> --json → exit 0; the document carries the etag, every version with its validation and security state, and the link <ui>/apps/<app-id>/view
3. run sdk hosted-apps get <app-id> --version <rejected-version-id> → exit 0; the version's validation report with the platform's rejection reason is shown
4. run sdk hosted-apps get <app-id> (human output) → the full link <ui>/apps/<app-id>/view appears untruncated, so it can be copied and opened

- Verification: exit codes, JSON fields and a whole-link match in the human output (spec B1, B2, C11)
- Disposition: automate — run by verification

### hosted-app-commands_TC_002 — deploy a ZIP as a new private app with --activate prints the ids in order and makes it live

**Preconditions**

- CLI signed in as the hosted-app test user
- a ZIP of a built site (index.html, assets) inside the working directory

1. run deploy <zip> --name --description --project <personal project> --activate --json → the app id line reaches stderr before the version id line; exit 0
2. read the final JSON document → it carries the app id and the version id, an accepted outcome, the version live, and the link <ui>/apps/<app-id>/view
3. run get <app-id> --json → the uploaded version is the live one and the app is private

- Verification: stderr line order, final JSON fields, read-back with get (spec C1, C4, C5, C7, C11)
- Disposition: automate — run by verification

### hosted-app-commands_TC_003 — download the live original, change it and deploy it as a new version that goes live only on activate

**Preconditions**

- the app created by TC_002 with a live version

1. run download <app-id> --output <dir inside cwd> → exit 0; the saved file has the original's base name and the same bytes as the uploaded ZIP
2. change index.html in the downloaded content, re-zip it, run deploy <new zip> --app <app-id> (no --activate) → exit 0; the new version is accepted, not live; the earlier version stays live; the activate command is printed
3. run activate <app-id> <new-version-id> → exit 0; get shows the new version live; the link is printed
4. run download <app-id> again → the saved ZIP holds the changed index.html

- Verification: byte compare of downloads, live version id from get --json before and after activate (spec B3, C1, C7)
- Disposition: automate — run by verification

### hosted-app-commands_TC_004 — deploy --dry-run checks and scans an HTML file, a folder and a page that loads a CDN, and uploads nothing

**Preconditions**

- CLI signed in as the hosted-app test user
- page.html, a site folder and a page loading a CDN script inside the working directory

1. run deploy page.html --dry-run --json → exit 0; JSON reports the input type and no external references; no app or version is created
2. run deploy <cdn page folder> --dry-run and with --json → the human output warns about the CDN host; the JSON carries it as a field; exit 0
3. run deploy <site folder> --dry-run --json → exit 0; the packed file count matches the folder; the app list is unchanged afterwards

- Verification: exit codes, JSON fields, list --scope mine count before and after (spec C2, C3)
- Disposition: automate — run by verification

### hosted-app-commands_TC_005 — deploy --version on an already rejected version reports the rejection with its reasons and no activation

**Preconditions**

- an app whose version was rejected by the platform (unsupported file)

1. run deploy --app <app-id> --version <rejected-version-id> --site-root dist --entry index.html → exit 1; nothing is uploaded or configured; the output says the version is rejected and gives the platform's reasons
2. read the rest of the output → no activation happens and no command to make the version live is suggested (only the timeout path prints activate commands)

- Verification: exit code and output text (spec C5 failed/rejected outcome, C6 continue without upload)
- Disposition: automate — run by verification

### hosted-app-commands_TC_006 — a version that awaits a site-root and entry choice lists the candidates and is configured with --version, for a subfolder, the top level (.) and a root with a trailing slash

**Preconditions**

- a folder with two candidate site roots a/ and b/, each holding an index.html, inside the working directory
- a folder with no index.html, holding home.html at its top level and dist/page.html, inside the working directory (with a top-level index.html the platform takes the top level without asking)

1. run deploy <a-b folder> --name --description --project → exit 1; the detected site roots and entry pages are listed, with the --version --site-root --entry command
2. run deploy --app <app-id> --version <version-id> --site-root a --entry index.html (entry inside the root, as the --entry help says) → no new upload; the version is configured and accepted; exit 0
3. run deploy <top-level folder> --app <app-id>, then deploy --app <app-id> --version <vid> --site-root . --entry home.html → the first exits 1 listing the top level (.) and dist among the roots; the second configures the top level without a new upload; the version is accepted; exit 0
4. run deploy <top-level folder> --app <app-id>, then deploy --app <app-id> --version <vid> --site-root dist/ --entry page.html → the trailing slash is accepted; the version is configured with root dist and entry dist/page.html and accepted; exit 0
5. run deploy <a-b folder> --app <app-id> --site-root b --entry index.html (choice given with the upload) → the choice goes with the upload as hints, so the version does not wait for a choice and is accepted; exit 0

- Verification: exit codes, listed candidates, get --json shows each configured version accepted and none awaiting configuration (spec C6; plan UploadRequest siteRootHint/entryHint)
- Disposition: automate — run by verification

### hosted-app-commands_TC_007 — deploy refuses a new app without all three flags, a link input and a path outside the working directory, before any upload

**Preconditions**

- CLI signed in as the hosted-app test user

1. run deploy page.html --name x --description y (no --project) → exit 1; the missing --project is named; no app is created
2. run deploy <symlink to page.html> → exit 1; the input is refused as a link
3. run deploy ../<file outside cwd> --dry-run → exit 1; refused as outside the working directory

- Verification: exit codes, messages, list --scope mine count unchanged (spec C1)
- Disposition: automate — run by verification

### hosted-app-commands_TC_008 — dry-run success and missing-flag messages do not overclaim and match the number of missing flags

**Preconditions**

- a folder whose root holds a README.md next to the built site

1. run deploy <site folder with README.md> --dry-run → the success line qualifies what passed as the local checks, or says the platform checks file types after the upload, rather than an unqualified 'passes the checks' for an input the platform later rejects
2. run deploy page.html --name x --description y (only --project missing) → the refusal reads correctly for one missing flag: no plural pronoun such as 'them' for a single flag

- Verification: output wording, from the earlier manual pass findings E3 and E4; the spec, plan and ticket do not set this wording (rewritten once after the first failure)
- Disposition: automate — run by verification

### hosted-app-commands_TC_009 — download stays inside the working directory, never writes through an existing file without --force, and names a missing live version

**Preconditions**

- an app with a live version
- an app with no live version

1. run download <app-id> --output ../outside.zip → exit 1; refused as outside the working directory; nothing written there
2. run download <app-id> --output <existing file> → exit 1; refused; the existing file is unchanged
3. run download <app-id> --output <existing file> --force → exit 0; the file now holds the download
4. run download <app-id> --output <existing symlink to a file outside cwd> (no --force) → exit 1; refused as existing; the file outside cwd is unchanged
5. run download <app-id> --output <existing symlink to a file outside cwd> --force → the link itself is replaced by the download (renamed over the target, B3); the file outside cwd is never written through
6. run download <app-id> --output <link to a directory outside cwd>/x.zip --force → exit 1; refused as outside the working directory after links are followed; nothing written there
7. run download <app without live version> → exit 1 with the no-live-version message

- Verification: exit codes, file hashes before and after (spec B3, B4)
- Disposition: automate — run by verification

### hosted-app-commands_TC_010 — folder entries the platform always rejects are refused and named before upload; inner links are named

**Preconditions**

- folders holding a .env file, a .git/ folder, a .map file, and a symlink

1. run deploy <folder with .env, .git/config, app.js.map> --dry-run → exit 1; each of the three entries is named
2. run deploy <folder with an inner symlink> --dry-run → the symlink is named and not followed

- Verification: exit codes and named entries (spec C1, C2)
- Disposition: automate — run by verification

### hosted-app-commands_TC_011 — a signal during the wait or --timeout leaves the version and prints the next commands; a signal during the transfer cancels the version

**Preconditions**

- an app owned by the test user
- a folder with a multi-megabyte asset, so the transfer is still running when the signal lands

1. run deploy page.html --app <app-id> --timeout 1 --json → exit 1; the final JSON has both ids and a timeout status; the commands to check and activate the version are printed
2. run deploy page.html --app <app-id>, send SIGINT after the version id is printed, during the wait → the command ends non-zero; the version is not canceled; the next commands are printed
3. run deploy <large folder> --app <app-id> --json and send SIGINT as soon as the version id line reaches stderr, while the transfer runs (between start and complete) → the command ends non-zero and cancels that version: the final JSON says canceled, and get shows the version canceled with no open upload left (only when the cancel itself fails does it print cancel <app-id> <version-id>)
4. run deploy <large folder> --app <app-id> --json, freeze the CLI (SIGSTOP) as soon as the version id line reaches stderr, hold it frozen 2 s, 10 s and 30 s (one run each), then send SIGINT and resume it (SIGCONT) → each run ends non-zero and cancels that version: the final JSON says canceled, get shows the version canceled and uploads lists no open upload for it
5. run get <app-id> --json after validation finishes → both versions exist and are accepted, none canceled

- Verification: exit codes, final JSON, version states read back; the frozen-transfer step is repeated with three hold times (spec C5 timeout; C9 signal between start and complete cancels, signal during the wait leaves the version)
- Disposition: automate — run by verification

### hosted-app-commands_TC_012 — uploads lists every open upload on the caller's apps with its start time, cancels them, and refuses to cancel an accepted version

**Preconditions**

- an app with an accepted version
- an open upload (a deploy held between start and complete) on an app of the test user

1. run uploads --json and uploads --app <app-id> --json while nothing is open → exit 0; an empty list
2. hold a deploy between start and complete, then run uploads --app <app-id> --json → exit 0; the open upload is listed with its start time
3. hold a deploy between start and complete, deploy a newer version to the same app to completion, then run uploads --json (no --app) and uploads --app <app-id> --json → both list the older open upload: it is an open upload on the caller's own app
4. run uploads --cancel <open version-id> → exit 0; the upload is canceled and get shows the version canceled
5. run cancel <app-id> <accepted-version-id> → exit 1 with a refusal message and no stack trace; the version stays accepted

- Verification: exit codes, JSON shape and ids, version state read back (spec C10)
- Disposition: automate — run by verification

### hosted-app-commands_TC_013 — update with the etag from get, refusal of a stale etag, then delete

**Preconditions**

- an app created by this run

1. run update <app-id> --name <new> (no --etag) → exit 0; get shows the new name
2. run update <app-id> --description <text> --etag <etag from before the first update> → exit 1; nothing changes; the user is told to re-read the app with get
3. run update <app-id> --description <text> --etag <current etag from get> → exit 0; get shows the new description
4. run delete <app-id>, then get <app-id> → delete exits 0; get exits 1 with a not-found message

- Verification: exit codes and read-back with get --json (spec C8)
- Disposition: automate — run by verification

### hosted-app-commands_TC_014 — html-report build --hosted passes a self-contained page and refuses one that loads from other sites

**Preconditions**

- a self-contained report source and one that loads a script from another site, inside a scratch folder

1. run build.mjs <self-contained source> --out <built> --hosted → exit 0
2. run build.mjs <source loading another site> --out <built> --hosted → non-zero exit with 'not ready for hosting'
3. run build.mjs <source> --hosted --cdn → refused, non-zero exit
4. run build.mjs <source loading another site> --out <built> (no --hosted) → exit 0, as before the change

- Verification: exit codes and message text (spec D2)
- Disposition: automate — run by verification

### hosted-app-commands_TC_015 — existing sdk commands still work with the shared client changes

**Preconditions**

- CLI signed in as the hosted-app test user

1. run sdk users me --json → exit 0; valid JSON for the signed-in user
2. run sdk assistants list --json → exit 0; valid JSON list

- Verification: exit codes and JSON parse (spec A1, existing sdk commands still pass)
- Disposition: automate — run by verification

