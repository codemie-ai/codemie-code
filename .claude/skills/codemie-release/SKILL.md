---
name: codemie-release
description: Release a new version of CodeMie CLI. Use when user says "release", "create release", "publish version", "bump version and release", or wants to publish a new version to npm. Handles version bumping, git tagging, pushing, and GitHub release creation with automatic version detection from conventional commits.
---

# CodeMie Release

Automate the release process for CodeMie CLI following semantic versioning and conventional commits.

## Pre-flight Checks

Before starting, verify:

1. **Branch**: Must be on `main`. If not, stop and ask user to switch.
2. **Working directory**: Check for uncommitted changes. Warn if present.
3. **Current state**: Determine what's already done:
   ```bash
   # Current version
   grep '"version"' package.json | sed 's/.*"version": "\(.*\)".*/\1/'

   # Latest tag
   git describe --tags --abbrev=0 2>/dev/null

   # Check if tag exists
   git tag -l "v<VERSION>"

   # Check if release exists
   gh release view "v<VERSION>" 2>/dev/null
   ```

## Analyze Commits and Determine Version

**CRITICAL**: Always analyze commits to determine the appropriate version bump based on conventional commit types.

### 1. Get Commit Delta

```bash
# Get commits since last release (excluding version bump commits)
LAST_TAG=$(git describe --tags --abbrev=0 2>/dev/null)
git log --pretty=format:"%s" ${LAST_TAG:+$LAST_TAG..HEAD} | grep -v "^chore: bump version"
```

### 2. Analyze Commit Types

Parse each commit message to identify type:

**Conventional Commit Format**: `<type>(<scope>): <subject>`
- **Types**: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `chore`, `ci`, `revert`
- **Scopes** (optional): `cli`, `agents`, `providers`, `assistants`, `config`, `proxy`, `workflows`, `ci`, `analytics`, `utils`, `deps`, `tests`, `skills`

**Breaking Changes**: Check commit bodies for `BREAKING CHANGE:` footer
```bash
# Check for breaking changes
git log --pretty=format:"%B" ${LAST_TAG:+$LAST_TAG..HEAD} | grep -q "BREAKING CHANGE:"
```

### 3. Determine Version Bump

**Version bump rules** (highest precedence wins):

1. **MAJOR** bump (x.0.0) - If any commit contains `BREAKING CHANGE:` in body
2. **MINOR** bump (0.x.0) - If any commit has `feat:` or `feat(scope):`
3. **PATCH** bump (0.0.x) - If only `fix:`, `refactor:`, `perf:`, `docs:`, `style:`, `test:`, `chore:`, `ci:`, `revert:`

### 4. Calculate Target Version

```bash
# Current version from package.json
CURRENT=$(grep '"version"' package.json | sed 's/.*"version": "\(.*\)".*/\1/')

# Parse version parts (e.g., "0.0.35" → major=0, minor=0, patch=35)
IFS='.' read -r MAJOR MINOR PATCH <<< "$CURRENT"

# Apply bump based on commit analysis:
# - If BREAKING CHANGE found: MAJOR=$((MAJOR+1)), MINOR=0, PATCH=0
# - If feat: found: MINOR=$((MINOR+1)), PATCH=0
# - Otherwise: PATCH=$((PATCH+1))

TARGET_VERSION="$MAJOR.$MINOR.$PATCH"
```

### 5. Present Recommendation

Show the user:
- **Current version**: e.g., `0.0.35`
- **Commits analyzed**: List of commit subjects
- **Detected bump type**: MAJOR/MINOR/PATCH with explanation
- **Recommended version**: e.g., `0.0.36`
- **Ask user to confirm** or provide alternative

Example output:
```
📦 Current version: 0.0.35
📊 Analyzed 3 commits since v0.0.35:
  - fix(utils): auto-update PATH during Claude installation on Windows (#120)
  - refactor(skills): relocate skills module to codemie-code agent (#117)

🔍 Detected: PATCH bump (only fixes and refactors found)
🎯 Recommended version: 0.0.36

Confirm release version 0.0.36?
```

## Run Tests

**After user confirms the version, run the full test suite before any commits.**

```bash
npm test
```

This runs unit tests, CLI integration tests, and agent tests (`unit` + `cli` + `agent` projects).

**If tests fail**: stop the release, report which suite failed, and do not proceed to the release steps. Ask the user how to proceed.

**If tests pass**: continue to Generate Release Notes and Release Steps.

## Generate Release Notes

**CRITICAL**: Group commits by type and generate concrete, user-focused release notes.

### 1. Categorize Commits

```bash
# Get full commit messages since last tag
LAST_TAG=$(git describe --tags --abbrev=0 2>/dev/null)
git log --pretty=format:"%s|%b" ${LAST_TAG:+$LAST_TAG..HEAD} | grep -v "^chore: bump version"
```

Group commits by type:
- **✨ Features** (feat)
- **🐛 Bug Fixes** (fix)
- **⚡ Performance** (perf)
- **♻️ Refactoring** (refactor)
- **📚 Documentation** (docs)
- **🔧 Maintenance** (chore, ci, test, style)

### 2. Extract Concrete Details

For each commit:
- Remove type prefix: `feat(agents): add feature` → `add feature`
- Capitalize first letter: `add feature` → `Add feature`
- Keep PR numbers: `(#123)`
- Extract scope for context: `feat(agents):` → show as "[agents]"

### 3. Format Breaking Changes

If breaking changes exist:
```markdown
## ⚠️ BREAKING CHANGES

- **[scope]**: Description of what broke and how to migrate
```

Extract from commit body after `BREAKING CHANGE:` line.

### 4. Release Notes Template

```markdown
## What's Changed

### ✨ Features
- **[scope]**: Feature description (#PR)

### 🐛 Bug Fixes
- **[scope]**: Fix description (#PR)

### ⚡ Performance Improvements
- **[scope]**: Performance improvement (#PR)

### ♻️ Refactoring
- **[scope]**: Refactoring description (#PR)

### 📚 Documentation
- **[scope]**: Documentation change (#PR)

### 🔧 Maintenance
- **[scope]**: Maintenance task (#PR)

**Full Changelog**: https://github.com/codemie-ai/codemie-code/compare/${LAST_TAG}...v<VERSION>
```

**Example concrete release notes**:
```markdown
## What's Changed

### 🐛 Bug Fixes
- **[utils]**: Auto-update PATH during Claude installation on Windows (#120)

### ♻️ Refactoring
- **[skills]**: Relocate skills module to codemie-code agent (#117)

**Full Changelog**: https://github.com/codemie-ai/codemie-code/compare/v0.0.35...v0.0.36
```

## Release Steps

Execute each step, **skipping if already completed**:

### 0. Update Bundled LiteLLM Prices

The CLI downloads no prices at run time; a release is when the bundled price list is refreshed.

```bash
npm run prices:update   # pins LiteLLM main by SHA, prints what changed, refuses a broken upstream
npm run prices:check
git add src/utils/litellm/model_prices.json src/utils/litellm/model_prices.source.json
git commit -m "chore(analytics): update bundled LiteLLM prices"
```
`scripts/release.sh` skips this when the bundled prices are at most a day old (a resumed release); a price commit merged after the last tag does not count. Before the tag it also runs `prices:check --max-age-days 14`, the rule `npm publish` applies. On a resumed release whose tag already exists it checks the price files the tag itself holds (`prices:check --ref v<VERSION>`), because the publish workflow builds from the tag: prices refreshed on main afterwards do not help it, and a stale tag stops the release with instructions to delete it and release again. If the update refuses
because of price jumps, look at the list it prints; only if the change is real, rerun with
`node scripts/update-litellm-prices.mjs --accept-jumps`. Publishing (`prepublishOnly`) fails when
the bundled prices are older than 14 days.

### 1. Update Version

```bash
npm version <VERSION> --no-git-tag-version
```
Skip if package.json already at target version.

### 2. Update CHANGELOG.md

`codemie whatsnew` and the once-per-upgrade notice show only the installed version's
`## [<VERSION>]` section, and `scripts/release.sh` refuses to release without it.

- If `## [Unreleased]` has entries, rename it to `## [<VERSION>] - <YYYY-MM-DD>` (UTC date) and
  add a fresh empty `## [Unreleased]` above it.
- Otherwise, insert `## [<VERSION>] - <YYYY-MM-DD>` below `## [Unreleased]`, written from the
  categorized commits: `feat` → `### Added`, `fix` → `### Fixed`, `perf`/`refactor` and other
  user-visible changes → `### Changed`. Use short, user-focused bullets (no scope prefixes,
  no PR numbers) and leave out internal-only commits (`chore`, `ci`, `test`, `docs`).

Skip if `CHANGELOG.md` already has a `## [<VERSION>]` section.

### 3. Commit Version Bump

```bash
git add package.json package-lock.json CHANGELOG.md
git commit -m "chore: bump version to <VERSION>

🤖 Generated with release script"
```
Skip if commit message `chore: bump version to <VERSION>` exists in HEAD.

### 4. Create Tag

```bash
git tag -a "v<VERSION>" -m "Release version <VERSION>"
```
Skip if tag `v<VERSION>` already exists.

### 5. Push to Origin

```bash
git push origin main
git push origin "v<VERSION>"
```

### 6. Create GitHub Release

```bash
# Create release with generated notes
gh release create "v<VERSION>" \
  --title "Release v<VERSION>" \
  --notes "<GENERATED_RELEASE_NOTES>" \
  --latest
```
Skip if release `v<VERSION>` already exists.

Use the concrete, categorized release notes generated in the previous section.

## Completion

After successful release, inform user:

- ✅ Release v<VERSION> created successfully
- 🔄 Monitor [GitHub Actions](https://github.com/codemie-ai/codemie-code/actions) for npm publish
- 📦 Package will be available at: `npm install @codemieai/code@<VERSION>`
- 🔗 View release: `https://github.com/codemie-ai/codemie-code/releases/tag/v<VERSION>`
