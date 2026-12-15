# Technical Research

**Task**: docs claude anthropic-subscription remote-control (EPMCDME-16961)
**Generated**: 2026-12-02
**Research path**: filesystem

## 1. Original Context

Document that CodeMie supports Claude Code `--remote-control` ONLY with the `anthropic-subscription` provider, and not with ai-run-sso, jwt, litellm, bedrock, ollama, moonshot-subscription. Include how to start a session and why other providers fail. Also cover `/mobile` (shows QR to install the app only; run `/rc` to pair). Source facts supplied by the requester (manual test, Claude Code docs).

## 2. Codebase Findings

### Target files and anchors
- `docs/AGENTS.md`, `## Claude Code` at line 41 (ends line 60). Insert a new `### Remote Control and /mobile` subsection before `## Claude Code ACP` (line 62). Anchor: `docs/AGENTS.md#remote-control-and-mobile`.
- `README.md`: provider table row line 404 (`| Anthropic Subscription | native Claude Code login | Bring your own Claude subscription |`). Optionally add a pointer sentence after line 407 ("See [Authentication]... for setup details.").
- `docs/AUTHENTICATION.md`: option A, a one-line note under `## Authentication Methods` (line 3). The file has no Anthropic Subscription content today.
- README `## Documentation` index (line 884) already lists AGENTS.md; no new index entry needed.

### Doc style
English. Agent sections are `##`, subsections `###`. Bold labels (`**Usage:**`), bash fenced blocks with trailing `#` comments. Provider names in tables: "Anthropic Subscription"; profile id `anthropic-subscription`.
No markdownlint, link-check or docs validation in package.json or .github/workflows. `.ai-run/guides/quality-gates.md:35` skips gates for pure docs.

## 3. Decisions Already in the Code

- `src/providers/plugins/anthropic-subscription/anthropic-subscription.template.ts:52-54`: `beforeRun` deletes ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL, so claude uses its stored claude.ai login (also deletes default model vars at 64-66).
- `src/agents/core/AgentCLI.ts:111`: `.allowUnknownOption()` passes unknown flags through (comment at line 738).
- `src/agents/plugins/claude/claude.plugin.ts:196-197`: envMapping baseUrl -> ANTHROPIC_BASE_URL, apiKey -> ANTHROPIC_AUTH_TOKEN for other profiles.

## 4. Task Statements Checked Against the Code

- Flag forwarded unchanged: CONFIRMED (AgentCLI.ts:111; flagMappings in claude.plugin.ts:221 checked for --task/--resume only, not read in full).
- Non-subscription profiles set ANTHROPIC_AUTH_TOKEN and ANTHROPIC_BASE_URL: CONFIRMED for the mapping (claude.plugin.ts:196-197); the proxy URL value was not traced.
- Error message "You must be logged in...": UNCONFIRMED here (Claude Code binary behaviour, outside repo).
- anthropic-subscription deletes the three vars: CONFIRMED.
- Manual test results, /mobile behaviour, analytics hook firing, Claude Code docs requirements: UNCONFIRMED (external; report file and URL not read).
- SSO "rejection" code-level: consistent with the above, not independently run.

## 5. Risk Indicators

- Claude section has no provider-compatibility content; new text is first of its kind.
- README and AGENTS.md can drift; keep README a pointer.
- AUTHENTICATION.md lacks Anthropic Subscription; adding a full section expands scope.
- /mobile behaviour rests on a single macOS test (Claude Code 2.1.325); word as observed.
- SSO and other providers were not manually tested.

## 6. Summary

Docs-only, 1-3 markdown files, low complexity, no tests or config.

## 7. External References

None read; the manual-test report and Claude Code docs URL were supplied as inputs.
