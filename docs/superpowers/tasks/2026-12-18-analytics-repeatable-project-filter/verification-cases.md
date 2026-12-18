# Verification scenarios — analytics-repeatable-project-filter

6 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| analytics-repeatable-project-filter_TC_001 | Two --project patterns select sessions of both folders only | P1 | e2e_cli | AC2, AC8 |
| analytics-repeatable-project-filter_TC_002 | A single --project is unchanged | P1 | e2e_cli | AC1 |
| analytics-repeatable-project-filter_TC_003 | --project with an empty value means no filter | P1 | e2e_cli | AC9 |
| analytics-repeatable-project-filter_TC_004 | Help marks --project as repeatable | P2 | e2e_cli | AC7 |
| analytics-repeatable-project-filter_TC_005 | Label joins patterns, overlapping patterns give no duplicates, redaction hides it | P2 | e2e_cli | AC4, AC6 |
| analytics-repeatable-project-filter_TC_006 | Patterns matching nothing yield an empty selection | P2 | e2e_cli | AC3 |

### analytics-repeatable-project-filter_TC_001 — Two --project patterns select sessions of both folders only

**Preconditions**

- built CLI
- throwaway CODEMIE_HOME and HOME seeded with three sessions in three project folders

1. run analytics --project A --project B --export json → report holds the sessions of A and B and not of C

- Verification: inspect exported JSON report
- Disposition: automate — runs against the built CLI

### analytics-repeatable-project-filter_TC_002 — A single --project is unchanged

**Preconditions**

- built CLI
- throwaway CODEMIE_HOME and HOME seeded with three sessions in three project folders

1. run analytics --project A --export json → only A's session; label is the raw pattern

- Verification: inspect exported JSON report
- Disposition: automate — runs against the built CLI

### analytics-repeatable-project-filter_TC_003 — --project with an empty value means no filter

**Preconditions**

- built CLI
- throwaway CODEMIE_HOME and HOME seeded with three sessions in three project folders

1. run analytics --project '' --export json → all sessions; projectFilter is all

- Verification: inspect exported JSON report
- Disposition: automate — runs against the built CLI

### analytics-repeatable-project-filter_TC_004 — Help marks --project as repeatable

**Preconditions**

- built CLI
- throwaway CODEMIE_HOME and HOME seeded with three sessions in three project folders

1. run analytics --help → the --project line ends with (repeatable)

- Verification: inspect exported JSON report
- Disposition: automate — runs against the built CLI

### analytics-repeatable-project-filter_TC_005 — Label joins patterns, overlapping patterns give no duplicates, redaction hides it

**Preconditions**

- built CLI
- throwaway CODEMIE_HOME and HOME seeded with three sessions in three project folders

1. run with /x and /x/app overlapping, then with --redact → one session, joined label, redacted label

- Verification: inspect exported JSON report
- Disposition: automate — runs against the built CLI

### analytics-repeatable-project-filter_TC_006 — Patterns matching nothing yield an empty selection

**Preconditions**

- built CLI
- throwaway CODEMIE_HOME and HOME seeded with three sessions in three project folders

1. run with two non-matching patterns and with one → same no-sessions outcome, no report

- Verification: inspect exported JSON report
- Disposition: automate — runs against the built CLI

