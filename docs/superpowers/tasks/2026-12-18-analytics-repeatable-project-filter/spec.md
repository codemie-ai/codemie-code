# Repeatable `--project` for `codemie analytics`

## Goal

`codemie analytics --project /a --project /b` reports on sessions from either folder. Today a repeated
`--project` silently keeps the last value (commander default; analysis, `index.ts:279`). Each pattern keeps
today's matching in `matchesProjectPattern` (`data-loader.ts` ~375-425: exact, basename, substring, path-segment
run, case-insensitive). A session matches when ANY pattern matches. One `--project` behaves exactly as today,
except `--project ""` (see Behavior).

## Behavior

- Option parsing: `--project <pattern>` in `applyCommonOptions` (`index.ts:279`) collects every occurrence, in
  command-line order, into a list through a commander collect function. Empty-string values are dropped. When no
  non-empty value remains, parsing returns `undefined`, never `[]`, so the existing truthiness guards
  (`index.ts:490`, `data-loader.ts:354`, `otel-source.ts:35`) keep meaning "no filter".
- Filter: `AnalyticsFilter.projectPattern` (`types.ts:224`) and `AnalyticsOptions.project` (`types.ts:236`) hold a
  list of patterns. `sessionMatchesFilter` (`data-loader.ts:354`) accepts a session if any pattern matches its
  working directory. An absent or empty list (`[]` passed directly as `projectPattern`) is treated as no
  filtering, in the loader and in the OTEL source.
- OTEL source (`sources/otel-source.ts:35`) forwards the list to the same loader method; no separate matching.
- Report meta: `projectFilter` stays a string (`report/types.ts:106`, validated as string at `view/input.ts:75`).
  One small helper next to `parseFilterOptions` turns the list into the label, and `index.ts:404` calls it: the
  raw pattern for one, the patterns joined with `", "` for several, `'all'` for absent or empty. `redact.ts:106-108`
  already redacts any non-`'all'` string, so it needs no change.
- Intended difference from today: `--project ""` now gives label `'all'` (today `''`); the report itself is the
  same full report as today.
- Help text: `--project` description ends with `(repeatable)` so callers can detect support.
- Docs: `docs/COMMANDS.md` (~929, 956, 1044) and `docs/ANALYTICS-REPORT.md` (22, 295, 388, 438) show a repeated
  `--project /a --project /b` example, and their option listings repeat the new help text.

## Acceptance criteria

1. One `--project` pattern selects exactly the sessions it selects today (existing `data-loader.test.ts` cases pass unchanged).
2. Two patterns select sessions matching either one.
3. Patterns matching no session yield an empty selection, same as a single non-matching pattern.
4. Nested or overlapping patterns (`/a` and `/a/b`) select each session once, with no duplicates.
5. The OTEL source applies the same any-pattern filter.
6. `meta.projectFilter` is the raw pattern for one, `", "`-joined for several, `'all'` for none; with redaction on, a multi-pattern value is `<redacted>`.
7. `codemie analytics --help` output contains `(repeatable)` on the `--project` line.
8. Through the real option parsing (commander collect), `codemie analytics --project /a --project /b` puts both patterns, in that order, into `filter.projectPattern`, and the run selects sessions from either folder.
9. `--project ""` and `projectPattern: []` select all sessions, in the loader and in the OTEL source, and the label is `'all'`.
10. `docs/COMMANDS.md` and `docs/ANALYTICS-REPORT.md` show a repeated `--project` example, and their option listings match the new `(repeatable)` help text.

## Tests

Extend `__tests__/data-loader.test.ts` (it.each tables, `new MetricsDataLoader('/nonexistent')`, `rawSession()`)
for criteria 1-4 and the `projectPattern: []` row of 9. Add a help assertion following
`analytics-sync-cli.test.ts:131` (`buildCommand()` + `helpInformation()`). Add an option-collection test that
parses `--project /a --project /b` and `--project ""` through the real command and `parseFilterOptions`
(criteria 8-9; it also settles how the installed commander passes the previous value to the collect function).
Add tests for the OTEL source filter with a list and with `[]` (5, 9) and for the label helper and its
redaction (6, 9). Criterion 10 is checked by reading the two docs files in review. Tests use fixtures and temp
dirs only; they never read or write the real `~/.codemie` or `~/.claude`.

## Decisions

- `analytics view --project` is not extended, over making it repeatable too: it uses different, stricter matching (`view/summary.ts:62`, exact path or last segment) and emits a single `filter.project` in summary JSON (`summary.ts:363`), a separate output contract. The question it answered: does repeatable support reach `view`.
- `projectFilter` is a `", "`-joined string, over an array: keeps the payload type and the string check at `view/input.ts:75` unchanged.
- The pattern list is empty-filtered at parse time, over passing empty strings to the matcher: an empty pattern matches everything, which would silently defeat a second `--project`.
- An emptied list is normalised to `undefined` at parse and treated as absent by the loader, OTEL source and label, over relying on each caller to handle `[]`: `[]` is truthy at the existing guards.
- Matching is a per-pattern loop over the existing matcher, over a new combined matcher: smallest change, one mechanism.
- Change ships in the same PR as the profile-switch work.

## Non-goals

- Extending `analytics view --project` to multiple values or changing its matching.
- Changing per-pattern matching rules (case, substring, basename).
- Comma-separated values in a single `--project` argument.
- Changing the redaction logic or the `meta.projectFilter` type.
- Any read or write of the real `~/.codemie` or `~/.claude`.

## Risks

- A path containing `", "` makes the display string ambiguous; the string is display-only and never parsed back.
- `analytics view` shows the joined `meta.projectFilter` from an input file as an opaque string when `--project` is absent.
- HTML report template use of `meta.projectFilter` was not searched in detail (analysis section 2); `analytics sync` report builder was not checked for a filter-derived label.
