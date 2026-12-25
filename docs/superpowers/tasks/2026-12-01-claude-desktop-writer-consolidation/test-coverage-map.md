# Coverage map: `writeDesktopConfig` tests -> the surviving path

Written after re-reading `desktop.test.ts` (3433 lines). Line numbers re-verified against that file. Short names:
`DC` = `desktop-connect.test.ts`, `MM` = `desktop-connect.managed-mcp.test.ts`, `PR` = `desktop-connect.profile.test.ts`
(all under `src/cli/commands/proxy/connectors/__tests__/`). `MERGE` = the `mergeManagedMcpServers contracts` block in `MM`.

Order note: the plan puts this map before the ports. The ports were written first against the live path and the map was
then written from the final titles, so every (b) row names a test that exists and passes.

Result classes: (a) existing live test, (b) new test on the live path, (c) removed with reason.

## A. `describe('writeDesktopConfig')`, T:630-1613, 54 `it` blocks

| T line | Old behaviour | Class | Live test |
|---|---|---|---|
| 654 | no library: creates `<uuid>.json` + `_meta.json` | (b) | MM "creates <uuid>.json and _meta.json with the CodeMie entry when there is no library (:654)" |
| 673 | project forwarded, no `inferenceModels` | (b) | PR "forwards the profile project to the model check ... (:673)" |
| 691 | project allows no Claude models: names project | (b) | PR "names the project when it allows no Claude models (:691)" |
| 702 | models match none of the curated set | (b) | PR "connects a project whose Claude models match none of the curated set (:702)" |
| 714 | upstream catalog 5xx still writes | (b) | PR "still writes the profile when the upstream model catalog fails (:714)" |
| 727 | applied entry with no file: append + activate | (c) | removed: strict reads. The live path aborts on a listed profile whose file is missing (DC "aborts when a listed profile file is missing, naming it") |
| 747 | applied renamed entry already pointing at the proxy keeps its name, `activated:false` | (c) | removed: an unrecorded loopback profile of CodeMie's shape is `legacy` and left alone (`desktop-library.test.ts` legacy cases; DC "never offers a legacy profile ...") |
| 763 | writes the entry the gate resolved (not in library yet) | (b) | PR "writes the entry the connect gate resolved, even when it is not in the library yet (:763)" |
| 816 | other config applied: writes CodeMie entry, activates, others untouched, OIDC/Bedrock removed | (b) | PR "while another profile is applied, writes the CodeMie profile, applies it and leaves the other byte-identical (:816)" |
| 846 | user MCP server in the CodeMie entry kept | (b) | MM "keeps an MCP server the user added to the CodeMie profile, beside the defaults (:846)" |
| 855 | already applied: `_meta.json` bytes untouched | (c) | removed: the live path always rewrites `_meta.json` (and adds the state record); no byte-identity contract on the surviving path |
| 866 | `appliedId` `'../outside'`: fresh UUID | (b) | PR "writes a fresh UUID profile and touches nothing outside the library when appliedId leads outside it (:866)" |
| 880 | `appliedId` empty: fresh UUID | (b) | PR "writes a fresh UUID profile when appliedId is empty (:880)" |
| 892 | stale non-gateway applied entry left alone | (b) | PR "appends a CodeMie entry and leaves a stale non-gateway applied entry alone (:892)" |
| 912 | non-inference keys kept, URL overwritten | (b) | PR "keeps non-inference keys and overwrites the gateway URL (:912)" |
| 927 | stale `inferenceModels` / discovery false removed | (b) | PR "removes a model list written by an earlier connect ... (:927)" |
| 942 | discovery returns nothing: throws | (b) | PR "fails fast, naming the proxy, when discovery returns nothing and there is no project (:942)" |
| 952 | vertex-only catalog succeeds | (b) | MM "connects a vertex-only catalog (:952)" |
| 969 | four inference keys overwritten from `bedrock` provider | (b) + (c) for one part | PR "overwrites the four inference keys, ending on the gateway provider ... (:969)" (existing gateway profile). The old seed was a profile NAMED "CodeMie Proxy" on provider `bedrock`; the live path never rewrites a profile it did not write (AC9, `resolveCodemieId` gives a new id), pinned by PR "leaves a profile named CodeMie Proxy that runs on another provider (bedrock) alone and writes a new one beside it". The rewrite-in-place of a bedrock-provider profile is removed on purpose |
| 988 | named key written, catalog read with shared key, read-back | (b) | PR "checks the catalog with the shared key, writes the named key, and reads back as pointed at the local proxy (:988)" |
| 1000 | shared-key profile rewritten to named key, also on second connect | (b) | PR "rewrites a profile named CodeMie Proxy that holds the shared key to the named key, also on a second connect (:1000)". Pre-decided as removed; it works live because the profile is named "CodeMie Proxy" (unclaimed name rule), so it is ported instead |
| 1012 | disconnect removes the named key | (b) | PR "removes the named key again on disconnect (:1012)" (connect then `removeDesktopConfig`; nothing more of the writer) |
| 1020 | every `inferenceBedrock*` removed | (b) | PR "removes every inferenceBedrock* key in the same rewrite and ends on the gateway provider (:1020)" |
| 1040 | sign-in mode keys removed, static pinned | (b) | PR "drops a sign-in mode left by ... (:1040)" |
| 1086 | org servers written, marker has names | (b) | MM "writes org MCP servers beside the bundled defaults and records their names for revocation (:1086)" (also DC "writes the managed-MCP record upstream's way") |
| 1102 | dropped org server revoked next run | (b) | MM "revokes a managed server removed from the org list on the next run ... (:1102)" (also DC "a successful org-catalog fetch that drops a server revokes it") |
| 1116 | state path under codemie home | (b) | PR "keeps the managed-state file under the codemie home, next to the lock (:1116)" |
| 1120 | corrupt marker treated as empty | (b) | PR "treats a corrupt marker file as empty and still succeeds, writing valid state (:1120)" |
| 1135 | failed fetch: org entry survives, marker bytes unchanged | (b) | PR "leaves the marker bytes unchanged and keeps the org entries when the fetch failed (:1135)" |
| 1151 | org echo of a default not duplicated | (b) | MM "does not duplicate a public default the org catalog echoes (:1151)" |
| 1161 | structured oauth intact | (b) | MM "writes a structured oauth object intact (:1161)" |
| 1178 | legacy `auth: 'oauth'` -> `oauth: true` | (b) | MM "writes oauth: true for a legacy auth enum entry (:1178)" |
| 1189 | `oauth` key omitted, not invented | (b) | MERGE "forwards an entry whose oauth key is omitted without inventing one (:1189, courier contract)" for the merge; MM "resolves an entry that carries no auth at all to oauth: false, as the mapper does (:1189)" for the live path (the live path takes the catalog through the mapper, which always resolves a value, so a hand-built omitted `oauth` cannot reach the writer) |
| 1207 | backend replaces default by name | (b) | MM (:1207) |
| 1221 | backend replaces default by URL | (b) | MM (:1221) |
| 1234 | failed fetch keeps name-shadowing org entry | (b) | MM (:1234) |
| 1253 | failed fetch keeps URL-shadowing org entry | (b) | MM (:1253) |
| 1268 | first run failed fetch seeds 7 defaults in order | (b) | MM (:1268) |
| 1276 | user servers kept, one named like a default dropped | (b) | MM (:1276) |
| 1299 | failed fetch + unparseable stored list: `[]` | (a) | DC "a failed org fetch with an unreadable stored managed list (bad JSON text) seeds no bundled defaults" (Task 1) |
| 1316 | failed fetch + non-array stored list: `[]` | (a) | DC "... (a JSON object)" and "... is a number" (Task 1) |
| 1330 | no-auth entry colliding by URL forwarded, downgrade warned | (b) | MM (:1330) |
| 1359 | `oauth:false` forwarded verbatim | (b) | MM (:1359) |
| 1372 | every colliding entry written verbatim | (b) | MM (:1372) |
| 1392 | trailing-slash URL variant: default dropped, no downgrade | (b) | MM (:1392); data also in MERGE (:1557) |
| 1424 | previously managed internal server kept without auth | (b) | MM (:1424) |
| 1448 | downgrade warn fires | (b) | MM "warns once when a colliding backend entry downgrades a bundled default, without the old per-entry payload (:1448)"; MERGE (:1448, :1486) |
| 1464 | no downgrade warn on name-only reuse | (b) | MM (:1464); MERGE (:1464) |
| 1486 | downgrade log payload (count, defaults, names, urls) | (b) data / (c) log shape | MERGE pins `oauthDowngrades` = `{defaultName, backendName, url}`; the live warn carries only `oauthDowngradeCount` (asserted in MM :1448). The old four-field log payload is removed: the live path keeps its count-only downgrade warn |
| 1506 | "Preparing ... payload" info log: written count 7, oauth shape counts | (c) | removed: the live path has no payload log and no `summarizeManagedOauthShapes`; the written-count 7 is covered by MM (:1268) |
| 1528 | displaced default `['Notion']`, name collision, no downgrade | (b) | MERGE (:1528) |
| 1557 | displaced default for trailing-slash variant | (b) | MERGE (:1557) |
| 1583 | no displaced defaults when nothing collides | (b) | MERGE (:1583) |
| 1601 | non-colliding defaults ordered before org entries | (b) | MM (:1601) |

Count of the 54: covered by an existing live test (a) 2 (:1299, :1316); ported (b) 48; removed (c) 4 (:727, :747, :855, :1506).
(:969 and :1189 and :1486 carry a partly removed aspect, listed in their rows; their remaining behaviour is ported.)

## B. The 14 other call lines and the tests around them

| T line | Test | Class | Live test |
|---|---|---|---|
| 1777 | 'empties the target of a linked applied entry ... next connect writes a new file' | (b) | PR "after a disconnect over a linked applied entry, the next connect writes a new file (:1777)". The disconnect half of the old test stays in `removeDesktopConfig` tests |
| 2746 | connect creates a new entry beside a foreign applied sealed gateway | (b) | PR "creates a new CodeMie entry and leaves a foreign applied sealed gateway byte-identical (:2746)" |
| 2846 | 'records the config id of the entry' | (b) | PR "records the config id of the entry it was written for ... (:2843)" |
| 2860 | top-level `managedNames` mirror | (b) | PR "also writes the managed names at the top level ... (:2857)" |
| 2876 | keeps a user server named like another config's managed server | (b) | PR "keeps a user server named like a server managed in another config ... (:2868)" |
| 2894 | revokes a server managed in the same config | (b) | PR "still revokes a server it managed in the same config (:2886)" |
| 2908 | adopts untied state when target is CodeMie-written | (a) | DC "adopts an untied marker state when the existing profile is CodeMie-written" (Task 2) |
| 2922 | ignores untied state when target is not CodeMie-written | (a) | DC "ignores an untied marker state when the existing profile is not CodeMie-written" (Task 2) |
| 2958/2959 | two concurrent connects register one entry | (b) | PR "two concurrent connects on an empty library register one CodeMie Proxy entry (:2954)" |
| 2970 (test around 2980) | stale pin rejected, nothing written | (b) | PR "rejects a pinned target when an owned entry appeared meanwhile, and writes nothing (:2970)"; also DC "stops with nothing written when the CodeMie entry changed ..." |
| 2992 | pin accepted when no owned entry | (b) | PR "accepts a pinned target when no CodeMie entry exists yet (:2989)" |
| 3006 | foreign lock holder gives retry message | (b) | PR "fails with a retry message when another codemie process holds the lock (:2999)" |
| 3178 | `connect()` helper of 'user-edited managed MCP servers' | (b) | PR block "user-edited managed servers across reconnects and disconnects" and "after an interrupted connect": :3189, :3200, :3210, :3219, :3239, :3251, :3268, :3280, :3292, :3304, :3325 (journal order, checked at the profile write; the crash variants :3338/:3352/:3364 cover the recovery), :3338, :3352, :3364, :3377, :3405, :3420 |

Tests in that range that do not call the writer and stay: :2928 (disconnect of tied state), :3016 (disconnect lock), the `reconcileManagedMcpServers` direct tests :3029-3170.

Deliberate semantic changes in the ports of :3239-:3420 (written into the PR file's comments): the live disconnect removes
nothing while a state record exists (it restores the user's profile), so the legacy in-place `removeDesktopConfig` is reached
the way the orchestrator reaches it, by dropping the state record first (`legacyDisconnect`); and the two-profile tests
(:3405, :3420) drop the record between connects to reach each profile, because the live path prefers the recorded profile.
The old "pending journal left behind after a failed write" (:3338-:3364) keeps its crash semantics on the marker rename (the
journal write lands, the final commit does not); the live path additionally restores the record when `_meta.json` fails (DC
"a failed _meta.json write restores the marker to its prior record").

## C. Other files named in the plan

| Item | Class | Action |
|---|---|---|
| `connect-orchestrator.test.ts` (65 hits), `connect-orchestrator.bedrock-gate.test.ts` (9), `index.test.ts` (8): `writeDesktopConfig` | n/a | local aliases of the mocked `connectDesktop`; nothing to port; the alias name stays (renaming is out of scope) |
| `summarizeManagedOauthShapes` stubs at `connect-orchestrator.test.ts:76`, `bedrock-gate.test.ts:52`, `index.test.ts:104` | (c) | removed in Task 6: the symbol goes in Task 7 |
| `desktop-library.test.ts:389-399` | n/a | title/strings reworded in Task 6; the lock-order assertion stays |
| `desktop.test.ts` :142-152 `buildGatewayConfig` | (c) | removed with the symbol: only the dead writer used it; the live `writeProfile` is pinned by `claude-desktop.profile.test.ts` |
| `desktop.test.ts` :2361-2375 `summarizeManagedOauthShapes` | (c) | removed with the symbol: only the dead writer used it |

## Counts

Section A (54): covered (a) 2, ported (b) 48, removed (c) 4.
Section B (call lines): covered (a) 2, ported (b) 12 call sites, removed 0.
Section C: removed 3 stub keys, 2 symbol tests.

Removed with reason (all):
- :727 appended+activated an applied entry with no file: live reads are strict, DC covers the abort.
- :747 kept an applied renamed loopback profile: live treats it as `legacy` and leaves it.
- :855 `_meta.json` byte-identical when already applied: live always rewrites it and the state record.
- :1506 payload log with oauth shape counts: live has no such log; the count 7 is pinned by MM (:1268).
- the log shape of :1486 (four-field downgrade payload); the data it carried is pinned by MERGE.
- the in-place rewrite of a bedrock-provider profile named CodeMie Proxy (:969 seed): live never rewrites a profile it did not write.
- :142-152 `buildGatewayConfig`, :2361-2375 `summarizeManagedOauthShapes`: tests of symbols removed in Task 7.
