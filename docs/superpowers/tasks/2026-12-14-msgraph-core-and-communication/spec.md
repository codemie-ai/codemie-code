# Spec: `codemie msgraph` foundation and communication commands

Ticket EPMCDME-19073 (child of EPMCDME-19071). Size L (25/36). Source of truth for flags, shapes, limits and
error codes: the parent story's **Command Contract** (`docs/stories/2026-12-14-msgraph-native-cli-commands/story.md`).
This spec does not repeat that contract; where it says "per contract", the parent table applies. AC1-AC23 and the
non-goals below are this subtask's `story.md` (same ids); AC24 and up were added after the architecture review.

## Goal

Add a native TypeScript `codemie msgraph` family: the shared foundation (sign-in, transport, output, write
safety, fake-Graph switch) and the groups `auth, me, search, mail, calendar, teams, meetings, people, graph`,
plus the launcher's `CODEMIE_MSGRAPH_HEADLESS=1`. `msgraph.js`, its tests, SKILL.md and README stay untouched
(story NG1); this change only adds.

## Approach

New directory `src/cli/commands/msgraph/`, registered in `src/cli/program.ts:92-122` with
`addCommand(createMsgraphCommand())`. Structure mirrors `src/cli/commands/sdk/` (`sdk/index.ts:12`: one
`Command` per group, each file a subcommand factory). Help and completion pick the family up from the live
command tree (`related-commands.ts:134`, `completion.ts:30`; analysis claim, confirm in the plan stage).

**Modules and dependency direction** (one way only; the sibling story adds groups and seams, not edits):

| Module | Holds | Depends on |
|---|---|---|
| `env` | `resolveMsgraphEnv()` | nothing in this family |
| `auth` | PKCE sign-in, loopback listener, token cache, scope check | `env` |
| `graph` | request-target builder, core send, retry, paging, deadline, write-outcome classification | `env`, a token-provider interface (not `auth`) |
| `output` | shapers, list helper, text renderer, `--fields/--limit/--all/--page`, compact JSON writer, error document | `graph` types |
| `write` | write gate, dry run, body conversion, AI disclosure | `output`, `graph` types |
| `groups/*` | one file per group | the modules above, never each other |
| `index` | assembles the command | all |

Three seams the sibling uses without editing the foundation: register a shaper, declare list caps and scopes per
command, call the write gate with a `would` builder.

1. **Auth and token store.** Authorization Code + PKCE (S256) in the system browser, client
   `3d7688c6-f449-4d04-8b0d-57d94818e922`, tenant `common`, the same 24 delegated scopes as today
   (`msgraph.js:35-49`), overridable only through `CODEMIE_MSGRAPH_CLIENT_ID` / `CODEMIE_MSGRAPH_TENANT`.
   The redirect is `http://localhost:<port>` with no path, which the Entra registration requires. The existing
   `startCallbackServer` answers only `/callback` (`src/mcp/auth/callback-server.ts:100`), so msgraph gets its
   own small loopback listener (127.0.0.1 and `[::1]`, same port, 5-minute wait, only a request with the right
   `state` counts; an `[::1]` bind failure is not fatal when `127.0.0.1` is bound). It reuses the callback
   server's page sanitising, HTML escaping and security headers by exporting them from `callback-server.ts`
   (additive, no behaviour change), not by copying them. Browser launch reuses `openUrlInBrowser`
   (`src/utils/browser.ts:8`). The authorize URL is printed to stderr before the browser opens; when the
   browser cannot be launched and stdin is not a TTY, exit 2 with that URL. Both listeners close on success,
   timeout, SIGINT and SIGTERM.
2. **Token cache.** `~/.ms_graph_token_cache.json`, shape `{access_token, refresh_token, expires_at (unix s),
   username, client_id}`. Written through `writePrivateJson` (`src/cli/commands/analytics/sync/private-file.ts:23`,
   temp file created 0600, chmod, rename; imported in place, not moved). Refresh when under 60 s remain, as today.
   A refresh of a legacy cache rewrites it with `client_id`. Validity per D10: no `client_id` is accepted only
   for the default client; a mismatch, an unreadable or partly written file is `not_signed_in`. Because the
   legacy script writes the file non-atomically, a parse failure is re-read once after about 150 ms before
   it counts as unreadable.
3. **Non-interactive rule.** A data command with no valid token opens the browser only when `canPromptUser()`
   (`src/utils/interactive.ts:33`), read once into the resolved environment, is true; otherwise exit 2
   `not_signed_in` with hint `codemie msgraph auth login`. Inside a launched agent session `canPromptUser()` is
   always false (`CODEMIE_AGENT` is set), so the printed hint is the only way forward. `auth login` always
   opens the browser.
4. **Scope check.** Granted scopes come from the access token's `scp` claim. Each command declares the scope(s)
   it needs; a missing one gives exit 2 `scope_not_granted`, naming it, hint "a tenant admin must consent"
   (D11). The check runs only when `scp` is readable; an unreadable `scp` skips it and a Graph 403 stays
   `graph_error`, as does a 403 on a command whose scope is present. `search` checks per kind: a kind whose
   scope is missing is skipped and reported in `errors` as `scope_not_granted`; exit 2 only when every
   requested kind lacks its scope. `auth claims` prints upn, tenant, `oid`, `deviceid`, `amr` and scopes.
5. **Request transport** (one contract for every Graph call, including the sibling's):
   - **Environment.** Nothing below reads `process.env`; it all comes from the frozen object `resolveMsgraphEnv()`
     returns (see item 8).
   - **Request target.** One builder, used by every request, paging continuation and nextLink. It
     string-concatenates a relative path and query onto the fixed base `https://graph.microsoft.com/v1.0` (or the
     validated fake origin; `beta` only for the AI-insights fallback, as `msgraph.js:1283`); every path segment
     is percent-encoded. After construction the URL is parsed and its origin must equal the allowed origin and
     its path must start with the version prefix, else exit 1 `invalid_input` and no request. A Graph-returned
     `@odata.nextLink` goes through the same check (its origin must be Graph's, or is rewritten to the fake
     origin first); a link to any other host is an error, never followed. Hard page cap and loop guard as
     `graphGetAll` (`msgraph.js:140`).
   - **One core send, three body kinds and two auth kinds.** Bodies: JSON, text (own `Accept`, e.g. transcripts),
     bytes. Auth: bearer, or a pre-authorised absolute URL (an upload `uploadUrl`) used exactly as returned,
     https only (the fake's own origin under the fake), no bearer, retried on 429 only, never re-sent on 5xx.
     The host refusal applies to the base and nextLinks, not to a real `uploadUrl`. Download redirects are
     followed without the bearer.
   - **Token provider.** The transport takes `getToken()`, not a token value. A 401 refreshes once and retries
     once; a second 401 is exit 2 `not_signed_in`.
   - **Timeouts and retry.** Per-attempt idle timeout 60 s (`MSGRAPH_REQUEST_TIMEOUT_MS`), cut to the time left
     in the command. Retry per contract (429 always, 503 reads only, 3 tries, `Retry-After` capped at 60 s; a
     missing or HTTP-date `Retry-After` waits 2 s then 4 s). A command-wide deadline
     (`MSGRAPH_TOTAL_TIMEOUT_MS`, default 100 s, assumption to confirm against the agent shells' limit in the
     plan stage) is checked before every retry sleep and every page; a wait longer than the time left fails at
     once with `graph_error` stating the wait.
   - **Write outcome.** For a write, a 4xx answer (429 after its retries included) is a definite failure; a
     timeout, connection reset, 5xx or the deadline cutting an in-flight request is `outcome_unknown`. A write
     is never re-sent after an unknown outcome (D13). Headers `Prefer: outlook.timezone="UTC"` and
     `ConsistencyLevel: eventual` where `$search`/`$count` is used.
6. **Output.** One shaper per entity (mail, event, chat, chat message, channel post, person, search result,
   drive item `id, name, folder, size, at, by, url, ref` for `search` file hits, dry run), a text renderer (one
   line per item, footer when cut) and `--json` / `--fields` / `--limit` / `--all` / `--page` handled once for
   all list commands. `--page` carries an opaque `next` token holding only the issuing command, a relative path
   and query; on use it is rebuilt through the request-target builder and rejected on a different command or
   endpoint. msgraph has its own unindented JSON writer, and its error is an object `{code, message, hint}`
   (not `sdk`'s string), so it does not import `outputJson` from `sdk/utils`. Errors: one line on stderr, or the
   contract's error document on stdout with `--json`. Text times use the local zone label as `msgraph.js` does
   (`fmtDt` :429, `fmtLocal` :468).
7. **Write safety.** One gate used by every write: validate input (recipients, non-empty body, `--file` xor
   `--text`; exit 1 before any request), render the dry run (`sent:false, would, next`, listing attachment paths
   and sizes), and send only with `--yes`. `CODEMIE_MSGRAPH_HEADLESS` set to anything non-empty other than `0`
   or `false`, plus `--yes`, exits 3 `write_refused`; `mail draft`, including `--attach`, is exempt.
   - **Body conversion.** `--file` Markdown becomes HTML through a small in-repo converter (headings,
     paragraphs, emphasis, lists, links, code) that HTML-escapes all text and emits only that tag set; no new
     dependency. Inbound mail bodies are requested as text (`Prefer: outlook.body-content-type="text"`), an HTML
     body is reduced to text, and nothing is rendered. Quoted history is cut by in-repo heuristics.
   - **AI disclosure.** `--ai <model>` appends an italic line, included in the dry run.
   - **Draft then send.** The draft id is printed to stderr as soon as it is created. The draft is deleted only
     after a definite 4xx from the send call; on `outcome_unknown` or any other failure it is kept and its id
     printed. An unknown outcome is exit 1 `graph_error` with `outcome_unknown: true` and a hint to check Sent
     Items, the chat or the calendar. No automatic re-send.
   - **Local files.** `--out` refuses an existing file unless `--force` (a flag this spec adds to the contract).
8. **Resolved environment and fake Graph.** `resolveMsgraphEnv()` runs once in the command's preAction hook and
   returns one frozen object: base origin, allowed hosts, whether login is allowed, client id, tenant, headless,
   `canPrompt`, request and total timeouts. `CODEMIE_MSGRAPH_TEST_GRAPH` is parsed with `new URL`: protocol
   `http:`, `hostname` exactly `127.0.0.1`, `[::1]` or `localhost` (no prefix or substring match), no
   credentials, no path beyond `/`, no query. Anything else, `auth login`, any `login.microsoftonline.com` call
   and any non-Graph host are refused at startup. Every Graph request (nextLinks and beta URLs rewritten to that
   origin) goes there, and an `uploadUrl` the fake returns is on its own origin. The token comes from a cache
   file in a temp HOME. The switch is deliberately present in production builds.
9. **Launcher.** In `AgentCLI.handleRun` (`src/agents/core/AgentCLI.ts:450-501`), beside the other derived keys,
   assign `providerEnv.CODEMIE_MSGRAPH_HEADLESS = '1'` when `options.task`, the explicit `options.silent` flag,
   or `CODEMIE_NO_PROMPTS=1` is present and no value is set yet; the adapter merges `providerEnv` over
   `process.env` for every agent (`BaseAgentAdapter.ts:732-736`). The variable name and the trigger predicate are
   exported from `src/utils/interactive.ts` and the msgraph command imports the name from there, so the two
   layers cannot drift; a one-line comment there says how the rule differs from the other four "cannot ask"
   rules. It is not keyed on the auto-silent that non-TTY or ACP launches get, so interactive and ACP IDE
   sessions are unaffected. A value already set by the user is kept.
10. **Secret hygiene.** Tokens, codes and pre-authorised upload URLs never go to `logger` (use `sanitizeLogArgs`),
    error messages, or process arguments (the auth code travels only on the loopback request and the token POST
    body).

## Command parity (AC2)

`login/logout/status/claims` -> `auth login|logout|status|claims`; `me` -> `me`; `emails` -> `mail
list|read|send|reply|draft` (conversation mode -> `read --thread`, oldest first, sorted client-side because Graph
rejects `$orderby` with a conversationId filter, `msgraph.js:773`; draft attachments keep today's behaviour,
inline under 3,000,000 B and an upload session up to 150 MiB, `msgraph.js:58-60`; `send --attach`, listed in the
contract but absent from `msgraph.js`, reuses that path: create draft, attach, send, with the dry run listing
names and sizes); `calendar` -> `calendar events|event|create|availability|respond`; `teams`/`channels` ->
`teams chats|read|send|list|channel|replies|post|members|user` (keep the `/me/joinedTeams` 403 fallback to
`/me/memberOf`; `--to email` for DMs scans up to the `teams chats` hard cap of 200, which `msgraph.js` does not
(it stops at 50), and past it fails with "no existing chat found in the first 200; use `--chat <id>`"; the plan
stage checks whether `POST /chats` with `chatType: oneOnOne` returns the existing chat, which removes the scan);
`transcripts` -> `meetings list|transcript|insights`; `people`/`org` -> `people find|org`. New: `search` (one
`/search/query` request per entity type, merged, per-kind `errors`, hit ids cleaned of `<c0>`/`<ddd/>` markup)
and `graph get` (GET only; the path must start with a single `/` and is checked by the request-target builder).
Mail sender-authentication verdict (`internal|pass|fail|none`) uses only the topmost `Authentication-Results`
header whose authserv-id belongs to the receiving service (name it in the plan stage); any other header, or none,
gives `none`, and `pass` is never inferred from a header the receiver did not stamp.

## Acceptance criteria

- AC1: `codemie msgraph --help` and `<group> --help` list the nine groups, their commands and flags; completion offers them. (story AC1)
- AC2: Each `msgraph.js` command in `login, logout, status, claims, me, emails, calendar, teams, channels, transcripts, people, org` has a mapped command returning the same information, including thread ordering, channel replies, teams-list fallback and calendar time-zone labels. (story AC2)
- AC3: A legacy cache without `client_id` works with the default client with no new sign-in. (story AC3)
- AC4: `auth login` opens the browser, writes the cache atomically at 0600 from creation with `client_id`; `auth status` shows account, client id, tenant, expiry. (story AC4)
- AC5: Client-id mismatch, missing `client_id` with a non-default client, or an unreadable/partial cache is `not_signed_in`, never a crash. (story AC5)
- AC6: With no valid token and no prompt possible, no browser opens; exit 2 `not_signed_in` with the `auth login` hint. (story AC6)
- AC7: A missing scope gives exit 2 `scope_not_granted`, names the scope, says an admin must consent. (story AC7)
- AC8: List commands print one compact line per item, within the default limit, with a footer when cut. (story AC8)
- AC9: `--json` output matches the stable shape with no raw Graph fields, except `graph get`. (story AC9)
- AC10: `--fields` keeps only the listed fields; an unknown field exits 1 listing the valid ones. (story AC10)
- AC11: `mail read <id> --thread` gives each message's new text only, oldest first, with the auth verdict; `--full` gives the whole body. (story AC11)
- AC12: `search` returns hits of the other kinds when one kind fails, with the failure in `errors`, exit 0. (story AC12)
- AC13: `graph get` refuses a path without leading `/`, with `..`, or targeting another host: exit 1, no request. (story AC13)
- AC14: `calendar respond <id> accept --yes` answers the invite; without `--yes` only the dry run prints. (story AC14)
- AC15: `meetings transcript <join-url>` prints text (`--vtt`, `--out`); an external organiser or missing scope is named. (story AC15)
- AC16: Every write in scope without `--yes` prints `sent:false/would/next`, exits 0, changes nothing. (story AC16)
- AC17: Under `--task`, `--silent` or `CODEMIE_NO_PROMPTS=1`, `mail send --yes` exits 3 and sends nothing while `mail draft` works; interactive and ACP IDE sessions send. (story AC17)
- AC18: Empty `--file`, an invalid recipient, or `--file` with `--text` exits 1 before any request. (story AC18)
- AC19: `--ai "<model>"` ends the sent message, and the dry run, with the italic disclosure line. (story AC19)
- AC20: 429 (any command) and 503 (reads) retry up to 3 times honouring `Retry-After` (max 60 s), then fail clearly. (story AC20)
- AC21: A write answered 503 is not re-sent; the error says the outcome is unknown and where to check. (story AC21)
- AC22: `CODEMIE_MSGRAPH_TEST_GRAPH` loopback sends every request to the fake; a non-loopback value, a real sign-in, or a non-Graph host is refused. (story AC22)
- AC23: No token or authorization code appears in logs, process arguments or error output at any log level. (story AC23)
- AC24: `graph get` also refuses a path starting `//` or containing `\`, or `%2e`, `%2f`, `%5c` in any case: exit 1, no request.
- AC25: A `--page` token that is edited, forged, or issued by another command exits 1 `invalid_input` with no request; a Graph nextLink to a host other than Graph's is not followed.
- AC26: A write that ends in a timeout, connection reset, 5xx or the deadline exits 1 `graph_error` with `outcome_unknown` and the check hint, is never re-sent, and a draft created for it is kept with its id printed; the draft is deleted only after a 4xx from the send call.
- AC27: A command that keeps retrying stops at `MSGRAPH_TOTAL_TIMEOUT_MS`; a `Retry-After` longer than the time left fails at once with `graph_error` stating the wait.
- AC28: `search` with one kind's scope missing returns the other kinds with `scope_not_granted` for that kind in `errors`, exit 0; with every kind's scope missing it exits 2; an unreadable `scp` skips the check.
- AC29: A `CODEMIE_MSGRAPH_TEST_GRAPH` value that is a look-alike (`127.0.0.1.example.com`, `127.0.0.1@evil.com`), an https origin, or has credentials is refused at startup before any request.
- AC30: `CODEMIE_MSGRAPH_HEADLESS` set to anything non-empty other than `0`/`false` refuses `--yes` writes; a launcher run sets it only when it is unset.
- AC31: A 401 refreshes the token once and retries once; a second 401 exits 2 `not_signed_in`.
- AC32: A pre-authorised upload URL never appears in logs or error output, and the draft-attachment chunk upload is not re-sent on a 5xx.
- AC33: `--out` onto an existing file exits 1 unless `--force` is given.

## Non-goals

- The `drive`, `sharepoint`, `onenote`, `planner`, `todo` groups, drive upload sessions, the SKILL.md/README rewrite, and removing `msgraph.js` and its tests (story NG1).
- Old `msgraph.js` flag forms as aliases (story NG2).
- `$batch` reads, colleague photos, org-domain detection (story NG3).
- Profile-level client id or tenant override; environment variables only (story NG4).
- Encrypting the token cache; it stays a 0600 plain file shared with other skills (story NG5).
- Notes-to-self and mail-to-self shortcuts beyond `teams send --self` (story NG6).
- Unifying the four existing "cannot ask" rules in the launcher; this change adds a fifth, narrowly named one.
- Refusing unattended launches that carry no `--task`, `--silent` or `CODEMIE_NO_PROMPTS=1` (CI or SDK hosts), and any boundary against an agent that clears the headless variable.

## Decisions

- D1-D16: inherited from the parent story, unchanged, not restated here.
- D17: Shared foundation lives in this subtask, so the sibling only adds groups — user
- Accept the gap that an agent started with `--task` can still send through `node msgraph.js emails --send` until the sibling ships; leave `msgraph.js` and SKILL.md untouched over editing them here — user, answers AR-3
- Fake-Graph integration tests for AC17 and AC20-AC22 are in scope, since the request to implement this story's acceptance criteria is the explicit request for tests under AGENTS.md — user
- Own loopback listener for sign-in over reusing `startCallbackServer`: the registered redirect has no path, the MCP server only answers `/callback`; its sanitising and security-header helpers are exported and shared, not copied.
- Token file written via the existing `writePrivateJson`, imported in place, over moving it to `utils/` with a re-export: smallest blast radius, no existing importer changes.
- A refresh of a legacy cache adds `client_id` over leaving it without: D5 requires it, and the shape stays a superset.
- Scopes read from the access token's `scp` claim over probing Graph: no extra request, and D7 keeps the scope set unchanged.
- An unreadable `scp` skips the scope check over failing as `scope_not_granted`: a personal-account or odd token must not be told to ask an admin.
- `search` checks scopes per kind over one union check: AC12 requires the other kinds' hits to survive.
- Stale-token hint stays as D11 words it ("a tenant admin must consent") over adding "sign in again" when the missing scope is in the configured set: D11 says signing in again does not help; the gap is recorded as a risk.
- Headless set from the explicit `--task`, `--silent` flag and `CODEMIE_NO_PROMPTS=1` over every auto-silent launch: ACP and interactive sessions must keep sending (D15).
- Launcher assigns `providerEnv.CODEMIE_MSGRAPH_HEADLESS` in `handleRun` beside the other derived keys over mutating `process.env` or a per-adapter override: it follows the existing convention and reaches every agent through the same merge.
- The variable name and trigger predicate are exported from `src/utils/interactive.ts` over a literal in each layer: a rename cannot fail silently in the unsafe direction.
- Any non-empty headless value other than `0`/`false` counts as headless over only `1`: `true` must not silently allow sends.
- One request-target builder, a frozen resolved environment and one core send with typed body and auth kinds over per-feature request code: the checks cannot be forgotten in one layer.
- `--page` token holds a relative path and the issuing command, re-checked on use, over wrapping a full URL: a caller-edited token cannot choose the host.
- A write's timeout, reset or 5xx is an unknown outcome and the draft is kept over deleting it on any failure: deleting loses the only copy, re-running sends twice.
- A command-wide deadline over per-request limits only: throttling must not outlast the agent tool's own limit.
- Markdown to HTML by a small in-repo converter and inbound mail as text over adding a Markdown or HTML library: no dependency in `package.json`, a closed outbound tag set, nothing rendered.
- `mail send --attach` reuses the draft path over rejecting the flag: the contract lists it.
- `--out` refuses to overwrite without `--force` over silent overwrite: local file writes sit outside the write gate.
- Mail draft attachments keep `msgraph.js` behaviour (inline and upload session) over dropping the large-file path: AC2 requires `emails` parity; NG1's "upload sessions" is read as drive uploads.
- Mail sender-authentication verdict from the receiver-stamped `Authentication-Results` over a Graph-side field or any matching header: Graph exposes no verdict property and a sender can write other headers.

## Risks and assumptions

- Known gap (user decision, AR-3): until the sibling story ships, SKILL.md calls `msgraph.js`, which ignores `CODEMIE_MSGRAPH_HEADLESS` and writes at once, so AC16-AC17 hold only for `codemie msgraph`. The variable is a convention an agent's shell can clear; launches by CI or SDK hosts without `--task` are not refused (D15).
- A token issued before a scope was added to the set gets the D11 hint, which says signing in again does not help; it would help in that case.
- Assumption: other skills reading the shared cache tolerate the added `client_id` field (SKILL.md:59 mentions a notify skill; unverified, outside this repo).
- Assumption, plan-stage first check: `internetMessageHeaders` returns `Authentication-Results` for one internal, one external and one forged message, and the receiving service's authserv-id is known. If it is not returned, the verdict is dropped and AC11 narrows rather than ship `none` everywhere; that change needs the requester.
- Assumption: a personal-account token carries a readable `scp`; unverified. The rule in Approach 4 is safe either way.
- Assumption: a draft-attachment `uploadUrl` is https; its host is not pinned to Graph's.
- Assumption: 100 s as the total-timeout default sits below the agent shells' limit (Claude Code Bash, codex exec); not measured.
- Assumption: Entra refresh-token rotation tolerates two parallel refreshes; check in planning.
- Story NG1 says "upload sessions" without qualifying; this spec reads it as drive uploads, so mail draft attachment upload sessions stay in scope for parity.
- The fake-Graph switch needs integration tests under `tests/integration` (AC17, AC20-AC22, plus the new criteria); the existing `https.request` preload (`tests/helpers/msgraph-runner.ts`) cannot drive ESM TypeScript, which is why AC22 exists.
- Two implementations (`msgraph.js` and `codemie msgraph`) coexist until the sibling ships; both share the cache file.
