# Project-Level Configuration Guide

**Purpose**: Configure CodeMie settings per repository with fallback to global defaults.

---

## Config Priority

Settings resolve in this order (highest wins):

```
CLI args > Environment variables > Project config > Global config > Defaults
```

Diagnostic: `codemie profile status --show-sources` prints each field with its source label (`cli`, `env` for the shell, `.env` for a value loaded from `<cwd>/.env`, `project`, `global`, `default`).

---

## Config File Locations

| Level | Path | Scope |
|---|---|---|
| Global | `~/.codemie/codemie-cli.config.json` | All repositories |
| Local | `.codemie/codemie-cli.config.json` | This repository only |

Local config does **not** isolate from global — missing local fields fall back to global. Both files use the same schema (`version: 2`).

**File: `src/env/` and `src/utils/config.ts`** — `ConfigLoader` implementation.

---

## Profile Resolution

Profile lookup is based on the selected profile name. An explicit `--profile <name>` takes
precedence over `activeProfile`.

1. Load the selected global profile as a base.
2. If the repository has a local profile with the same name, overlay it field by field.
3. If a differently named local profile is the repository's active profile, use it only
   as a project-context overlay when the selected profile does not define its own
   `codeMieProject` or `codeMieIntegration`.
4. Apply that project-context overlay only when the global and local CodeMie URLs match
   after normalization, or when either URL is absent.

Provider, model, and credentials always remain aligned to the selected global profile
when profile names differ. A selected profile's explicit project or integration is also
authoritative; the compatible local project context only fills that gap.

Persistent proxy connectors (`codemie proxy connect --<target>`, e.g. `--claude-desktop`, `--vscode`, `--codex-desktop`, `--omp`) use the
effective active profile when `--profile` is omitted. A local `activeProfile` may select a
profile defined globally; a differently named local team profile may still supply compatible
project context, but it cannot replace the selected provider, model, or credentials.

| Scenario | Source of provider/model | Source of codeMieProject |
|---|---|---|
| Only global config | global | the global profile's own `codeMieProject` (`own`), else the shared `workspace` one (`unowned`, warned/prompted) |
| Same-named local profile overrides project fields | global | local |
| Differently named local profile; selected profile defines project context | global (selected profile) | global (selected profile) |
| Differently named local profile; selected profile lacks project context and URLs are compatible | global (selected profile) | local project overlay |
| Differently named local profile; URLs differ | global (selected profile) | global (selected profile) |
| `--profile <name>` with a same-named local profile | local overlay | local overlay |

**Key rule**: `activeProfile` switches are stored in local config when `.codemie/` exists; the profile data itself can come from either source.

`file:src/utils/config.ts` — `loadWithSources()` implements the merge.

### Launch-time choice between a local and a global profile

When an agent is launched without `--profile` and the profile that would be used is defined in the
repository's `.codemie/codemie-cli.config.json` (`ConfigLoader.getLocalProfileInUse()` returns its name),
the launcher (`offerGlobalProfileInsteadOfLocal()` in `src/agents/core/global-profile-offer.ts`) shows
which profile that is, tagged `[Local]`.

- **Interactive terminal with global profiles:** one list. The first entry keeps the local profile
  (the default); the others are the global profiles, tagged `[Global]`.
- **Interactive terminal without global profiles, or non-interactive launch:** a single warning on
  stderr names the local profile and says `--profile <name>` selects a global one. The launch continues
  with the local profile and never blocks.
- **Keeping the local profile** changes nothing: the profile resolves exactly as described above.
- **Picking a global profile** makes the whole launch ignore the repository's local config: no local
  profile, no local `activeProfile`, no local `workspace` project, and no project `.env`. This is
  `ConfigLoader.load(..., { ignoreLocalConfig: true })`. The launcher exports
  `CODEMIE_IGNORE_LOCAL_CONFIG=1` (an empty value when not ignoring) so that hook processes, which
  reload config by profile name, ignore the local config too (`isLocalConfigIgnored()` in
  `src/utils/project-binding.ts` is the only reader). The variable is output-only: never set it by hand.
- Nothing is saved; the choice applies to that launch only. Other commands do not offer it.

---

## ConfigLoader API

```typescript
import { ConfigLoader } from '@codemieai/code/utils/config';

// Check if local config exists
const hasLocal = await ConfigLoader.hasLocalConfig();

// Load merged config with per-field source tracking
const { config, sources } = await ConfigLoader.loadWithSources(process.cwd(), cliOverrides);

// Initialize a local config with specific overrides
await ConfigLoader.initProjectConfig(process.cwd(), {
  codeMieProject: 'my-project',
  codeMieIntegration: { id: 'integration-123', alias: 'my-team' }
});
```

**Method signatures** — `file:src/utils/config.ts`:

| Method | Returns |
|---|---|
| `hasLocalConfig(workingDir?)` | `Promise<boolean>` |
| `getActiveProfileName()` | `Promise<string>` |
| `listProfiles()` | `Promise<ProfileEntry[]>` |
| `loadWithSources(workingDir?, cliOverrides?)` | `Promise<ConfigWithSources>` |
| `initProjectConfig(workingDir, overrides?)` | `Promise<void>` |
| `showWithSources(workingDir?)` | `Promise<void>` (CLI utility) |

### Key Types

```typescript
interface ConfigWithSources {
  config: CodeMieConfigOptions;
  hasLocalConfig: boolean;
  sources: Record<string, { value: any; source: 'default'|'global'|'project'|'env'|'cli' }>;
}
```

---

## Config File Schema

**Minimal local override** (inherits provider/model/auth from global):

```json
{
  "version": 2,
  "activeProfile": "default",
  "profiles": {
    "default": {
      "codeMieProject": "frontend-app",
      "codeMieIntegration": { "id": "frontend-456", "alias": "frontend-team" }
    }
  }
}
```

**Global config** (full example):

```json
{
  "version": 2,
  "activeProfile": "default",
  "workspace": {},
  "profiles": {
    "default": { "provider": "bedrock", "authMethod": "sso", "model": "claude-3-5-sonnet", "awsRegion": "us-east-1" },
    "work":    { "provider": "ai-run-sso", "codeMieUrl": "https://codemie.example.com", "codeMieProject": "work-project" },
    "personal": { "provider": "anthropic-subscription", "codeMieProject": null }
  }
}
```

---

## Common Patterns

### Different projects per repository

Keep global config with provider/model. Each repo's local config sets only `codeMieProject` and `codeMieIntegration`. All other fields inherit from global.

### Team project context with a selected provider profile

`codeMieUrl`, `codeMieProject`, and `codeMieIntegration` (the identity trio) resolve through one
resolver, `ConfigLoader.resolveProfileIdentity(workingDir, profileName)` (EPMCDME-15411), which also
returns a binding state:

| State | When | Identity |
|---|---|---|
| `own` | global profile with a string `codeMieProject` | project + integration from the profile only (absent integration = none); URL = profile's own, else the shared one |
| `none` | global profile with `codeMieProject: null` ("off CodeMie") | no URL, project or integration; no CodeMie call |
| `unowned` | any other global profile of a project-carrying provider (`customProperties.carriesCodeMieProject`: ai-run-sso, bearer-auth, anthropic/moonshot-subscription) | shared (global `workspace`, last setup) project + integration |
| `local` | repo-local profile | local workspace, else global — unchanged; a same-named global `own`/`none` profile supplies identity when the local scope has no project |
| `not-applicable` | litellm, bedrock, ollama | legacy shared trio if the config has one, none on new configs (setup no longer writes it); no Project line, prompt or warning |

Rules:

- `saveProfile()` writes the trio to the saved global profile only. An update that supplies none of the
  three keeps the stored values; one that supplies any replaces the trio; `null` drops URL and integration.
  The global `workspace` identity is never written again and never deleted (legacy fallback).
- For `own`/`none`, `load()` takes identity only from the resolver and ignores `CODEMIE_URL` /
  `CODEMIE_INTEGRATION_*` from the environment; the launcher removes inherited `CODEMIE_PROJECT`,
  `CODEMIE_URL`, `CODEMIE_INTEGRATION_*` and `CODEMIE_SYNC_API_URL` from the child environment.
- An interactive launch of an `unowned` profile asks once (shared project preselected; picking it needs a
  named confirmation; subscription profiles can choose "Keep this profile off CodeMie") and saves the pick
  to that profile. A launch that cannot prompt (`--task`, non-TTY stdin/stdout, `CODEMIE_NO_PROMPTS=1`)
  writes one stderr warning and continues with the shared project. Policy: `src/agents/core/launch-identity.ts`.
- The launcher exports output-only `CODEMIE_PROJECT_BINDING` (the state) next to `CODEMIE_PROFILE_NAME`;
  banner, warning and evidence read it and never re-resolve. It is never an input to `load()`.
- The project list at launch is fetched only from the host the credentials were issued for
  (`resolveProjectListAuth()` in `codemie-auth-helpers.ts`).
- Migration `010-clear-cloned-profile-identity` clears trios equal to the shared trio only when the
  reverted #701 migration (`008-isolate-global-profile-identity`) is in the ledger or the ledger was unparsable.
- The standalone Claude statusline mirrors the URL rule inline (`sessionCodeMieUrl()`), covered by a contract test.

```bash
codemie-claude                      # repo's local profile: repo's CodeMie URL and project
codemie-claude --profile mtlx-csd   # global profile: its own CodeMie URL and project
```

### Which CodeMie URL is used

Two URLs can point at the CodeMie platform, and they have different jobs:

| URL | Field | Used for |
|---|---|---|
| Profile URL (P) | profile `baseUrl` | Direct platform interaction: stored-credential lookup, `codemie profile login/logout/refresh`, model lists, health/doctor |
| Workspace URL (W) | resolved `codeMieUrl` (profile's own, else `workspace.codeMieUrl`) | Analytics/metrics sync (`syncCodeMieUrl`, `CODEMIE_SYNC_API_URL`) and the fallback when a lookup under P finds nothing |

For `ai-run-sso` and `bearer-auth` profiles, P is tried first and W second (a same-origin P and W is looked up once).
Subscription providers (`anthropic-subscription`, `moonshot-subscription`) use W only, because their `baseUrl` is a vendor endpoint, not CodeMie.
The resolver lives in `src/providers/core/codemie-auth-helpers.ts` (`getPlatformUrl`, `getPlatformUrlCandidates`); stored credentials are read through `resolveSSOAuth` / `resolveSSOAuthForUrl` from `src/providers/plugins/sso/auth`, which return a typed `SSOAuth`; agent-side code resolves from `CODEMIE_PROFILE_CONFIG` because `CODEMIE_BASE_URL` is rewritten to the local proxy before the agent starts.

### CI/CD overrides

```bash
export CODEMIE_PROVIDER=bedrock
export CODEMIE_MODEL=claude-3-5-sonnet
```

Environment variables override both global and local config for the fields `ConfigLoader.loadFromEnv` reads (`CODEMIE_PROVIDER`, `CODEMIE_BASE_URL`, `CODEMIE_API_KEY`, `CODEMIE_MODEL`, `CODEMIE_TIMEOUT`, `CODEMIE_DEBUG`, `CODEMIE_ALLOWED_DIRS`, `CODEMIE_IGNORE_PATTERNS`, `CODEMIE_URL`, `CODEMIE_AUTH_METHOD`, integration id/alias). No local config file is needed in CI.

`CODEMIE_PROJECT` is not one of them: `loadFromEnv` never reads it, so it does not override `codeMieProject` from config. It is only passed through to the agent's child environment (and from there to the `X-CodeMie-Project` header and session records) when the profile resolves no `codeMieProject` and is not `own`/`none`; an `own` or `none` profile never inherits it. Native Claude Code and Copilot CLI hooks follow the same rule, and every managed launcher plus those hooks read config from the nearest `.codemie` up from the working directory, bounded by the Git worktree root (inclusive; a `.git` directory or file marker, detected but not validated). If the marker cannot be read the boundary is unknown and the lookup stays at the working directory. A `.codemie` above the repo root is ignored, and outside a Git worktree only the working directory's own `.codemie` counts, so a config planted in a parent or shared directory is never picked up. `.env` and the agent itself stay in the cwd. An ancestor `.codemie` that is the global config file is never treated as a local override. A native hook is classified by `CODEMIE_SESSION_ID`: a session started from inside a `codemie-*` session inherits it and counts as managed, so the exported/shell project stays authoritative there (Copilot CLI native hooks already skip such sessions for the same reason). A configured project is returned before any of this. Only the shell fallback is gated under configured-wins: it applies only when the profile identity is confirmed as `local`, `unowned` or `not-applicable`, so a failed lookup, an unrecognized state or an existing local/global config file that is not a readable JSON object withholds it (the check is readability, not full schema validation; a non-v2 config fails earlier in the loader). Copilot CLI hooks start the config and `.env` lookup at the hook cwd even when `CLAUDE_PROJECT_DIR` is inherited.

---

## Best Practices

| Do | Avoid |
|---|---|
| Override only the fields that differ from global | Duplicating global fields in local config |
| Commit `.codemie/codemie-cli.config.json` for team project/integration settings | Committing `.codemie/credentials.json` |
| Gitignore `.codemie/credentials.json` and `.codemie/cache/` | Storing tokens in the config file |
| Use env vars for CI/CD overrides | Hardcoding CI values in local config |
| Keep `activeProfile` consistent across global and local (usually `"default"`) | Mismatched profile names causing missed merges |

---

## CLI Commands

```bash
codemie setup                          # Interactive setup (choose global or local)
codemie profile                        # List all profiles (local + global)
codemie profile status --show-sources  # Show each field with its source
codemie profile switch <name>          # Switch active profile
codemie profile delete <name>          # Delete a profile
```

---

## Claude Code ANTHROPIC_BASE_URL Override

Claude Code reads `~/.claude/settings.json` at startup. If that file contains an
`ANTHROPIC_BASE_URL` key under the `env` block, Claude Code uses it instead of any
environment variable.

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "https://your-proxy.example.com"
  }
}
```

`codemie-code` detects this at startup and prints a visible warning showing:
- **Profile URL** — the URL the active profile tried to inject
- **Active URL** — the settings.json URL that will actually be used

**Precedence chain (highest wins):**
`~/.claude/settings.json` > `env.ANTHROPIC_BASE_URL` (codemie-code profile)

To avoid silent overrides: remove `ANTHROPIC_BASE_URL` from `~/.claude/settings.json`.

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Local config ignored | Wrong directory or JSON syntax error | Verify path is `.codemie/codemie-cli.config.json` at repo root; run `cat .codemie/codemie-cli.config.json \| jq .` |
| Field not overriding | Env var or CLI arg takes precedence | Check `env \| grep CODEMIE_`; use `--show-sources` |
| Profile fields missing | Profile name mismatch between global and local | Confirm `activeProfile` value matches a profile key in both files |
| "CODEMIE_* is required" error | No global config and local config incomplete | Run `codemie setup` globally, or add all required fields to local config |

---

## Related Guides

- [Development Practices](.ai-run/guides/development/development-practices.md) — config loading patterns
- [Security Practices](.ai-run/guides/security/security-practices.md) — credential management
- [Project adapters and MR/ticket integration](.ai-run/guides/project.md) — ticket adapter, MR adapter
