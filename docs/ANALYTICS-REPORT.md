# Analytics Report

`codemie analytics --export` generates a **self-contained HTML dashboard** from your local AI session history. No server required — open the file in any browser and explore your data offline. Cost is always computed, whether or not you pass `--export`.

Command groups and deprecated forms: [Proxy and Analytics Commands](PROXY-AND-ANALYTICS.md).

---

## Quick Start

```bash
# Generate report covering all tracked history and open it immediately
codemie analytics --open

# Last 7 days
codemie analytics --open --last 7d

# Specific date range
codemie analytics --open --from 2025-01-01 --to 2025-01-31

# Filter to one project
codemie analytics --open --project codemie-code

# Several projects in one report: a session matching any pattern is included
codemie analytics --open --project /a --project /b

# Save to a specific path
codemie analytics --export -o ~/reports/weekly.html

# Also export the underlying data as JSON
codemie analytics --export both

# Include ALL local agent usage — also the sessions you ran outside CodeMie
codemie analytics --open --include-external always
```

> **If your question is "what did AI actually cost us?", you probably want `--include-external always`.**
> By default the report counts only sessions CodeMie launched. Any time you ran `claude`,
> `codex`, `agy`, `gemini`, `pi`, `omp` (oh-my-pi), or `copilot` directly, that spend is discovered but withheld.
> See [Session provenance](#session-provenance) for why, and for the trade-off.

---

## What the Report Covers

The dashboard reads every AI session CodeMie has tracked — Claude Code, Codex, Antigravity CLI, Gemini, OpenCode, Pi, GitHub Copilot CLI, and the built-in agent — plus native agent logs it discovers automatically on disk. It builds a single portable HTML file with **nine interactive views**, grouped in the sidebar as *Insights*, *Spend*, and *Raw*.

Discovered sessions that CodeMie did not launch are **excluded by default**; see [Session provenance](#session-provenance).

**Which CodeMie sessions the report and the export include.** Every tracked session record under `~/.codemie/sessions/` is read: a live `<id>.json`, a delivered `completed_<id>.json`, and each `/clear` [generation](#terms) `completed_<id>-<gen>.json` as its own session. A session is counted once it has recorded at least one metric delta (a turn, a tool call or a file change) — still running, completed, or completed but not yet delivered to CodeMie alike; a session with no delta yet is left out unless its transcript carries token cost. `--export json` writes the same sessions as the HTML report. A [stranded session](#terms) shows as running until the next CodeMie start finalizes it. A `~/.codemie/sessions/` that does not exist reads as no sessions; one that cannot be listed (`EACCES`, not a folder) fails the report with that error and exits 1.

---

## Terms

- **stranded session** — a session record still `active` whose owner process (the CodeMie wrapper that launched it, recorded as `ownerPid` + its start time) is gone — killed, crashed or closed with its terminal. The next CodeMie start of any agent finalizes it: a synthetic session end (`reason: interrupted`) at its last recorded activity, after a final flush of its transcript (skipped only for a record past the evidence retention); no inactivity threshold applies. A retry budget spent at an earlier start decides nothing before this start sends: the record is closed locally, nothing sent, and marked dropped only when its own attempt ends in a counted failure that spends the budget. A finalize that fails on its own (a file or transcript error, no request) five times in total closes the record locally and reports it dropped as `local errors`, so it does not hold one of the five slots per start for the whole retention.
- **undelivered session** — a `completed` session whose end metric or pending data has not reached CodeMie yet; it keeps its live name `<id>.json` (the file name is the queue) and is renamed `completed_<id>.json` only once delivered. Later CodeMie starts against the same CodeMie host deliver it through their own send path. It is dropped only by the retry budget: after a `counted` failure, once it has been failing for the retry window (24 h by default; `CODEMIE_DELIVERY_RETRY_WINDOW_MS` overrides it) and has spent at least 3 real attempts. The failing clock starts at the first attempt that did not succeed and is cleared by an attempt that succeeds (the next failure starts a new one); an attempt is real when it is not given back. An attempt counts (is a `counted` failure) only when a server answered with a verdict on the request: it was rejected by the application (a JSON 4xx other than 401, 403, 400, 409 and 422, or a JSON 401/403 whose message is the backend's "Access denied", a permission denial that signing in again cannot fix) or answered 2xx without success. It is given back, and spends nothing, when the server rejected the credentials (a 401, or an SSO login page instead of JSON, whatever else the attempt met) or answered a permission denial (a 403: likewise whatever else the attempt met, but it marks no credentials invalid) — the record waits for a re-login or for the permission, and after a 401 or a login page the analytics auth is marked invalid until a re-login succeeds; when no server served it (a refused connection, an unresolved host, an unreachable network, a request that timed out or was reset after it was sent, a 5xx, a 429, or a 4xx whose body is not JSON, such as a gateway's block page), so a hanging or failing server never drops a record; when the exit deadline cut the send; or when the attempt failed locally and made no request (a file or transcript error). Only the evidence retention (`CODEMIE_EVIDENCE_RECORD_IDLE_DAYS`, 90 days by default) bounds an outage: past it the record is dropped with `retention expired`. A JSON 400 or 422 drops the line at once. The session-end metric is re-sent at each later start until the server accepts it or the record leaves the queue, for up to the evidence retention, and it carries no idempotency key (the metric deltas carry `delta_id`, one per emitted metric): a re-send after a request the server already served (a gateway's 502 or 504 is the known case) can repeat it, and the backend is not known to deduplicate it. This is accepted; the payload is not changed.
- **dropped session** — a session that left the delivery queue with its end metric unsent or some of its data undelivered. Its record carries `droppedAt` (epoch ms) and `droppedReason`, one of `rejected by the server` (a JSON 400, 409 or 422; a 409 is the backend's "Conversation is finished", which no retry can change), `retry budget exhausted` (the window and 3 real attempts above), `retention expired` (the session is older than the evidence retention) or `local errors` (a stranded record this launch was to deliver whose finalize failed on its own, with no request, five times in total; it is closed locally with nothing sent). A record that leaves the queue while one of its metric lines or conversation payloads was rejected is marked `rejected by the server` whichever path renames it, and when the rest of a record marked that way is later dropped for another reason the mark takes that reason, so the exit notice reports that drop too. A resent metric batch keeps its `delta_id`, but the backend's `POST /v1/metrics` counts every request and does not read it: a resend after a timeout the server already served is counted twice. A record closed locally by design — another CodeMie host, no CodeMie host, a Claude Desktop record a CLI start closed for its daemon (`desktop-daemon-gone`), a legacy record — is never marked, and neither is a record whose data was all delivered. Claude Desktop delivery applies the same verdict, reasons and timing.
- **exit notice** — when the CodeMie wrapper exits, after its own session record is handled, it prints up to three lines to stderr (and writes them to the log); silence means everything was delivered, and a hook never prints. Dates are local time, `d Mon HH:mm`:
  - its own record is still `<id>.json`: ``CodeMie: this session's analytics are not delivered yet; they will be retried at later `codemie` starts and are not dropped before <date>.`` The date is the failing clock plus the window, or now plus the window when no clock has started.
  - earlier sessions whose closed record this run attempted and that are still queued (a record is counted once per session, with its earliest date; other wrappers' live records are not), one line: `CodeMie: analytics of <n> earlier session(s) are still queued for retry; none is dropped before <earliest date>.`
  - records marked `droppedAt` since this wrapper started, its own and earlier ones, once per session id: ``CodeMie: analytics of these sessions were dropped: <agent> <id8> (started <date>) — <reason>; … and <N> more. Check the connection to CodeMie with `codemie doctor`.`` At most 3 sessions are named; `<id8>` is the first 8 characters of the CodeMie session id.
- **generation** — the part of a Claude Code session before a `/clear`: `/clear` keeps the session id, so each earlier part is kept as `completed_<id>-<gen>.json` (with its `_metrics.jsonl` / `_conversation.jsonl`), `<gen>` being that part's Claude session id; a part whose delivery is still pending stays in the delivery queue as `<new-uuid>.json` with `originSessionId` set to the original id; `--session <uuid>` selects the session, its generations and the parts re-keyed from it.
- **run window** — a record's own slice of a shared transcript: from its `startTime` up to (not including) the `startTime` of the next CodeMie record over the same transcript. A transcript record outside the window belongs to another record and produces no metric delta. The `recordId` dedupe and the run window live in the shared metrics writer, so every agent gets them: a delta whose `recordId` is already in the record's metrics file, or whose time falls outside the window, is dropped (a delta with no usable time is kept). A hook process knows no later record, so its window has no upper bound.

  For Copilot CLI, a resumed or continued `copilot` run's tools, lines, tokens and conversation turns are counted over the same native log from this run's start up to the next CodeMie record's start (its run window); the Cost view prices the run inside that window, and **Priced sessions** counts the sessions the report keeps.
- **legacy record** — an `active` record written before owners were recorded (no `ownerPid`): finalized locally once idle for more than 72 hours, nothing sent.
- **Claude Desktop end reasons** — a Desktop session always ends at its last activity, never at the moment it is finalized: **`reason: desktop-inactive-timeout`** — no activity for 5 minutes; **`reason: desktop-daemon-stop`** — the CodeMie daemon stopped; **`reason: desktop-daemon-restart`** — the CodeMie daemon found it at its start, left `active` by a daemon that is gone; **`reason: desktop-daemon-gone`** — a CodeMie CLI start closed it locally because its daemon was gone (left `<id>.json` for the daemon to deliver at its next start). A record of another CodeMie host (its `codemieUrl`) is never delivered by a CodeMie daemon of another host: an active one of a gone daemon is closed locally as `desktop-daemon-gone` and left for a daemon of that host, a completed one is left as it is. A Desktop session with new activity after its end is reopened under the same record and ends again.

---

## Views

### Overview

![Overview](assets/analytics-report-overview.png)

The landing view. Gives every headline number at a glance:

- **Sessions** — total count with wall-clock duration and turns per session
- **Files & lines** — file operations, lines added/removed, net change
- **Tool calls** — total calls and overall success rate
- **Estimated cost** — API-equivalent spend across priced sessions

Below the headline KPIs, two supplementary sections appear:

**Token usage** breaks down input tokens, output tokens, cache writes (tokens written to the prompt cache), and cache reads (tokens served back from cache), plus a combined total.

**Efficiency summary** shows cache-read cost, bloat percentage (cache reads as a share of total spend), dead session count, and average context per call — all linking to the Efficiency tab for full detail.

Charts: net lines over time (line chart by day) and sessions by model (doughnut). A **Top projects** table rounds out the view with per-project file and line counts, each clickable to open a project drill-down modal.

---

### Agents · Compare

![Agents](assets/analytics-report-agents.png)

Side-by-side comparison across every AI agent that has sessions in the data. For each agent: session count and share of total activity, net lines, turns, tool success rate, and average session duration.

Charts: stacked sessions-per-day by agent, and a doughnut of net lines by agent. A summary table covers sessions, turns, files, net lines, top model, tool success rate, and cost per agent.

Toggle individual agents on or off with the agent pills in the top filter bar to isolate the agents you care about.

---

### Projects

Expandable table of every project. Click a row to reveal its branches; click the project name to open the project modal with a full session list. Columns: sessions, turns, files changed, lines added/removed, net lines, tool success rate, cost.

---

### Tools & Models

Per-tool usage breakdown: call count and success rate rendered as horizontal progress bars (green ≥ 90%, amber ≥ 70%, red below). Token volume by model shown as a horizontal bar chart.

Three additional invocation charts show the top **skills invoked**, **agent subtypes**, and **slash commands** used — ranked by call count across all sessions in view.

---

### Activity

![Activity](assets/analytics-report-activity.png)

Heat map of sessions by weekday × hour of day (local time). Instantly shows when people are actually working with AI. Supported by two bar charts: sessions by hour of day and sessions by weekday.

---

### Efficiency

![Efficiency](assets/analytics-report-efficiency-tab.png)

Focuses on context waste and productivity. Key metrics:

- **Average context / call** — how many cache tokens are re-read on each turn (a proxy for prompt bloat)
- **Bloat %** — cache-read cost as a fraction of total spend
- **Dead sessions** — sessions that consumed real cost but produced zero file changes and zero net lines (pure inference waste)
- **Session depth** — histogram of turns per session to surface sessions that were never compacted or restarted
- **Command effectiveness** — estimated cost per file changed, broken down by dominant slash command
- **Code changes summary** — files written vs. edited, lines added/removed/net

A ranked table of the most bloated sessions and the dead-session list are both clickable to open the session detail modal.

---

### Frameworks · Compare

Groups all sessions by **detected framework or tooling signal** (source classification). For each framework — CodeMie AI Factory, Superpowers, SpecKit, BMAD, OpenSpec, and Pure chat — shows a compact per-session summary plus adoption share.

**What it shows:**

- **Source comparison table** — one row per framework, columns: session count, adoption share (% of sessions in current view), per-session averages (turns, cost, net lines, files changed), and tool success rate. Rows sorted by session count descending.
- **Adoption doughnut chart** — visual share of sessions by source, sized by session count.

Both table and chart respect active date-range, agent, and project filters; adoption share is always relative to sessions in the filtered view (never the full dataset).

**How sources are detected:**

Framework classification is invocation-name-based, implemented in `session-source-detector.ts`. Detectors run in priority order (first match wins); fallback to "Pure chat" if none match. See the [source detector](src/cli/commands/analytics/report/session-source-detector.ts) for the full list and matching patterns.

**Limitation:**

Metrics shown are generic per-session metrics aggregated by source — **no framework-specific or heuristic KPIs** such as spec adherence, task-completion rate, or cycle-time analysis. Session data carries no structured per-framework events, so these deeper signals are not yet available. This view answers *"how is adoption distributed?"* and *"how do session patterns differ by source?"* but not *"how effective is each framework for achieving its methodology goals?"*

---

### Cost

![Cost](assets/analytics-report-cost.png)

Estimated API-equivalent spend (token usage × model pricing). If you use Claude on a subscription, you don't pay per token — this view shows the equivalent metered-API value for benchmarking against alternatives or tracking consumption trends.

> **Why this reads lower than the terminal's live cost.** Cost here is counted **per API response**: each response's token usage is priced exactly once, matching how the provider bills and how Claude Code's own telemetry (`cost.usage`) records it. A single response is written to the native log across several lines (e.g. a `thinking` line and a `tool_use` line, each repeating the same usage), and the live statusline in the terminal sums those lines — so it over-counts multi-part responses and shows a higher number. For sessions heavy on extended thinking plus tool use, expect the report total to sit noticeably below the live statusline; the report figure is the authoritative, de-duplicated one.

Key elements:

- **Coverage banner** — tells you how many sessions were successfully priced and which agents have full, partial, or missing token data
- **Coverage by agent table** — per-agent breakdown of total sessions, priced sessions, sessions with a native log, and coverage status. A Copilot CLI run shares its native log with the runs that resumed it.
- **Cost by agent** — doughnut chart
- **Cost by model** — horizontal bar chart of USD spend per model
- **Most expensive sessions** — top 10 ranked by cost, with per-session token breakdown (input, output, cached)
- **Unpriced models** / **Estimated models** / **Local models (free)** — the same lists shown in the terminal summary (see below)

---

### Model pricing resolution

Prices come from the LiteLLM price file bundled with the package (`src/utils/litellm/model_prices.json`, trimmed to priced rows; its date is in `model_prices.source.json`), the same source Control Plane uses. The CLI never downloads prices at run time: the file is refreshed by `npm run prices:update` when a release is prepared, so a new price list reaches users with a new release. Rates are LiteLLM's USD per token; a rate the row does not list is missing, not 0. There is one exception. An Anthropic Bedrock geography row that lists a 5-minute cache-write rate but no 1-hour one (LiteLLM's `apac.anthropic.claude-haiku-4-5-20251001-v1:0`) takes the 1-hour rate from a sibling geography row of the same model whose input, output, cache-read and cache-write rates are all the same as its own. Without it, 1-hour writes would be priced at the 5-minute rate. Two small in-code tables in `src/utils/litellm-rows.ts` sit next to it: `CODEMIE_PRICES` (CodeMie's own `claude-smart-router` alias, merged over the LiteLLM rows) and `LOCAL_FALLBACK_PRICES` (hand-kept rows for a few models LiteLLM has no direct row for, used only when no LiteLLM row has the key, always flagged estimated). A LiteLLM model listed only under a provider prefix (`provider/model`) is also reachable by its bare name; provider rows are grouped by table key (`gemini-3.1-pro` and `gemini-3-1-pro` compete as one name). When the model vendor's own row is among them (`moonshot/` for Kimi, `xai/` for Grok, `gemini/` then `vertex_ai/` for Gemini, `zai/` for GLM, `minimax/`, `deepseek/`, `mistral/`, `dashscope/` for Qwen), the bare name takes it as an exact price, sent in `price_meta`; otherwise, when they disagree on the price, the bare name takes the input/output price most of them share (the lower input rate on a tie), then, among the rows at that price, the one with the most non-zero rates (so cache tokens keep their own rates where a reseller lists them), and is flagged estimated. Estimated rows are never sent to CodeMie in `price_meta`.

The raw id is tried first, only lowercased with dots turned into dashes, so a Bedrock or Vertex id such as `us.anthropic.…` hits LiteLLM's own regional row. Then the raw id without a trailing Bedrock version suffix (`:0`), then, for an Anthropic Bedrock id, the raw id without its whole revision (`-v1:0`), so `us.anthropic.claude-opus-4-7-v1:0` (the form the Bedrock provider emits) hits the regional row `us.anthropic.claude-opus-4-7`. Then, for an Anthropic Bedrock id behind a literal AWS region (`bedrock/us-east-1.anthropic.…` or `bedrock/eu-west-1/anthropic.…`), LiteLLM's own row for that region in its route form `bedrock/<region>/anthropic.…` (so the dot form `bedrock/us-gov-west-1.anthropic.…` reaches the GovCloud rows too), then the geography rows of the region: `jp` for Tokyo and Osaka, `au` for Sydney and Melbourne, `in` for the India regions, then `apac` for every Asia Pacific region, and `us`, `us-gov`, `eu` or `ca` for those areas. Every commercial region then falls back to the `us.` row, so a region or a model with no row of its own (South America, Middle East, Africa, Israel, Mexico, or a model `ca.` does not list) still gets the regional rate. GovCloud has no fallback, because its rows carry a higher rate of their own. In the same way, a commercial geography id (`apac.`, `jp.`, `au.`, `in.`, `ca.`, `eu.`) whose geography has no row for the model falls back to the `us.` row, so `apac.anthropic.claude-opus-4-6-v1:0` and `bedrock/ap-southeast-1.anthropic.claude-opus-4-6-v1:0` cost the same. `global.` ids keep the global rate. Then the part after the last `/` (with and without those suffixes), so `bedrock/converse/eu.anthropic.…` keeps its regional rate. Only when none of these match is the id canonicalized:

1. Strip a Bedrock `bedrock/`/`converse/` prefix (including the stacked `bedrock/converse/` form), the `<region>.anthropic.` prefix, and a trailing `-v<N>:<N>` suffix.
2. Strip vendor path prefixes: `kimi-code/`, `openai.`, `openai/`, `azure/`, `vertex_ai/`, `anthropic/`, and the dot-form `moonshotai.` and `qwen.` (e.g. `moonshotai.kimi-k2.5`, `qwen.qwen3-coder-480b-a35b-v1`).
3. Lowercase the id, turn dots into dashes, and turn `@` into `-` (so Vertex's `claude-x@20260205` normalizes the same as a dated id).
4. Strip a trailing `-vertex` suffix.

The canonical id is then looked up in order:

1. Exact match — this keeps distinct dated rows apart, e.g. `gpt-4o-2024-05-13`.
2. Exact match after stripping one trailing snapshot suffix — `-YYYYMMDD`, `-YYYY-MM-DD`, `-latest`, or `-preview`.
3. A version-first Claude id (`claude-<ver>-<family>`, e.g. `claude-4-5-sonnet`) reordered to the table's family-first form (`claude-<family>-<ver>`, e.g. `claude-sonnet-4-5`) and tried the same way — exact, then snapshot-stripped — only once steps 1-2 have failed on the id as observed. Reported as `match: 'reordered'`.
4. Otherwise the model is **unpriced**.

There is no family or tier fallback: `gpt-5.5` does not fall back to `gpt-5`'s price, and there is no assumption that a Claude tier's price stays flat across dated releases. The `reordered` step above is not a fallback in that sense — it maps an id onto an existing published row under its other, family-first spelling, never onto a different model. A model without its own row, or without a row reachable through the three lookup steps above, always shows as unpriced rather than being silently priced from a nearby model. Regional Bedrock rates come from LiteLLM's own regional rows, not from a multiplier. When two raw keys normalize to the same table key with different prices, the key already in normalized form is kept (else the lexicographically first one).

**Cost formula.** One formula (`src/utils/cost-calculator.ts`) prices the report and the Claude statusline; its test vectors (`src/utils/__tests__/fixtures/cost-vectors.json`) are the copy other repositories check their own formula against. A model is unpriced when its row has no input rate or every rate is 0. Otherwise, with `t1h = min(cache-write 1h tokens, cache-write tokens)` and `t5m` the rest of the cache writes:

```
cost = input·input_rate
     + output·(output_rate ?? 0)
     + cache_read·(cache_read_rate ?? input_rate)
     + t5m·(cache_write_rate ?? input_rate)
     + t1h·(cache_write_1h_rate ?? cache_write_rate ?? input_rate)
```

A fallback rate that prices tokens actually present makes the row **partial**: the per-model cost line carries `partial: true` and the model is listed under `estimatedModels`. A row that matches but still cannot be priced (no input rate, all rates 0) counts as unpriced.

**`unpricedModels`** (report meta and terminal summary) lists every distinct model that could not be resolved by the rules above. **`estimatedModels`** lists distinct models that *were* priced, but from a row flagged estimated (a `LOCAL_FALLBACK_PRICES` row, or a bare-name alias whose provider rows disagree) or with a fallback rate (partial) — surfaced so you can see which numbers are estimates without treating them as errors. **`localModels`** lists distinct models served locally: a session launched with the `ollama` provider whose model tag is not an Ollama cloud tag (one ending in `-cloud` or `:cloud`, e.g. `gpt-oss:120b-cloud`) runs on your own hardware, so its usage is priced at $0, the session counts as priced, and its per-model cost line carries `local: true`. Ollama cloud tags stay unpriced, and the `:tag` check is applied only for the `ollama` provider — never by the general resolver above. A model appears in at most one of the three lists. OTEL-sourced reports carry no launch provider, so their `localModels` is always empty.

---

### Sessions

![Sessions](assets/analytics-report-sessions.png)

Full paginated table of every session (up to 300 shown; searchable). Columns: date, first prompt, agent, project, branch, source, turns, net lines, input/output/cached tokens, cost.

The **Source** column carries the framework classification described under [Frameworks · Compare](#frameworks--compare), so you can scan tooling adoption without leaving the raw table.

Click any row to open the **session detail modal**.

---

## Session Detail Modal

![Session Detail](assets/analytics-report-session-modal.png)

Clicking a session anywhere in the report opens a detail overlay with:

- **Cost & Time** — API-equivalent cost, cache-read cost, duration, start time
- **Token usage** — input, output, cache read, cache create, total
- **Activity** — turns, tool calls and success rate, agent/skill/command invocation counts
- **Code changes** — files changed, lines added/removed, net
- **Token & cost growth chart** — cumulative cost and token usage per turn (from the native log; shown when data is available)
- **Dispatch timeline** — Interactive Gantt of every top-level dispatch. A session bar spans the full activity window across the top, then each agent, skill, and slash-command dispatch is rendered as its own bar positioned by wall-clock start time, so each sits where it actually ran. The window is the union of the tracked session span and the dispatch span, so dispatches from a resumed or compacted session still place correctly. Short skills and zero-duration commands fall back to a minimum bar width so they stay visible as markers. Click any bar to open a detail panel on the right showing wall-clock duration, start offset from session start, top tool call counts, and — for agent and skill dispatches where usage can be attributed to their time window — estimated cost and token breakdown (input / output / cache read / cache write). Slash-command dispatches are point events with no window to attribute usage from, so they show timing only, never a cost.
- **Skills / Agent subtypes / Slash commands** — chip lists of what was invoked and how many times
- **Copy buttons** — copy the session ID or the transcript's file location to the clipboard, for pasting into a bug report or opening the raw log directly

---

## Filters

All filtering happens client-side — no server, instant response.

| Filter | Where | How |
|---|---|---|
| Time range | Top bar | Preset buttons: Today, 7d, 30d, 90d, All; or enter custom From/To dates |
| Agent | Top bar | Toggle agent pills on/off |
| Project | Top bar | Dropdown of all projects in the data |

Filters apply to every view simultaneously. The URL does not update, so share the HTML file directly — recipients can apply their own filters.

---

## Output Formats

One flag, `--export [format]`, covers every output. It is optional-valued: bare `--export` means `html`.

| Format | Flag | Output |
|---|---|---|
| HTML dashboard | `--export` or `--export html` | Self-contained `.html` with all charts and data embedded |
| JSON data | `--export json` | The costed `ReportPayload` — the same session/meta schema as the dashboard's embedded data and the per-session exit report, useful for further analysis in notebooks or BI tools |
| Both | `--export both` | Writes the `.html` and the `.report.json` side by side with a shared base name |

`ReportPayload` (`{ meta, sessions }`) is the **only** JSON schema `codemie analytics` writes — there is no separate cost-less export format. `html`, `json`, and `both` are the only accepted `--export` values; anything else is rejected with an invalid-format error.

**`-o, --output <path>`** — one flag for choosing where files go:

- **No `-o`.** Files go to the current directory under the default names below, with a home/tmp fallback if the current directory turns out not to be writable (e.g. a read-only volume).
- **Directory target.** The path ends with a path separator, or names an existing directory. Each requested format is written inside it under its default name, so `--export both` produces the `.html` and the `.report.json` side by side.
- **File target.** Anything else. For `html` or `json` the path is used exactly as given. For `both`, a trailing `.html`/`.json` is stripped from the path and `<base>.html` plus `<base>.report.json` are written.
- A missing target directory (or parent directory of a file target) is created recursively. An explicit `-o` never falls back to home/tmp — a write failure there is a hard error naming the path.

Default output paths (no `-o`), in the current directory:

- HTML — `./codemie-analytics-<email-slug>-YYYY-MM-DD.html`
- JSON — `./codemie-analytics-<email-slug>-YYYY-MM-DD.report.json`

The JSON output deliberately ends in `.report.json` rather than `.json` so a directory holding both formats never has one file overwrite the other.

**`--open`** opens the generated HTML report in the default browser. With no `--export` given, `--open` implies `--export html`. `--open --export json` has no HTML to open, so it prints a "no HTML produced" notice instead.

**`--redact`** strips content that identifies what you were working on, for reports that leave your machine (shared folders, BI tools, webhooks). In the exported `ReportPayload` (HTML and JSON alike) it:

- blanks each session's `title` — otherwise the full first user prompt, which can contain code, URLs, or secrets;
- reduces `project` from the absolute path (which usually contains your OS user name) to its last path segment;
- removes `agentSessionFile` (the absolute native log path) — `hadLog` still says whether a log was found;
- replaces a `--project` filter value in `meta.projectFilter` with `<redacted>`. With several `--project` flags, `meta.projectFilter` is the `", "`-joined list (`analytics view --project` is single-valued).

All metrics (tokens, cost, turns, tools, models, durations) are unchanged. `meta.userEmail` and `branch` are kept; branch names can still hint at a ticket or topic. It affects only the exported file — terminal output and local session data are untouched.

**Report metadata and your email.** Reports embed the reporting user's email plus the period covered. The address is read from your CodeMie config; if it is missing and you're on an interactive terminal, report generation warns and prompts for it once, then saves it for future runs. Declining the prompt cancels report generation. The `<email-slug>` segment is dropped from the filenames when no email is available.

---

## Automatic Per-Session Report on Exit

When an interactive agent session exits — `codemie-claude`, `codemie-codex`, `codemie-opencode`, `codemie-pi`, or `codemie-copilot` — CodeMie automatically writes a JSON analytics report for that session to `<CODEMIE_HOME or ~/.codemie>/analytics/codemie-analytics-[<email>-]<session_id>.json` (`CODEMIE_HOME` overrides `~/.codemie`). Nothing is written into the working repository.

- **Enabled by default** — it runs in-process as part of session finalization, not as a separate command.
- **Disable per run** with `--no-analytics-report`, e.g. `codemie claude --no-analytics-report ...` (the flag is available on every agent that supports the feature).
- **Non-fatal** — a failure never blocks session exit, and the report is skipped when the session produced no analytics data.
- **Reduced when prompt reduction is on** — globally or for the session's project, the file is reduced like the other reports. It has no unreduced opt-in. The setting is read when the session ends: a project setting turned off during the session no longer applies, and if the project directory was removed, the file is reduced only when reduction is on globally or some project on this machine has opted in.
- **Files written before this fix** are not rewritten and may hold the raw prompt, project path and branch. Delete them. To get a reduced copy afterwards, you can optionally re-export with `codemie analytics --session <id> --export json` while prompt reduction is still on and the session's records still exist. If the project directory no longer exists, turn prompt reduction on globally first.

---

## Data Sources

CodeMie merges two sources to give the most complete picture:

1. **Tracked sessions** — metrics written by the CodeMie hooks during sessions CodeMie launched, including sessions still running and stranded / undelivered ones (see [Terms](#terms))
2. **Native agent logs** — transcripts left on disk by `claude`, `codex`, `agy`, `gemini`, `pi`, `omp` (oh-my-pi), and `copilot`, discovered automatically and deduped against tracked sessions

Native-log discovery always runs; which discovered sessions are counted is decided by their provenance (below).

Discovery looks back as far as your date filter requires: with `--from` or `--last` the window is that range, and with no lower bound it is effectively unlimited.

Cost enrichment requires the native log to read per-turn token data. Sessions where the log has already been rotated or deleted will appear with `—` cost; the **Coverage** section in the Cost view shows exactly which sessions are priced.

<a id="session-provenance"></a>

### Session provenance — and why some sessions are hidden

Finding a native log is not the same as counting it. Every discovered session is tagged with a **provenance**, recorded on the session's start event as `provider`:

| Provenance | Meaning | In the report by default? |
|---|---|---|
| `native` | CodeMie launched this session (`codemie-claude`, `codemie-codex`, …). Its ownership marker — a sidecar in `~/.codemie/sessions`, one per session and transcript — says so; transcripts written by earlier versions carry a `codemie_session_start` line instead. | ✅ Yes |
| `native-external` | The same agent, run **directly** — `claude`, `codex`, `agy`, `gemini`, `pi`, `omp`, `copilot` — with no CodeMie involvement, so no ownership marker. | ❌ **No** — opt in with `--include-external` |
| `native-unmanaged` | Reserved for agents CodeMie can only ever read analytics for and never launches. No agent currently carries this tag. | ✅ Yes |

The default exists so that a report titled "CodeMie usage" measures CodeMie usage: without the ownership gate, every unmanaged run of an agent CodeMie *can* manage would be silently folded into CodeMie's numbers.

That default is the right one for adoption reporting and the **wrong** one for consumption reporting. If you want total local AI spend across every agent on the machine, ask for it:

```bash
codemie analytics --open --include-external always
```

**This is the flag that shows all of your local agent usage.** GitHub Copilot CLI sessions are included in the gate, so they too are absent from the default report.

One thing to know before you rely on the wider number:

- **It is broader but less precise.** An external session has no CodeMie run to attribute it to — no profile, no managed provider — and its cost depends entirely on a native log that may already have been rotated away. Expect a lower priced-session ratio in the Cost view's **Coverage** banner than you'd see for CodeMie-launched sessions.

`--include-external` applies to the default local-session source only. The `analytics otel` subcommand does not accept it — an OTEL events file has no notion of CodeMie ownership.

### OTEL events file (`analytics otel`)

As an alternative to the local-session sources above, the `analytics otel` subcommand builds the same report from a **flattened OTEL events file** (`otel-events.jsonl`) — for example, telemetry exported from a fleet or CI environment rather than the current machine's history.

```bash
# Report from an OTEL events file
codemie analytics otel --file ./otel-events.jsonl --open

# Scope to a single user (matches native user.email or user.id)
codemie analytics otel --file ./otel-events.jsonl --user jane@example.com --export json
```

With this source, **cost is authoritative**: it is read directly from each event's native `cost_usd`, so no native-log enrichment is needed and every session with token data is priced. Any event model with usage but no `cost_usd` is priced through the resolver described below; models that still don't resolve are listed in `unpricedModels`. All the same filter and export flags apply (`--from`/`--to`, `--project`, `--agent`, `--branch`, `--session`, `--export`, `-o`, `--open`, etc.); the time window and `--user` are applied to the raw events, and the remaining structural filters narrow the session set so a filtered report is never mislabeled.

---

## CLI Reference

```
codemie analytics [options]

Export flags:
  --export [fmt]             Write a report: html (default when bare), json, or both
  -o, --output <path>        Output file or directory (default: ./codemie-analytics-YYYY-MM-DD.{ext})
  --open                     Open the generated HTML report in the default browser
                              (implies --export html when --export is not given)
  --redact                   Omit prompt text and absolute paths from the exported report
  --unreduced                Show full local data even when analytics prompt reduction is on
                              (local report only; see "Prompt reduction" below)

Filter flags:
  --last <duration>         Last N days/hours/minutes: 7d, 24h, 30m
  --from <YYYY-MM-DD>       Start date (inclusive, UTC calendar day)
  --to   <YYYY-MM-DD>       End date (inclusive: the whole UTC day, through 23:59:59.999Z)
  --project <pattern>       Filter by project name (basename, partial, or full path; / and \ alike) (repeatable)
  --agent <name>            Filter by agent: claude, codex, agy, gemini, etc.
  --branch <name>           Filter by git branch
  --session <id>            Filter to a single session

Source flags:
  --include-external [policy]  Also count local sessions CodeMie did not launch: windows, always, or never
                            (see "Session provenance")

Other flags:
  -v, --verbose             Session-level breakdown in the terminal output
```

### Prompt reduction

When analytics prompt reduction is on for a session's project (or globally), the report **reduces that session by default**, in the terminal and in every export: the title becomes the command name plus ticket and MR numbers and a fixed phrase (or `Chatted with the agent`), the branch is cut to its ticket keys (`REDACTED:BRANCH` when it has none, except shared names such as `main` or `develop`), the project is shown as its folder name, and every free-text field is replaced by `REDACTED:<FIELD>`. Metrics, models, tools and costs are unchanged. The decision is made per session from that session's own project, so a report that spans projects reduces only the ones that opted in; the terminal summary is reduced when any project on the machine opted in.

Pass `--unreduced` to see the full data for yourself. It applies to the local report only: `analytics sync` is always reduced. With reduction on, `--redact` is superseded by reduction. See [PROXY-AND-ANALYTICS.md](PROXY-AND-ANALYTICS.md#hide-prompts-in-analytics-prompt-reduction).

The report-generation flags shown above are the complete set. Any other flag name is rejected as unknown, and an unsupported `--export` value is reported as an invalid-format error.

**Every filter and source flag governs the terminal output and the HTML report alike.** There is no report-only or terminal-only filtering: `--include-external` and the date/project/agent filters all decide which sessions the command sees, and both outputs are rendered from that same set.

**Cost is always computed**, with or without `--export`. The terminal summary always shows the total cost, `Priced sessions: <priced>/<total>` (both over the sessions the report keeps, so an empty session it drops is counted in neither), and (when non-empty) an `Unpriced models:` list, an `Estimated models:` list and a `Local models (free):` list.

The date filters control which sessions are **embedded** in the report; the client-side range presets (Today / 7d / 30d / 90d) then let the report viewer narrow further within that data.

### OTEL source subcommand

```
codemie analytics otel --file <path> [options]

  --file <path>             Path to the flattened OTEL events file (required)
  --user <id>               Scope to one user (native user.email or user.id)
```

All filter, report, and export flags from the base command also apply to `analytics otel`. The source flag does not: an OTEL events file is not gated on CodeMie ownership, so `--include-external` has no meaning here. Cost is read from each event's native `cost_usd`.

### View subcommand

```
codemie analytics view --input <file> [options]

  --input <file>            A file written by `codemie analytics --export json` (required)
  --from <date>             Start, inclusive: YYYY-MM-DD (a UTC day) or an ISO timestamp; the
                            date (or the date part of a timestamp) must be a real calendar day
  --to <date>               End, inclusive: YYYY-MM-DD (the whole UTC day) or an ISO timestamp;
                            the date must be a real calendar day, as for --from
  --last <duration>         Sessions from the last duration (7d, 24h, 30m); overrides --from/--to
  --agent <name>            Only this agent (claude, codex, ...)
  --project <path>          Only this project: its exact project path or its folder name; / and \ alike
  --branch <name>           Only sessions whose main branch is this one
  --compare                 Add the totals of the same-length range just before, and the change
  --session <id>            Print one session with its step trace instead of a summary
  --export <format>         summary (JSON, the default) or html
  -o, --output <path>       Write to this file instead of stdout (required for html)
  --redact                  As `codemie analytics --redact`: no titles, project folder names only
  --unreduced               As `codemie analytics --unreduced`: full fields of sessions with prompt reduction on
```

`view` computes from an existing export and never opens an agent log, so it answers at once for any range the file covers. Prompt reduction applies as in `codemie analytics`: a session whose project opted in is reduced in the summary, the session trace and the HTML report unless `--unreduced` is given. `--open`, `--verbose` and `--include-external` mean nothing for an export file and are rejected.

**Output contract.** stdout carries only JSON, or nothing when `-o` is given (an HTML report is always written to the `-o` file). No prompts, no colours, no start-up notices. A problem (unreadable or non-export file, bad date or duration, reversed range, unknown session id, `-o` that is a directory, `--export html` without `-o`, an unsupported flag) is one `✗ ...` line on stderr, exit code 1 and nothing on stdout.

**Units.** Money is USD, times are epoch milliseconds, durations are milliseconds. A `...Rate` or `...Pct` field is a percent (0-100); a `share...`, `...Share` or `share` field is a fraction (0-1). Field names and units are a contract; they change only with a new schema version. Money, shares and `change` values are not rounded; only the fields marked as rounded in the tables below are.

#### `codemie.analytics.summary/1`

| Field | Meaning |
|---|---|
| `schema` | `"codemie.analytics.summary/1"` |
| `range` | `{ from, to, bucket }`. `to` is `--to`, or now. `from` is `--from`, or the earlier of the export's `periodStart` and the earliest matching session, so `series` and `totals` count the same sessions. `bucket` is `"day"`, or `"week"` when the range is longer than 35 days |
| `filter` | `{ agent, project, branch }`, each `null` when not given (`project` is `"<redacted>"` when `--project` is given and a session is redacted or reduced) |
| `coverage[]` | Per agent: `agentName`, `sessions`, `priced` (sessions with a `costSource`), `withLog` |
| `totals` | `sessions`, `pricedSessions`, `costUSD`, `cacheReadCostUSD`, `durationMs`, `turns`, `linesAdded`, `linesRemoved`, `netLines`, `filesChanged`, `toolCalls`, `toolSuccessRate` (percent, one decimal), `tokens` `{ input, output, cacheRead, cacheCreation, total }` |
| `previous` | The same `totals` for the range just before, of the same length. `null` without `--compare`, when the export does not reach back that far, or when the export observed less than 99% of the current range up to now, so an archived export never reads as a drop. An export observed up to the earlier of `meta.generatedAt` and `meta.periodEnd`; a `periodEnd` that is only its last session's end (an export made without `--to`) is not a limit. An input with neither (a store merged from many exports) is taken as current |
| `change` | `{ costUSD, sessions, durationMs }` as (current - previous) / previous; a field is `null` when its previous value is 0. `null` when `previous` is `null` |
| `series[]` | One bucket per local calendar day (Monday-start weeks for `bucket: "week"`): `from`, `to`, `sessions`, `costUSD`, `tokens` (total), `durationMs`. The first bucket starts at `range.from` and the last ends at `range.to`, so no bucket covers time outside the range |
| `tools[]` | `name`, `calls`, `success`, `failure`, `successRate` (whole percent); most calls first |
| `skills[]`, `agents[]`, `commands[]` | `name`, `calls`, `sessions` (sessions with at least one call); most calls first |
| `models[]` | `model`, `costUSD`, `tokens` (total), `sessions`, `share` (the model's part of all model cost, 0-1); highest cost first |
| `projects[]` | `project`, `costUSD`, `sessions`, `netLines`; highest cost first |
| `agentsUsed[]` | `agentName`, `sessions`, `costUSD`, with every filter but `--agent` applied, for an agent picker |
| `efficiency` | `costPerFileUSD` (`null` when no file changed), `toolSuccessRate`, `contextPerTurn` (cache-read tokens per turn), `cacheReadCostShare` (0-1), `dead` `{ sessions, costUSD, shareOfCost, shareOfSessions, top[] }` (sessions with cost but no file or line change), `depth` `{ buckets[{ label, sessions }], median, average }` (turns per session, rounded to whole turns), `heavy[]` (up to 8 sessions by cache-read tokens per turn, each a session row plus `contextPerTurn` and `bloatPct`, the cache-read cost as a percent of cost, one decimal) |
| `sessions[]` | Newest first. Per session: `sessionId`, `title`, `agentName`, `project`, `branch`, `models`, `startTime`, `durationMs`, `turns`, `linesAdded`, `linesRemoved`, `filesChanged`, `costUSD`, `hadLog`, `sessionSource`, `steps` `{ agents, skills, commands }` (calls per step kind) |

The date-only `--from`/`--to` are UTC days; the series buckets are local days.

#### `codemie.analytics.session/1`

Printed by `--session <id>`:

| Field | Meaning |
|---|---|
| `schema` | `"codemie.analytics.session/1"` |
| `session` | The session's record exactly as in the export (reduced when its project opted in to prompt reduction, else redacted under `--redact`) |
| `trace[]` | The step trace: `key`, `kind` (`agent`, `skill` or `command`), `name`, `label` (`name`, or `name #n` when the kind and name repeat), `level`, `parentKey` (`null` at the top), `childKeys`, `issue` (why the step could not be placed under a parent, or `null`) |

---

## Scheduled delivery (`analytics sync`)

Step-by-step guide for team leads and developers, troubleshooting and known gaps:
[ANALYTICS-SYNC.md](ANALYTICS-SYNC.md).

`codemie analytics sync install|status|run|uninstall` registers and runs a daily per-user
OS job that POSTs the same priced JSON report `codemie analytics --export json` builds to
the team's webhook — one way, nothing comes back. It takes over the developer side of the
standalone collector, so a developer no longer clones, updates or runs a separate tool.
It never reads any `ANALYTICS_*` environment variable; the settings file and CLI flags are
the only source of configuration.

For team leads setting up the Power Automate flow for the first time, see `codemie analytics
sync bootstrap` in [COMMANDS.md](COMMANDS.md#team-lead-setup-analytics-sync-bootstrap).

### Commands

```bash
# Developer: register the daily delivery job on this machine — paste the command your team
# lead's `sync bootstrap` printed (the webhook base64url-encoded, safe in every shell)
codemie analytics sync install --webhook-b64 <value> --include-external "never"
codemie analytics sync install --webhook-b64 <value> --at 02:30 --lookback-days 14 --include-external always

# Or with the raw URL (bash/zsh; on Windows a .cmd shim breaks it at & and %...% — use --webhook-b64)
codemie analytics sync install --webhook "https://prod-00.westeurope.logic.azure.com/...?...&sig=<signature>"

# Developer: show whether the job is installed and its last outcome
codemie analytics sync status

# Send the pending analytics report to the webhook now (also what the scheduled job runs)
codemie analytics sync run

# Developer: remove the delivery job and its settings from this machine
codemie analytics sync uninstall
```

### `install` options

```
codemie analytics sync install [options]

  --webhook <url>             The team's https webhook URL that receives the daily report
  --webhook-b64 <value>       The same URL encoded as base64url, as printed by `sync bootstrap` (instead of --webhook)
  --git-repo <url>            URL of a team git repository to push the daily report into
  --git-branch <name>         Branch to push to (default: the repository's default branch)
  --git-path <dir>            Repo-relative directory the report is pushed under (default: the repository root)
  --format <json>             Report export format for every configured target (default and only accepted value: json)
  --at <HH:MM>                Daily run time, 24-hour local time (default: 03:00)
  --lookback-days <n>         Session window looked back on each run, 1-30 (default: 7)
  --include-external <policy> Native agent sessions CodeMie did not launch: windows, always, or never (default: never)
```

`--webhook-b64` exists so the command `bootstrap` prints survives every shell: a raw trigger
URL's `&` and `%XX` runs break in PowerShell through a `.cmd` shim and in cmd.exe. It decodes
to exactly the `--webhook` value and is validated the same way; giving both is an error.

At least one of `--webhook`/`--webhook-b64`/`--git-repo` is required; both may be given together, in which
case every run delivers to each configured target independently. `--git-repo` must not
embed `user:token@`/`user:pass@` credentials — no token is ever requested or stored;
pushing authenticates with the developer's own git setup (SSH key, credential helper, …).
`--git-path` must be a posix-relative path that does not escape the repository (no leading
`/`, no `..`, no Windows path).

Validation runs before anything is written or registered: a missing/non-`https:`/invalid
`--webhook`, an invalid/credential-bearing `--git-repo`, an empty `--git-branch`, an
escaping `--git-path`, a malformed `--at`, an out-of-range `--lookback-days`, or an
unrecognized `--include-external`/`--format` value fails with a message naming the bad
option — before the scheduler or filesystem are ever touched. `--lookback-days` is written
to settings only when given, so the default (7 days) keeps following CLI updates for an
install that never set it.

Install resolves the reporting email (saved CLI config, then `git config --global user.email`; in a
terminal with neither it prompts and saves the answer; without a terminal it fails with
instructions and registers nothing), runs the per-platform preflight, and — when
`--git-repo` is configured — performs a prompt-free test push of a placeholder file into the
caller's own slug folder in that repository, proving push access *before* anything else is
touched. A failed test push prints the likely cause (an auth problem, an untrusted SSH host
key, an unreachable remote, a missing or protected branch, …) plus the redacted git error, removes the
working copy, and registers nothing: no job is unregistered, no settings are written, no job
is registered. Only once the test push (if any) succeeds does install remove any existing
job with the same identity (the collector's or a previous CLI install's), write the settings
file, and register the new job. If registration fails after the settings were written, the
settings file is deleted and install exits non-zero — nothing half-installed is left behind.
An install over a job the last uninstall could not remove stops, names it with the OS's
message, keeps its name and asks to run the uninstall again, exit 1.

On success it prints the run time, the lookback (marked "default" when `--lookback-days`
was omitted), the include-external policy, the webhook host only (the signature is always
masked), the git repository (redacted), branch and path when configured, the resolved
email, and a hint to try `sync run` and `sync status`. Running `install` again replaces the
existing job and settings rather than duplicating them, and never touches the last-sent
marker(s).

### Git delivery target

Git runs never prompt: every `git` call sets `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`
and ssh `BatchMode=yes`, so an unattended daily run can never hang on a credential or host-key
prompt. An unknown SSH host key fails the run instead of prompting — run `ssh -T <host>` once
on this machine to trust it, then retry. Credentials come from the developer's own git setup
(SSH key, credential helper, …); no token is ever requested or stored, and a `--git-repo` URL
embedding `user:token@`/`user:pass@` credentials is rejected at install time.

Each report is pushed to `<git-path>/<lowercased email slug>/codemie-analytics-<slug>-<8
hex>-<UTC date>.report.json` in the configured repository (repo root when `--git-path` is
unset); the eight hex digits are a hash of the email and the machine's installation id, so
two machines of one developer do not write one file over the other. On a machine with the
[local folder](ANALYTICS-SYNC.md#the-local-folder) the run's OTLP files
(`….otlp.jsonl.gz`, or `….part-<k>-of-<n>.otlp.jsonl.gz`) go into the same folder in the same
commit —
each developer writes only inside their own slug folder, so concurrent pushes from different
developers never conflict on content. `codemie analytics sync install`'s test push proves
access to that same folder with a small placeholder file before anything is registered.

### Per-platform job

| Platform | Job | Catch-up |
|---|---|---|
| macOS | `~/Library/LaunchAgents/com.epam.codemie.analytics-sync.plist` — a launchd `LaunchAgent` (`StartCalendarInterval` from `--at`, `RunAtLoad=false`) | launchd re-runs a missed `StartCalendarInterval` fire once the Mac wakes |
| Linux | `~/.config/systemd/user/codemie-analytics-sync.{service,timer}` — a systemd user timer (`Type=oneshot`, `OnCalendar=*-*-* HH:MM:00`, `Persistent=true`, `RandomizedDelaySec=300`) | `Persistent=true` fires the missed run once the user session is next active; install also runs `loginctl enable-linger $USER` so the timer fires even while the user is logged out |
| Windows | Task Scheduler task `CodeMie Analytics Sync` (UTF-16LE+BOM XML, `StartWhenAvailable`, `IgnoreNew`, runs as the logged-in user at `InteractiveToken`/`LeastPrivilege`, runs on battery, `ExecutionTimeLimit PT30M`) | `StartWhenAvailable` fires the missed run once the machine is next on |

The names above are the defaults. `--task-name <name>` (or the interactive prompt) replaces
them with a full name used as-is on every platform; it is saved as `taskName`, and `status`
prints the resolved `OS job name`. Manual `launchctl`/`systemctl`/`schtasks` calls must use it.

Installing replaces an existing job with the same identity: macOS `launchctl bootout` then
`bootstrap gui/<uid>`; Linux `systemctl --user daemon-reload` then `enable --now`; Windows
`schtasks /Delete /F` then `/Create /XML`. A Linux machine without a reachable
`systemctl --user` (e.g. a non-interactive SSH session with no user D-Bus), or any other
unsupported platform, fails install before anything is written. If `loginctl enable-linger`
fails, the job is still registered and the failure is only a warning in the install summary.

The job always invokes `<node> <realpath of the CLI entry script> analytics sync run
--scheduled` — the absolute `process.execPath` and the realpath of the running entry
script, so an npm bin shim resolves to the real script (no `.cmd` shim on Windows). An install
that makes the local folder the destination records, in place of `process.execPath`, the
`node` that `PATH` names when it is the binary the CLI runs on and the folder holding it is
not a link.
`--scheduled` is hidden from `--help`; a manual `codemie analytics sync run` never passes
it. When the CLI starts with it, `bin/codemie.js` skips the update check/prompt and the
"what's new" notice and runs pending migrations silently, since the job has no terminal and
no user to notify.

### `run`

Exports the window since the last successful send (never narrower than the lookback) as
the priced JSON report and POSTs it to the webhook in the collector's message shape, with
the attachment name `codemie-analytics-<lowercased email slug>-<8 hex>-<UTC date>.report.json`
(the email slug is lowercased and the machine hash added for sync only — the interactive
`--export` naming is unchanged). A run on a machine with the
[local folder](ANALYTICS-SYNC.md#the-local-folder) also sends its OTLP files, one request per
file, before the report. The message shape is unchanged; a flow or a harvester that matches the
attachment by its name must accept the machine-hash segment `-<8 hex>-`. The marker moves to the run's start time only after the webhook returns a 2xx.
No sessions in the window sends nothing and leaves the marker untouched. The export has the
same 70 MB ceiling as `--export json`; an export larger than that, a failed/unreachable
webhook, or missing settings/identity are all logged and failed without moving the marker,
so the next run covers the same sessions. There is no retry — the rolling window self-heals
on the next scheduled run. `run` with nothing installed fails with the install command and
sends nothing.

Each run appends exactly one line to the run log, with the webhook signature always
redacted:

```
<ISO> ok sent <name> <bytes>
<ISO> skip <reason>
<ISO> fail <setup|export|send> <redacted detail>
```

A run whose sync email differs from the one the email marker holds also logs, once, before
its targets' lines, `<ISO> warn sync email changed from <old> to <new>: the sessions of the
lookback go out under <new> too`; `status` reads no outcome from it and prints the same sentence
while the email it resolves now differs from the one of the last delivery.

`setup` covers missing/invalid settings and identity errors; `export` covers a report-build
failure or the 70 MB ceiling (the detail carries the size) — when the other part of the run
was delivered, the detail carries `(sent …)`; `send` covers any other webhook
delivery failure. `run` exits non-zero on `fail`, zero on `ok`/`skip`, and never throws.

### `status`

Shows whether the OS job is actually registered and enabled (not just whether settings
exist), the run time, lookback, include-external policy, the webhook host (signature
masked), the last run's time and outcome parsed from the log (`sent`/`skipped`/`failed`
with its reason, or "never"), and the time of the last successful send (the marker, or
"never"). Nothing installed reports "not installed" with the install command and exits 0;
with a settings file that holds only the job names, the line names the left job and the
uninstall to run.
Settings present but the job missing or disabled outside the CLI reports "disabled" and
tells the developer to run install again.

### `uninstall`

Removes the OS job and the settings file holding the webhook. When the OS refuses to stop the
job, the uninstall names it with the OS's message and exits 1, and the job still runs until it
is removed; a job whose presence could not be checked is named as possibly still registered,
with its reason, and alone leaves exit 0. The settings are removed but the file keeps the names
of both kinds of job, which `status` reads as not installed; when the names cannot be written,
the settings are removed as before and the summary says the names could not be kept, exit 1 (when
they cannot be removed either, they stay and the summary says so, exit 1). The last-sent
marker and the run log are kept, so a later re-install does not re-send or duplicate what was
already delivered. Running `uninstall` again (or on a machine where nothing is installed)
reports "nothing to remove" and exits 0 — after a refused removal, the retry names the left
job (exit 1) until the OS removes it.

### Taking over the standalone collector

Developers who already ran the standalone collector's install command have the same job
identities and `~/.codemie` state files; running `codemie analytics sync install` takes
over cleanly: the collector's job is unregistered before the CLI's job is registered, and
the existing last-sent marker is kept exactly as-is, so the next run neither re-sends
already-delivered sessions nor leaves a gap. Exactly one delivery is made at the next
scheduled time. The install summary says the collector's clone folder,
`~/.codemie/codemie-onboarding`, can now be deleted — nothing in the CLI touches or
requires that folder.

### State

All paths resolve via `getCodemiePath()` under `~/.codemie`:

| What | Path |
|---|---|
| Settings (webhook, git target, run time, lookback, policy) | `analytics-sync.json` (mode `600`, re-applied on every write); after an uninstall the OS refused, `taskName` / `taskNames` alone — the names of the jobs left or not checked |
| Last-sent marker (webhook) | `analytics-last-sent` (ISO timestamp; a collector-written marker is honoured as-is) |
| Last-sent marker (git) | `analytics-last-sent-git` (ISO timestamp; tracked independently of the webhook marker) |
| Email marker | `analytics-sync-email` (mode `600`; the sync email of the last delivery; one per machine, written after the run's first delivery; kept by `uninstall`) |
| Git working copy | `analytics-sync-repo` (one shared shallow clone of the configured `--git-repo`, refreshed/re-cloned each run; removed and re-cloned if its remote no longer matches the settings, or by install when a test push fails) |
| Run log | `logs/analytics-sync.log` (log directory mode `700`, log file mode `600`) |
| macOS launchd stdout/stderr | `logs/analytics-sync.launchd.log` (kept apart from the run log so each run writes its outcome line once) |

There are no `ANALYTICS_*` environment-variable overrides for any of this. The webhook URL
and git repository URL live only in the `600` settings file, never in `CredentialStore` —
the unattended job must read them without an OS keychain prompt (see the exception in
`.ai-run/guides/security/security-practices.md`). Every printed or logged string that may
contain a URL is redacted (signature stripped for the webhook, userinfo stripped for git)
before it is ever shown.
