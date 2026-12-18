# Verification scenarios — analytics-project-branch-walkup

9 scenarios

| ID | Title | Priority | Layer | Covers |
|---|---|---|---|---|
| analytics-project-branch-walkup_TC_001 | Session reported from an inner clone of a non-git parent stores the clone | P1 | e2e_cli | AC1, AC2, AC3, EPMCDME-16985: export from non-git parent shows inner repo as project and real branch, not parent path and HEAD |
| analytics-project-branch-walkup_TC_002 | Session started in a repo subfolder stores the repo root | P1 | e2e_cli | AC4 |
| analytics-project-branch-walkup_TC_003 | Detached HEAD stores no branch | P2 | e2e_cli | AC5 |
| analytics-project-branch-walkup_TC_004 | No cwd resolving to a repo keeps the launch folder | P2 | e2e_cli | AC6 |
| analytics-project-branch-walkup_TC_005 | ensure-session from a repo subfolder normalizes HEAD and stores the root | P2 | e2e_cli | AC2, AC4 |
| analytics-project-branch-walkup_TC_006 | ensure-session outside any repo with HEAD env stores no branch | P3 | e2e_cli | AC6 |
| analytics-project-branch-walkup_TC_007 | A stray repository at the home directory is not used as the project | P3 | e2e_cli |  |
| analytics-project-branch-walkup_TC_008 | analytics export shows the inner repo as project and its real branch | P1 | e2e_cli | AC7, EPMCDME-16985: export from non-git parent shows inner repo as project and real branch, not parent path and HEAD |
| analytics-project-branch-walkup_TC_009 | normalizeBranch maps HEAD and empty to no branch | P3 | e2e_cli |  |

### analytics-project-branch-walkup_TC_001 — Session reported from an inner clone of a non-git parent stores the clone

**Preconditions**

- temp HOME and CODEMIE_HOME; local git repos only
- non-git parent folder holds a clone on branch feature/x with origin acme/inner-repo

1. pipe a SessionStart event with cwd = the inner clone into the built codemie hook → exit 0, session record written
2. read the session record → workingDirectory is the clone root, repository acme/inner-repo, gitBranch feature/x, not HEAD, not the parent path

- Verification: read record JSON
- Disposition: automate — run by verification

### analytics-project-branch-walkup_TC_002 — Session started in a repo subfolder stores the repo root

**Preconditions**

- temp HOME and CODEMIE_HOME; local git repos only

1. send SessionStart with cwd = inner/src/deep → exit 0
2. read the record → workingDirectory is the repo root, branch feature/x

- Verification: read record JSON
- Disposition: automate — run by verification

### analytics-project-branch-walkup_TC_003 — Detached HEAD stores no branch

**Preconditions**

- temp HOME and CODEMIE_HOME; local git repos only
- clone checked out detached

1. send SessionStart with cwd = detached clone → exit 0
2. read the record → no gitBranch field; repository acme/det

- Verification: read record JSON
- Disposition: automate — run by verification

### analytics-project-branch-walkup_TC_004 — No cwd resolving to a repo keeps the launch folder

**Preconditions**

- temp HOME and CODEMIE_HOME; local git repos only

1. send SessionStart with cwd = a non-git folder → exit 0
2. read the record → workingDirectory equals the folder, no branch

- Verification: read record JSON
- Disposition: automate — run by verification

### analytics-project-branch-walkup_TC_005 — ensure-session from a repo subfolder normalizes HEAD and stores the root

**Preconditions**

- temp HOME and CODEMIE_HOME; local git repos only

1. call ensureSessionFile from inner/src/deep with CODEMIE_GIT_BRANCH=HEAD → record written
2. read the record → workingDirectory is the repo root, gitBranch feature/x

- Verification: read record JSON
- Disposition: automate — run by verification

### analytics-project-branch-walkup_TC_006 — ensure-session outside any repo with HEAD env stores no branch

**Preconditions**

- temp HOME and CODEMIE_HOME; local git repos only

1. call ensureSessionFile from a non-git folder with CODEMIE_GIT_BRANCH=HEAD → record written
2. read the record → workingDirectory is the folder, no gitBranch

- Verification: read record JSON
- Disposition: automate — run by verification

### analytics-project-branch-walkup_TC_007 — A stray repository at the home directory is not used as the project

**Preconditions**

- temp HOME and CODEMIE_HOME; local git repos only
- a git repo initialised at HOME

1. send SessionStart with cwd = HOME/work → exit 0
2. read the record → workingDirectory is HOME/work, not HOME

- Verification: read record JSON
- Disposition: automate — run by verification

### analytics-project-branch-walkup_TC_008 — analytics export shows the inner repo as project and its real branch

**Preconditions**

- temp HOME and CODEMIE_HOME; local git repos only
- records of scenario 1 and 3 with one metrics delta each

1. run codemie analytics --export json → exit 0, file written
2. read the sessions → inner-clone session: project is the clone root, branch feature/x; detached session: branch Unknown

- Verification: read export JSON; the delta branch is fixture supplied, the reader is unchanged
- Disposition: automate — run by verification

### analytics-project-branch-walkup_TC_009 — normalizeBranch maps HEAD and empty to no branch

1. call normalizeBranch from dist with HEAD, empty, padded HEAD, undefined, feature/x → only feature/x is returned

- Verification: node one-liner on dist
- Disposition: automate — run by verification

