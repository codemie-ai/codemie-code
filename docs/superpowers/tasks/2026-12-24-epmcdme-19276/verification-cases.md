# Verification scenarios — cowork-cost

12 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| cowork-cost_TC_001 | Two-turn Cowork session is counted once at the right cost (reported steps) | P1 | e2e_cli | AC1, AC2, AC3 |
| cowork-cost_TC_002 | 5-minute and 1-hour cache writes use their own prices | P1 | e2e_cli | AC2 |
| cowork-cost_TC_003 | Regional price applies only to regional backends | P1 | e2e_cli | AC3 |
| cowork-cost_TC_004 | One-turn Cowork session uses the 1-hour and regional prices | P1 | e2e_cli | AC1, AC2, AC3 |
| cowork-cost_TC_005 | Older file without the cache lifetime split keeps the 5-minute price | P2 | e2e_cli |  |
| cowork-cost_TC_006 | Haiku 4.5 gets the regional price when only one name has a date | P2 | e2e_cli | AC3 |
| cowork-cost_TC_007 | Six turns with two models and a [1m] model name | P2 | e2e_cli | AC1, AC3 |
| cowork-cost_TC_008 | A last result with no usage does not erase earlier turns | P2 | e2e_cli |  |
| cowork-cost_TC_009 | Usage before and after a mid-session reset is counted | P2 | e2e_cli |  |
| cowork-cost_TC_010 | Repeated streaming lines do not decide the price | P2 | e2e_cli |  |
| cowork-cost_TC_011 | Claude Desktop Code session without result lines is still summed per request | P2 | e2e_cli |  |
| cowork-cost_TC_012 | Local report and CLI Analytics show the same cost for a live session | P1 | e2e_cli | AC4 |

### cowork-cost_TC_001 — Two-turn Cowork session is counted once at the right cost (reported steps)

**Preconditions**

- one tracked Claude Desktop Cowork session whose audit.jsonl holds synthetic data, in an empty temporary home directory
- two result lines: 3,519/140/53,198/18,784 then 3,527/408/167,050/19,349 (input/output/cache read/cache write), all writes 1-hour, served by bedrock/eu.anthropic.claude-sonnet-5-5

1. run `codemie analytics --last 1h --export json -o report.json` → exit code 0 and the session is in the report as claude-desktop
2. read the session tokens → 3,527 / 408 / 167,050 / 19,349, not the sum of both lines (7,046 / 548 / 220,248 / 38,133)
3. read the session cost and the report total → both are $0.1157585; $0.1369293 no longer appears

- Verification: compare the exported report with the figures in the ticket
- Disposition: automate — run by verification

### cowork-cost_TC_002 — 5-minute and 1-hour cache writes use their own prices

**Preconditions**

- three Cowork sessions, 10,000 cache writes each: all 5-minute, all 1-hour, 4,000 5-minute plus 6,000 1-hour; plain claude-sonnet-5-5 price

1. run `codemie analytics --last 1h --export json -o report.json` → exit code 0, three priced sessions
2. read the three costs → $0.025, $0.040 and $0.034
3. read the report total → $0.099, the sum of the three

- Verification: hand-computed from the list price: $2.50 and $4.00 per million writes
- Disposition: automate — run by verification

### cowork-cost_TC_003 — Regional price applies only to regional backends

**Preconditions**

- three Cowork sessions with the same final totals (3,527/408/167,050/19,349, 1-hour writes), served by bedrock/eu., bedrock/global. and a backend with no name in the file

1. run `codemie analytics --last 1h --export json -o report.json` → exit code 0, three priced sessions
2. read the three costs → eu $0.1157585; global and unnamed $0.105235
3. read the model rows → each session has one row, claude-sonnet-5-5

- Verification: the eu cost is 10% above the plain list price
- Disposition: automate — run by verification

### cowork-cost_TC_004 — One-turn Cowork session uses the 1-hour and regional prices

**Preconditions**

- one tracked Claude Desktop Cowork session whose audit.jsonl holds synthetic data, in an empty temporary home directory
- one result line: 3,519/140/53,198/18,784, all writes 1-hour, eu backend

1. run `codemie analytics --last 1h --export json -o report.json` → exit code 0
2. read tokens and cost → 3,519 / 140 / 53,198 / 18,784 and $0.09778318

- Verification: hand-computed from the eu list price
- Disposition: automate — run by verification

### cowork-cost_TC_005 — Older file without the cache lifetime split keeps the 5-minute price

**Preconditions**

- one tracked Claude Desktop Cowork session whose audit.jsonl holds synthetic data, in an empty temporary home directory
- the two result lines of the ticket without the ephemeral fields, eu backend

1. run `codemie analytics --last 1h --export json -o report.json` → exit code 0
2. read tokens and cost → 3,527 / 408 / 167,050 / 19,349, no 1-hour writes, $0.08383265

- Verification: plan, Assumption D
- Disposition: automate — run by verification

### cowork-cost_TC_006 — Haiku 4.5 gets the regional price when only one name has a date

**Preconditions**

- two Cowork sessions served by the eu Haiku 4.5 backend: undated name in the totals with a dated name on the answers, and the reverse

1. run `codemie analytics --last 1h --export json -o report.json` → exit code 0, two priced sessions
2. read both costs → $0.0143 each, not the plain $0.0130

- Verification: 1,000 input, 200 output, 10,000 cache read, 5,000 1-hour writes at the eu Haiku 4.5 price
- Disposition: automate — run by verification

### cowork-cost_TC_007 — Six turns with two models and a [1m] model name

**Preconditions**

- one tracked Claude Desktop Cowork session whose audit.jsonl holds synthetic data, in an empty temporary home directory
- six growing result lines; claude-sonnet-5-5[1m] in all, claude-haiku-4-5 from the third; eu backends

1. run `codemie analytics --last 1h --export json -o report.json` → exit code 0
2. read the model rows → Sonnet 600/300/6,000/1,200 and Haiku 40/20/0/0, the last totals only
3. read the cost → $0.010714

- Verification: hand-computed; also plan, Assumption B
- Disposition: automate — run by verification

### cowork-cost_TC_008 — A last result with no usage does not erase earlier turns

**Preconditions**

- two Cowork sessions with the totals of the ticket, then a last result line that is empty in one and all zero in the other

1. run `codemie analytics --last 1h --export json -o report.json` → exit code 0, two priced sessions
2. read tokens and cost → 3,527 / 408 / 167,050 / 19,349 and $0.1157585 in both

- Verification: plan, Review Focus: last result zeroed or empty
- Disposition: automate — run by verification

### cowork-cost_TC_009 — Usage before and after a mid-session reset is counted

**Preconditions**

- one tracked Claude Desktop Cowork session whose audit.jsonl holds synthetic data, in an empty temporary home directory
- the two result lines of the ticket, then one that starts again at 100/10/0/500

1. run `codemie analytics --last 1h --export json -o report.json` → exit code 0
2. read tokens and cost → 3,627 / 418 / 167,050 / 19,849 and $0.1182885

- Verification: plan, Review Focus: /clear mid-session
- Disposition: automate — run by verification

### cowork-cost_TC_010 — Repeated streaming lines do not decide the price

**Preconditions**

- one tracked Claude Desktop Cowork session whose audit.jsonl holds synthetic data, in an empty temporary home directory
- two requests served by the eu backend, one by the global backend that is written on three lines

1. run `codemie analytics --last 1h --export json -o report.json` → exit code 0
2. read the cost → $0.1157585 (regional), not $0.105235

- Verification: plan, Assumption C and Review Focus
- Disposition: automate — run by verification

### cowork-cost_TC_011 — Claude Desktop Code session without result lines is still summed per request

**Preconditions**

- one tracked Claude Desktop session with a Claude Code transcript: two requests, the first written on two lines; eu backend

1. run `codemie analytics --last 1h --export json -o report.json` → exit code 0
2. read tokens and cost → 150 / 30 / 3,000 / 800 (500 of the writes 1-hour) and $0.004015

- Verification: the ticket says the Code tab is not affected
- Disposition: automate — run by verification

### cowork-cost_TC_012 — Local report and CLI Analytics show the same cost for a live session

**Preconditions**

- a real Cowork session with several turns, recorded by CLI Analytics on the Preview environment
- signed in to the Preview environment

1. run `codemie analytics --last 1h --export json -o report.json` → the report lists the session
2. open the same session in CLI Analytics → tokens and cost are equal, background requests excluded

- Verification: compare the two reports; needs a live session and the shared Preview environment
- Disposition: automate — run by verification

