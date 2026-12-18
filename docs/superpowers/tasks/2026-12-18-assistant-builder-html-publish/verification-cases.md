# Verification scenarios — assistant-builder-html-publish

10 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| assistant-builder-html-publish_TC_001 | Page data holds only the results-only fields | P1 | e2e_cli | AC2, AC3 |
| assistant-builder-html-publish_TC_002 | Report without --page-data keeps report.html and --json output unchanged | P1 | e2e_cli | AC4, AC5 |
| assistant-builder-html-publish_TC_003 | Scores and checks come from best_version after a rollback; rolled-back change notes absent | P1 | e2e_cli | AC13 |
| assistant-builder-html-publish_TC_004 | First round with no grading reads every check as not_graded | P2 | e2e_cli | AC3 |
| assistant-builder-html-publish_TC_005 | Unknown grader verdict is normalised to not_graded | P2 | e2e_cli |  |
| assistant-builder-html-publish_TC_006 | Confirmation-run failure turns a pass into fail on the page | P2 | e2e_cli |  |
| assistant-builder-html-publish_TC_007 | --page-data outside the workspace is refused | P2 | e2e_cli |  |
| assistant-builder-html-publish_TC_008 | Changes section parsing keeps only bullets under ## Changes | P2 | e2e_cli |  |
| assistant-builder-html-publish_TC_009 | Nested page-data folder is created and a relative path resolves from the cwd | P3 | e2e_cli |  |
| assistant-builder-html-publish_TC_010 | Workspace with no iterations fails without writing page data | P3 | e2e_cli |  |

### assistant-builder-html-publish_TC_001 — Page data holds only the results-only fields

**Preconditions**

- fixture workspace with two graded rounds, scenarios carrying turns, results carrying tool input/output, grading carrying reasons and observations, change.md carrying Changes and Recommendations sections, each with unique marker strings

1. run codemie sdk assistants report <ws> --name Demo --page-data <ws>/final-report/data → exit 0; <ws>/final-report/data/builder-results.json exists
2. read the JSON keys at every level → top level, rounds, scenarios, checks and changes carry exactly the BuilderResultsPage fields
3. search the file for every marker from turns, tool input/output, grading reasons, observations and Recommendations lines → no marker appears

- Verification: spec Design item 1 interface and AC3; key-set comparison and marker search on the written file
- Disposition: automate — run by verification

### assistant-builder-html-publish_TC_002 — Report without --page-data keeps report.html and --json output unchanged

**Preconditions**

- fixture workspace with two graded rounds, scenarios carrying turns, results carrying tool input/output, grading carrying reasons and observations, change.md carrying Changes and Recommendations sections, each with unique marker strings

1. run report <ws> --name Demo --json in copy A without --page-data → exit 0; JSON summary printed; report.html written in the latest iteration; no builder-results.json anywhere in the workspace
2. run report with --json and --page-data in identical copy B → report.html is byte-identical to copy A's, and the JSON summary equals copy A's apart from the workspace path

- Verification: spec AC4 and Design item 1 (changes nothing else); byte comparison across two identical workspace copies
- Disposition: automate — run by verification

### assistant-builder-html-publish_TC_003 — Scores and checks come from best_version after a rollback; rolled-back change notes absent

**Preconditions**

- workspace where v1 passes 2/2, v2 regresses to 1/2 and has its own change note

1. run report --page-data → best_version 1, scenarios_version 1, latest_version 2
2. inspect scenarios and changes → check verdicts are v1's (all pass); changes holds no v2 entry; rounds lists v1 2/2 and v2 1/2

- Verification: spec AC13 and Design item 1
- Disposition: automate — run by verification

### assistant-builder-html-publish_TC_004 — First round with no grading reads every check as not_graded

**Preconditions**

- workspace with only v1, scenarios.json but no grading.json (test_failed round)

1. run report --page-data → exit 0; best_version null; scenarios_version 1; every check verdict not_graded; round graded false

- Verification: spec Design item 1 (no graded iteration)
- Disposition: automate — run by verification

### assistant-builder-html-publish_TC_005 — Unknown grader verdict is normalised to not_graded

**Preconditions**

- graded workspace where one check has verdict maybe

1. run report --page-data → that check reads not_graded; the others keep their verdicts

- Verification: spec Design item 1 (unknown verdicts become not_graded)
- Disposition: automate — run by verification

### assistant-builder-html-publish_TC_006 — Confirmation-run failure turns a pass into fail on the page

**Preconditions**

- graded workspace whose confirm/grading.json fails a check that passed

1. run report --page-data → that check reads fail and the round's passed count excludes it

- Verification: spec Design item 1 (confirmation rule included)
- Disposition: automate — run by verification

### assistant-builder-html-publish_TC_007 — --page-data outside the workspace is refused

**Preconditions**

- valid fixture workspace

1. run report <ws> --page-data <sibling dir outside ws> → non-zero exit; error says --page-data must be inside the workspace; no builder-results.json in the outside dir; report.html not rewritten
2. run report <ws> --page-data <ws>/../escape → refused the same way

- Verification: code-review fix (resolvePageDataDir) and help text: <dir> must be inside <workspace>
- Disposition: automate — run by verification

### assistant-builder-html-publish_TC_008 — Changes section parsing keeps only bullets under ## Changes

**Preconditions**

- change.md with ## Changes holding - and * bullets, a ### sub-heading with a bullet, prose lines, then ## Recommendations with bullets

1. run report --page-data → changes lines are the trimmed bullets under ## Changes including the one under ###; no prose, no Recommendations bullet

- Verification: spec Design item 1 (bullet lines under ## Changes up to the next ## heading)
- Disposition: automate — run by verification

### assistant-builder-html-publish_TC_009 — Nested page-data folder is created and a relative path resolves from the cwd

**Preconditions**

- valid fixture workspace; final-report folder absent

1. from the workspace's parent dir run report ws --page-data ws/final-report/data → exit 0; ws/final-report/data/builder-results.json created

- Verification: spec Design item 3 (report --page-data <ws>/final-report/data)
- Disposition: automate — run by verification

### assistant-builder-html-publish_TC_010 — Workspace with no iterations fails without writing page data

**Preconditions**

- empty workspace folder

1. run report <ws> --page-data <ws>/final-report/data → non-zero exit naming no iterations; no builder-results.json

- Verification: loadWorkspace error path; spec says nothing beyond existing behaviour
- Disposition: automate — run by verification

