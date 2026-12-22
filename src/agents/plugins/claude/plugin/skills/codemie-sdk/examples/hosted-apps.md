# Hosted Apps Examples

A hosted app is a page or small site that CodeMie serves from its own address. You upload an `.html` or `.htm` file, a `.zip`, or a folder inside the working directory; each upload is a version, and one version is live at a time.

## Publish a page (build, find, confirm, dry-run, deploy, check, activate)

Follow the steps in order.

**1. Build the page for hosting.** A hosted page must load nothing from other sites, so build it with `--hosted`, never `--cdn`:

```bash
node ${CLAUDE_PLUGIN_ROOT}/skills/codemie-html-report/scripts/build.mjs page.src.html --out page.html --hosted
```

Exit 2 with "Not ready for hosting: loads from <hosts/files>" means the page still loads from another site or file; fix the source and build again. `--hosted` with `--cdn` exits 1 ("cannot be combined").

**2. Pick the app.** If the user gave an app id, use it as `--app <id>`. Otherwise search both scopes, show the matches (id, name, project, creator, live version) and ask which app to use or whether to create a new one:

```bash
codemie sdk hosted-apps list --scope mine --search "<text>" --json
codemie sdk hosted-apps list --scope project --search "<text>" --json
```

Every command runs as the signed-in user, and each row's `access` is what that user may do: `manage` (deploy a new version, activate, update, delete, download) or `view`. Offer only `manage` apps for a new version. For a `view` app, tell the user they can open it but only its creator, an admin of its project or a platform admin can change it, and offer a new app instead. Apps shared with the user by name are in `--scope shared` (always `view`).

**3. Confirm a new app's details.** For a new app, ask the user to confirm the name, description and project before deploying (see Project Clarification in `SKILL.md`). All three are required.

**4. Dry run.** Nothing is uploaded; the command checks the input and scans it for other sites:

```bash
codemie sdk hosted-apps deploy page.html --name "Q3 report" --description "Quarterly numbers" --project my-project --dry-run --json
# existing app
codemie sdk hosted-apps deploy page.html --app <app-id> --dry-run --json
```

A dry run checks the limits only. For a folder or ZIP the platform checks the file types (browser build files only) after upload, so a version can still be rejected for a file such as `README.md`.

If it lists other sites (`other_sites`), name them to the user and say that the scan finds references in HTML and CSS and absolute URLs written into inline scripts, so a URL a script builds or keeps in a variable can go unlisted. A `scan_warning` means there was no scan; say so. Deploy only after the user says yes.

**Routing.** Pass `--spa` for a single-page app whose own router handles paths (React Router, Vue Router and the like), so deep links and page reloads serve its entry page. With `--app`, deploy keeps the routing of the live version unless `--spa` or `--no-spa` is given, and prints which it used (`routing` in the `--json` result).

**5. Deploy without `--activate`.** Run it in the foreground with the Bash tool's `timeout` at its maximum (`600000`) and `--timeout` 60 s below it (`540`), with `--json`, as step 6 reads the result:

```bash
codemie sdk hosted-apps deploy page.html --name "Q3 report" --description "Quarterly numbers" --project my-project --timeout 540 --json
# new version of an existing app
codemie sdk hosted-apps deploy page.html --app <app-id> --timeout 540 --json
```

Deploy prints the app id as soon as the app exists and the version id as soon as the version exists (under `--json` each is one JSON line on stderr). Tell the user each id as it appears. Deploy waits for validation and ends on its own within `--timeout`.

If the Bash tool still moves the command to the background at its limit, do not stop it and do not deploy again: stopping sends SIGTERM, which cancels an upload that is still transferring. Read its output when it finishes.

**6. Check the result.** Read `status` in the `--json` result (`app_id`, `version_id`, `status`, `link`, `routing`, `warnings`, `other_sites`, `links`). `link` is the app's page in the CodeMie UI, null when the platform publishes none; it shows the live version, so before activation it does not show this one:

| status | Meaning and next step |
|---|---|
| `accepted` | Ready. If `warnings` is not empty (a file the page refers to is missing from the upload, a load from another site, a restricted capability), name them to the user. Go to step 7. |
| `failed`, `rejected` | Validation refused it. Run `get <app-id> --version <version-id>` to read the report, fix the page, build and deploy again with `--app`. |
| `upload_failed` | The upload did not finish (`error` says why), so nothing was checked and the page may be fine. Do not edit it. Run `get <app-id>` and `uploads --app <app-id>` (an `app_id` means the app exists), then deploy again with `--app <app-id>`. |
| `canceled` | The version was canceled. Deploy again with `--app <app-id>`. |
| `awaiting_configuration` | Roots and entries are listed. Rerun `deploy --app <app-id> --version <version-id> --site-root <dir> --entry <file>` with the user's choice. `--entry` is the page inside the site root (`--site-root dist --entry index.html`); the listed form `dist/index.html` works too. `.` is the upload's top level. |
| `refused` | The input breaks a limit or a platform rule, named in `refusals`. Nothing was uploaded; fix the input and deploy again. |
| `timeout`, `interrupted`, `error` | Outcome unclear. Do not deploy again yet; run `get`, then `activate` (below). |

Exit codes: 0 ok, 1 failure, refusal or timeout, 130 interrupted.

After a timeout, a kill or any unclear outcome:

```bash
codemie sdk hosted-apps get <app-id>
```

If `get` shows the version ready (validation passed), go to step 7 and run `activate`. Deploy again with `--app <app-id>` only when `get` shows that version canceled, or no version.

**7. Activate after a yes.** Ask the user before making the version live, naming any `warnings` from step 6 in the question:

```bash
codemie sdk hosted-apps activate <app-id> <version-id>
```

It prints `Open it at: <link>`. Give the user that link and say, briefly:

- The link opens the app in CodeMie, where they can see how it looks. A new app is private until they share it.
- On the app's page in CodeMie they can share it: **Share** to pick people, or **Copy share link** for anyone with a CodeMie account (both can view, not change it), or **Publish to Marketplace** to show it to every CodeMie user.
- Sharing is done in CodeMie, not from the CLI.

## Change an app

- If the app's source is in the workspace, edit the source, build it again with `--hosted`, and run the steps above with `--app <app-id>`.
- Otherwise download the live original, change it, build or check it, and deploy it with `--app`:

```bash
codemie sdk hosted-apps download <app-id>
codemie sdk hosted-apps download <app-id> --version <version-id> --output ./original.html --force
```

The download is the original upload and lands inside the working directory (`--output` takes a file or a directory; `--force` replaces an existing target). If it says the server cannot download hosted apps yet, the CodeMie instance is older than the download feature: tell the user, and ask for the source files instead.

`--app` keeps the app's name, description and project; deploy refuses `--name`, `--description` or `--project` with it. Change the name or description with `update` (below).

Rename or re-describe an app without a new version:

```bash
codemie sdk hosted-apps get <app-id>                      # shows the etag
codemie sdk hosted-apps update <app-id> --name "New name" --description "New text" [--etag <etag>]
```

## Inspect and clean up

```bash
codemie sdk hosted-apps get <app-id> --version <version-id>   # adds that version's validation report
codemie sdk hosted-apps uploads --app <app-id>                # uploads in progress
codemie sdk hosted-apps cancel <app-id> <version-id>
codemie sdk hosted-apps delete <app-id>                       # ask the user first
```

**List columns:** ID, Name, Project, Creator, Active version. Every command takes `--json`. `list` pages with `--limit` and `--cursor`.
