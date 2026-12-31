# EPMCDME-16953 AC5: OpenCode subagent depth investigation

Run on 2026-12-14 on macOS arm64, in a sandbox (`HOME` and every `XDG_*` variable pointed at a fresh temp directory, one directory per binary so the two databases do not clash). The method is `opencode debug config`, which prints the resolved configuration. It shows what the config layer does with each input. It does not show whether the runtime then enforces the depth, and nothing here exercised a model run. Statements about enforcement are marked unverified.

## Builds tested

| Build | Version | Source |
|---|---|---|
| OpenCode (npm `opencode-ai`, `/opt/homebrew/bin/opencode`) | 1.19.6 (`opencode --version`) | installed on this machine; satisfies the ">= 1.18.2" requirement |
| CodeMie whitelabel (`@codemieai/codemie-opencode-darwin-arm64`, the `codemie-code` binary) | 0.0.47 (`--version`); the ticket reports its OpenCode base as 1.2.10, not checked here (no source in this repo, and the binary does not print its base version) | `node_modules` of this checkout |

No OpenCode 2.x binary was run.

## Findings, OpenCode 1.19.6

1. **Runtime depth key.** The resolved key is top-level `subagent_depth`. An input of `experimental.subagent_depth: N` is moved to top-level `subagent_depth: N` and `experimental` comes out as `{}`. A top-level `subagent_depth` is accepted as given.
2. **Precedence.** The inline layer (`OPENCODE_CONFIG_CONTENT`) outranks the `OPENCODE_CONFIG` file layer, for either spelling:
   - inline `experimental.subagent_depth: 2` with a file top-level `subagent_depth: 5` resolves to 2;
   - inline `experimental.subagent_depth: 2` with a file `experimental.subagent_depth: 7` resolves to 2;
   - inline `experimental.subagent_depth: 3` with a file `experimental.subagent_depth: 7` resolves to 3;
   - a file top-level `subagent_depth: 5` alone resolves to 5.
   Within one layer, a top-level value beats the `experimental` spelling: inline `{"subagent_depth":5,"experimental":{"subagent_depth":2}}` resolves to 5.
3. **Values below 2.** 0 and 1 are accepted and kept as written (0 and 1). No rejection, clamp or warning at the config layer. What the runtime does with a depth of 0 or 1 is unverified.
4. **CLI-sent `experimental.subagent_depth`.** Honoured as the depth, and it replaces whatever lower layers set. This reproduces the AC6 finding in `ac6-requester-comment.md`: a user's top-level `subagent_depth: 5` in an `OPENCODE_CONFIG` file is overridden to the 2 that `applyOpenCodeSessionConfig` writes inline.
5. **A non-numeric value.** `experimental.subagent_depth: "x"` is dropped from the resolved config (no depth key appears, no error).
6. **SDLC Factory plugin raise.** Not testable here; the plugin is not in this repo and its mechanism is unknown. What the config layer shows: a raise delivered through any layer below the inline one (file, project, global) is lowered to 2 by the CLI-sent value, so such a raise is defeated, not just the user's own value. A raise delivered through the inline layer itself would depend on how the plugin writes it and is unverified. This is the evidence for the requester's decision (AC6), nothing more.
7. **The assignee's repro version.** Not recorded in the ticket thread available to this run: unverified. The observed behaviour on 1.19.6 matches the repro described in the spec (effective depth 2 despite a user 5).

## Findings, whitelabel 0.0.47

1. A top-level `subagent_depth` is rejected: `Configuration is invalid at OPENCODE_CONFIG_CONTENT ... Unrecognized key: "subagent_depth"`. This holds for `{"subagent_depth":5}` alone and next to `experimental.subagent_depth`.
2. `experimental.subagent_depth: 2` is accepted and then ignored: the resolved `experimental` block is `{}`.
3. So the build has no depth key, and CLI config cannot give it a working depth. This is consistent with the AC7 statement in `docs/AGENTS.md`. The reported 1.2.10 base was not independently confirmed.

## What this means for the story

- AC6 (reopen with requester): the override is real on 1.19.6 and confirmed on the resolved config. Requester options 1 to 3 in the spec still stand; none is chosen here and no output changed.
- No 1.x-specific depth setting was added. If the requester chooses option 2 or 3, that is a separate ticket.
- Still unverified: runtime enforcement of the depth on any build, behaviour on OpenCode 2.x, the plugin's delivery mechanism, the repro version.

## AC6 resolution (2026-12-22)

Option 3 chosen, in this branch, without a separate sub-bug: `resolveExperimental` (`opencode-user-config.ts`) also reads a top-level `subagent_depth` and sends it as `experimental.subagent_depth` when it is higher than the resolved depth, so a user's own top-level depth is never lowered. Effect: on 1.19.6 a user's 5 now stays 5; on 2.x the top-level key is ignored by OpenCode, so the user's value is simply honoured under `experimental`; whitelabel is unchanged.

Open discrepancy: a later re-check on OpenCode 1.18.2 found the CLI-sent key dropped and the user's 5 kept, while this run on 1.19.6 found it overriding. The behaviour probably changed between the two versions; not verified. The fix is correct either way.

Verified after the fix on OpenCode 1.19.6 (sandboxed HOME/XDG, `opencode debug config`): user file `{"subagent_depth":5}` via `OPENCODE_CONFIG` plus the helper's inline output `{"experimental":{"subagent_depth":5}}` resolves to `subagent_depth: 5` (before the fix: 2). The inline `{"experimental":{"subagent_depth":2}}` still resolves to 2, as expected when the user set nothing higher. Verified on OpenCode 2.6.7 as well (one fresh sandbox per case, `opencode debug config`, which lists the config sources; own service port so no running OpenCode service was touched): a user file with top-level `subagent_depth: 5` contributes no depth (the key is ignored, only `$schema` remains); the pre-fix CLI inline `experimental.subagent_depth: 2` is the only depth source (2); the post-fix inline `experimental.subagent_depth: 5` gives 5. So on 2.x the fix honours the user's 5 where it was 2 before. The effective merged value is inferred from the listed sources, not printed by the command.
