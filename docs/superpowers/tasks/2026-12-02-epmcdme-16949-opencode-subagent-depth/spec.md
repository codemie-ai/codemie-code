# Spec: OpenCode launches with experimental.subagent_depth >= 2 (EPMCDME-16949)

## Problem

The SDLC Factory plugin needs `experimental.subagent_depth >= 2`, and OpenCode 2 plugins cannot change runtime config (related: EPMCDME-13667, EPMCDME-15657). CodeMie CLI must therefore supply it before launch for `codemie-opencode`, `opencode-acp` (inherits `OpenCodePlugin.beforeRun`) and built-in `codemie-code`, without discarding the user's own `experimental` options.

Today (technical-analysis.md section 2): both `beforeRun` implementations (`opencode.plugin.ts` ~L313-487, `codemie-code.plugin.ts` ~L255-385) emit no `experimental` key, return early without `CODEMIE_BASE_URL`, overwrite any user `OPENCODE_CONFIG_CONTENT` / `OPENCODE_CONFIG`, and above `MAX_ENV_SIZE` (32 KB, `temp-config.ts:8`) pass only `OPENCODE_CONFIG` (temp file, written with `writeFileSync` and no explicit mode, `temp-config.ts:46`). No code reads user OpenCode config files.

## Gate 0: verify OpenCode 2.2.5 layering (before implementation)

How OpenCode 2.2.5 combines config layers is external to this repo and unverified (technical-analysis.md sections 2 "Statements Checked" and 6). Before any code, read the 2.2.5 config module or run two layered fixtures and record: (a) layer order, (b) whether a higher layer's `experimental` replaces or deep-merges a lower one. The resolver has one ordered layer list and one `mode` constant (`replace` | `merge`) so the outcome is a one-line change:

- `replace`: the highest-ranked block containing `experimental` wins whole; no union (as the ticket states).
- `merge`: only the effective depth is resolved, from the highest-ranked layer that sets a valid-or-invalid `subagent_depth`; the inline block carries that depth plus the highest-ranked block's other options, and OpenCode merges the rest itself.

The fixtures become the tests for AC 7 and 8. Working assumption until verified, lowest to highest: (1) global `~/.config/opencode/opencode.json[c]` plus `OPENCODE_CONFIG_DIR` contents; (2) `OPENCODE_CONFIG` file; (3) project `opencode.json[c]` in launch dir or ancestors, nearer ancestor higher; (4) `.opencode` directories; (5) inline `OPENCODE_CONFIG_CONTENT`. Placement of `OPENCODE_CONFIG_DIR` is the least certain point.

## Behavior

1. **Owner module.** One module owns the two-channel contract: resolving the effective `experimental`, merging, the inline/temp-file split, and a reader that returns the combined effective config. Both plugin sites and `print-config.ts` use it; no other code builds or parses these channels.
2. **Resolve.** The resolver reads the user's config sources (JSONC via existing `jsonc-parser`) per Gate 0. Reads: `stat` first, regular files only, a size cap (oversized = absent, with a notice). Files are only read, never written.
3. **Normalize depth.** Valid depth = non-negative whole number. Depth >= 2 is kept. Depth < 2, missing, or invalid (-1, "two", 1.5, a `{env:}` placeholder string) becomes 2.
4. **Supply inline, always.** The resulting `experimental` block (other options preserved) goes in `OPENCODE_CONFIG_CONTENT` for all three agents, including without a valid `CODEMIE_BASE_URL` (the depth step runs before those early returns) and when generated config goes to a temp file.
5. **User inline config stays inline.** A user-exported `OPENCODE_CONFIG_CONTENT` is the base. Without a temp file, CodeMie's generated keys are merged into it (CodeMie keys win on conflict; `plugin` arrays concatenated and deduplicated). With a temp file, the user's non-`experimental` inline keys stay inline (so their overrides keep top rank and their secrets never reach the file), and only CodeMie-generated bulk goes to the file; on a key conflict the user's inline value therefore wins in this case. The size threshold is computed after merging.
6. **Temp file permissions.** The temp file is created with mode 0600 (applies to `temp-config.ts` for every caller).
7. **Idempotence.** Re-reading CodeMie's own generated content as user config (nested launch) yields the same result: `plugin` entries are deduplicated by identity (the hooks plugin loads once) and a second pass changes nothing.
8. **Notices.** Written to stderr (`console.error`, as `AgentCLI.ts` does for user-facing warnings), never stdout; through `logger` only when silent mode is on. They are safe for ACP stdio and `--dry-run` JSON. Content: depth raised from a valid value below 2 (source value, 2, user files unchanged); one line per malformed or oversized file with path, error code and offset only, control characters stripped; no raw config values.
9. **Built-in `codemie-code`** carries the setting in its config although the whitelabel build may ignore it.
10. **`print-config.ts`** uses the owner module's reader: it shows the file overlaid by inline, keeps its no-base-URL error, and parses the same channels the plugins write.

## Design notes

- `buildOpenCodeConfig` is not restructured (non-goal); the owner module wraps its output.
- Do not log raw config values beyond depth and paths; use `sanitizeLogArgs`. Check that dry-run output redaction covers arbitrary user inline keys now that they pass through it.
- Update `.ai-run/guides/integration/external-integrations.md` (Config Injection, stale line refs) and `docs/AGENTS.md` ~L416/449.

## Acceptance criteria

Carry AC 1-10 of EPMCDME-16949 unchanged, plus 11-14 from review:

1. No configured depth: depth 2 supplied for all three agents (built-in carries it too).
2. No `CODEMIE_BASE_URL`: depth 2 still supplied; user inline config merged, not replaced.
3. Other options in the effective `experimental` block remain.
4. Valid depth > 2 retained; valid depth < 2 raised to 2 with one-line pre-start notice; user files unchanged.
5. Malformed config: no crash, treated as absent, reported before start, depth 2 supplied.
6. Temp-file channel (including project config with its own `experimental`): merged `experimental` also inline.
7. Layer precedence as pinned by Gate 0 fixtures across global (incl. `OPENCODE_CONFIG_DIR`), `OPENCODE_CONFIG`, project (launch dir and ancestors), `.opencode`, user inline.
8. Global depth 5 plus a higher-ranked project `experimental` block without depth: the depth Gate 0 shows OpenCode would itself apply (5 under `merge`, 2 under `replace`), never silently lower than OpenCode's own effective value.
9. Non-whole/negative/non-number/placeholder depth counts as unset: 2.
10. Automated tests (Vitest, explicitly requested) cover: three launch paths, no-base-URL, precedence, JSONC (comments, trailing commas), malformed and oversized files, notices, 32 KB inline/temp-file threshold, `print-config` combined view.
11. Notices appear only on stderr; stdout is unchanged for ACP and `--dry-run` JSON stays valid (tested).
12. Temp file mode is 0600; user inline non-`experimental` keys never appear in it; split is computed after merge (tested).
13. Nested launch idempotence: second pass gives identical config, hooks plugin listed once.
14. User inline overrides keep inline rank on the temp-file path.

## Decisions

- Verify OpenCode layering as a gate before implementation over shipping the unverified assumption.
- Resolver `mode` (`replace` | `merge`) and layer list in one place, set by Gate 0, over hardcoding either behavior.
- Depth below 2 or invalid raised to 2 over only `=== undefined`/`< 2` handling, so AC 9 and the Jira comment both hold.
- Depth step placed before the no-base-URL early returns over inside the post-base-URL tail.
- Inline `experimental` always emitted, even with temp file, over relying on the file channel.
- User inline stays inline on the temp-file path over merging it into the file.
- On the temp-file path the user's inline value wins conflicts over CodeMie keys winning.
- Temp file mode 0600 over the default mode.
- Notices to stderr (logger only when silent) over stdout or logger alone.
- One owner module for split, merge and reader, used by both plugins and `print-config.ts`, over each plugin keeping its own tail.
- Plugin entries deduplicated for nested-launch idempotence over a generated-content marker.
- `print-config.ts` shows file overlaid by inline over inline-only.

## Non-goals

- OpenCode 1.x CLI changes.
- SDLC Factory plugin changes.
- Editing or writing any user config file.
- System-level / macOS managed-preferences config.
- Resolving OpenCode `{env:}` / `{file:}` placeholders.
- Launches outside CodeMie CLI.
- Clearing/refactoring the built-in agent's separate config builder (`buildOpenCodeConfig`); follow-up owned by the EPMCDME-16949 implementer, to be filed as a ticket at merge.

## Open risks

- OpenCode 2.2.5 layering unverified until Gate 0 runs; AC 7-8 depend on it.
- Built-in `codemie-code` whitelabel build ignores depth today; claim is from the ticket, unverified.
- On the temp-file path a user's own `OPENCODE_CONFIG` is still replaced by CodeMie's temp file (existing behavior); only its `experimental` is carried inline.
- On the temp-file path a user inline key that conflicts with a CodeMie key overrides it.
