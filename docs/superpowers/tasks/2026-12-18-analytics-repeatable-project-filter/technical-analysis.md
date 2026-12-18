# Technical Research

**Task**: analytics project filter commander option data-loader otel report
**Generated**: 2026-12-18
**Research path**: filesystem

---

## 1. Original Context

make `codemie analytics` accept several project folders. `--project <pattern>` (src/cli/commands/analytics/index.ts:279) becomes repeatable: `--project /a --project /b`; a session matches when ANY pattern matches (each pattern keeps today's matching: basename, partial, or full path). A single --project behaves exactly as today. Carry it through everything that uses the filter: option parsing (commander collect), `filter.projectPattern` in types.ts / data-loader.ts matchesProjectPattern (~354), the OTEL source (sources/otel-source.ts:35), the report `projectFilter` meta string (joined readably; 'all' when none; redaction keeps working), and the `analytics view` command's --project (view/view-command.ts:199) if it takes the same option. Update the option help text so a caller can detect support (e.g. `(repeatable)`), and docs/COMMANDS.md. Regression tests: one pattern unchanged, two patterns either-matches, no match, nested/overlapping patterns, help text. Never touch real ~/.codemie or ~/.claude.

---

## 2. Codebase Findings

All paths under `src/cli/commands/analytics/` unless stated.

### Existing Implementations
Purpose: restrict an analytics run/report to sessions of chosen project folders.
- `index.ts:279` `--project <pattern>` in `applyCommonOptions` (shared by every source); no argParser/collect anywhere in analytics; commander gives a single string (last wins when repeated).
- `types.ts:224` `AnalyticsFilter.projectPattern?: string`; `types.ts:236` `AnalyticsOptions.project?: string`.
- `index.ts:490-491` `parseFilterOptions`: `filter.projectPattern = options.project`.
- `data-loader.ts:354-358` `sessionMatchesFilter`: truthy `projectPattern` -> `matchesProjectPattern(workingDir, pattern)` on `startEvent.data.workingDirectory || ''`. Only caller of the private method.
- `data-loader.ts:~375-425` `matchesProjectPattern(path, pattern)`: empty pattern -> true; separators normalized, case-insensitive; rules in order: exact, basename equality, substring (`includes`), consecutive path-segment run.
- `sources/otel-source.ts:35` copies `projectPattern` into a date-free "structural" filter, then applies `loader.sessionMatchesFilter` to `res.rawSessions` (comment at ~25 says a mislabeled report must not occur).
- `index.ts:404` report meta `projectFilter: options.project ?? 'all'`; `report/payload-builder.ts:15,224` passes the string through; `report/types.ts:106` `projectFilter: string // applied --project or "all"`.
- `report/redact.ts:106-108` `projectFilter === 'all' ? 'all' : REDACTED_PROJECT_FILTER` (any non-'all' string is redacted; a joined string stays covered).
- `view/view-command.ts:57` `analytics view --project <path>` ("exact project path or its folder name"); `view/input.ts:210` -> `ViewFilter.project` (`view/types.ts:19`, string); `view/summary.ts:62-68` `filterRecords`: separator-normalized equality or `lastSegment` equality (stricter than analytics matching: no substring/case-insensitivity); `view/summary.ts:363` emits `filter.project` in summary JSON; `view/view-command.ts:199` `projectFilter: options.project ?? meta.projectFilter`.
- Other uses of `projectFilter` (verified outside tests): `view/input.ts:75` validates `meta.projectFilter` as `'string'` for input files (exported JSON read back).

### Decisions Already in the Code
- Matching is case-insensitive, separator-agnostic, substring-inclusive in analytics; `view` uses a different, stricter rule (`view/summary.ts:62`). No recorded reason found.
- `projectFilter` is a single string in the payload type and validated as string on `view` input (`view/input.ts:75`); `redact.ts` treats it as opaque.
- Convention for CLI option help: plain description strings; no `(repeatable)` precedent found. No commander `collect`/`argParser` precedent in analytics (only `src/cli/deprecation.ts:120` uses argParser elsewhere).

### Task Statements Checked Against the Code
- "--project at index.ts:279": holds.
- "matchesProjectPattern (~354)": the call is at data-loader.ts:354; the method itself is ~375.
- "view's --project if it takes the same option": contradicted in part; it takes `--project <path>` with different (exact/last-segment) matching, line 57 not 199 (199 is the meta string).
- "each pattern keeps today's matching": holds for analytics (single method).
- "redaction keeps working": holds today for any non-'all' string (`redact.ts:108`); `summary.ts:363`/view tests expect `filter.project` `<redacted>` (`view-command.test.ts:269`).
- "single --project behaves exactly as today": today repeated `--project` silently keeps the last; the meta string for one pattern is the raw pattern.

### Consumers of Changed Contracts
- `AnalyticsFilter.projectPattern`: `index.ts:491`, `data-loader.ts:354-356`, `sources/otel-source.ts:35`, tests `__tests__/data-loader.test.ts:60-68` (passes a string).
- `AnalyticsOptions.project`: `index.ts:404,490`.
- `projectFilter` string: `payload-builder.ts:224`, `redact.ts:106`, `view/input.ts:75`, `view/view-command.ts:199`, fixtures with `'all'` in `payload-builder.test.ts`, `otel-report.integration.test.ts`, `view/__tests__/*`, `analytics-output-writes.test.ts`.
- Not searched in detail: HTML report template reading `meta.projectFilter` (grep outside src/cli/commands/analytics found no hit in src).
- `analytics sync` subcommands: no `projectPattern` use found (grep of src shows only the files above).

### Architecture and Layers Affected
CLI (commander options, `index.ts`, `view/view-command.ts`), types, data-loader (filter), source (otel-source), report (meta/redact), docs.

### Integration Points
`index.ts` -> `parseFilterOptions` -> `MetricsDataLoader.sessionMatchesFilter` (native path) and `otel-source` (OTEL path, reuses the same loader method). Report meta consumed by `view`.

### Patterns and Conventions
Options registered via fluent `.option()`; filter objects built with conditional spreads; tests use vitest, `rawSession()` helper with `it.each` tables.

---

## 3. Documentation Findings

### Guides and Architecture Docs
No `.ai-run/guides` checked beyond docs/. `docs/COMMANDS.md:929` (`codemie analytics --project codemie-code`), `:956`, `:1044` mention --project. `docs/ANALYTICS-REPORT.md:22,295,388,438,460` also document `--project` (option listing text, `<redacted>` in `meta.projectFilter`, summary `filter.project`).

### Architectural Decisions
None found.

### Derived Conventions
Docs list flags with short descriptions; ANALYTICS-REPORT.md mirrors `--help` text at 388/438.

---

## 4. Testing Landscape

### Existing Coverage
- `__tests__/data-loader.test.ts:60-` projectPattern table tests (Windows/POSIX separators, basename, partial).
- `view/__tests__/view-command.test.ts:177,254-269` view `--project` and redaction.
- `__tests__/analytics-sync-cli.test.ts:131-` pattern for help assertions: `buildCommand()` + `helpInformation()` `toContain`.
- `__tests__/otel-report.integration.test.ts`, `payload-builder.test.ts` use `projectFilter: 'all'`.

### Testing Framework and Patterns
vitest; `it.each`; `rawSession()` fixture; commander help via `.helpInformation()`.

### Coverage Gaps
No test of `parseFilterOptions`, of `options.project` -> `projectFilter` meta, of the otel-source project filter, or of redact for a non-'all' filter in analytics-level tests found.

---

## 5. Configuration and Environment

### Environment Variables
None found tied to the project filter. Tests must not read real `~/.codemie`/`~/.claude` (task constraint); data-loader test uses `new MetricsDataLoader('/nonexistent')`.

### Configuration Files
None.

### Feature Flags and Deployment Concerns
None found.

---

## 6. Risk Indicators

- Speculative: `view --project` has different matching and its own `ViewFilter.project` string; extending it is a separate semantic from analytics matching (view/summary.ts:62).
- Speculative: `meta.projectFilter` stays a `string` validated at `view/input.ts:75`; a joined string keeps the type, an array would not.
- `summary.ts:363` / ANALYTICS-REPORT.md:460 document `filter.project` as one value; a change there affects an output contract.
- Two docs files repeat the help text (COMMANDS.md, ANALYTICS-REPORT.md:388,438).
- `matchesProjectPattern` is private and tested only via `sessionMatchesFilter`.
- Substring rule makes overlapping patterns (e.g. `/a` and `/a/b`) match redundantly; harmless for ANY semantics.
- Joined string (comma vs space) could collide with paths containing the separator; none constrained today.

---

## 7. Summary for Complexity Assessment

Small, mostly mechanical change across one module tree: CLI option definitions (index.ts:279, view-command.ts:57), two types (`projectPattern`, `options.project`), one matching method (data-loader.ts), one source (otel-source.ts:35), report meta string at two call sites (index.ts:404, view-command.ts:199), plus docs (COMMANDS.md, ANALYTICS-REPORT.md). No new dependencies, config, or migrations.

Novelty is low: matching logic is reused per pattern; no commander collect precedent in analytics. The one ambiguity is `analytics view --project`, whose matching rules differ from analytics. Test posture is good for the matcher and view (table tests, help-assertion pattern exists) but nothing covers option parsing or the meta string.

Key risks: output contracts (`meta.projectFilter`, summary `filter.project`) and redaction expectations, and the view/analytics matching divergence.

---

## 8. External References

None named by the task
