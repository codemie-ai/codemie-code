# Remote Control and /mobile Docs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans. Steps use checkbox syntax.

**Goal:** Document Claude Code Remote Control and `/mobile` behaviour in CodeMie (EPMCDME-16961, GitHub #237).

**Architecture:** One full subsection in `docs/AGENTS.md` holds all facts. README and AUTHENTICATION.md get one pointer each, linking to `docs/AGENTS.md#remote-control-and-mobile`. No new files, no index entries.

**Tech Stack:** Markdown only. Commit per task using the repository's existing convention (only if the user asks for git operations).

## Acceptance criteria

- `docs/AGENTS.md` has `### Remote Control and /mobile` at the end of `## Claude Code`, before `## Claude Code ACP` (anchor `#remote-control-and-mobile`).
- It says `--remote-control`, `/remote-control` and `/rc` are supported ONLY with the `anthropic-subscription` provider, and not supported with ai-run-sso, jwt/bearer-auth, litellm, bedrock, ollama, moonshot-subscription, or any profile setting ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY / a non-api.anthropic.com ANTHROPIC_BASE_URL.
- It explains why (claude.ai login required; gateway profiles inject a proxy token and local proxy base URL; Claude Code refuses with "You must be logged in to use Remote Control"; anthropic-subscription removes those variables) and links https://code.claude.com/docs/en/remote-control.
- It gives the usage steps: `claude auth login`, `codemie setup` -> Anthropic Subscription, `codemie-claude --profile <name> --remote-control "session-name"` or `/remote-control`, then the Code section of the Claude mobile/web app (same account); an unnamed session appears after the first message.
- It words `/mobile` as observed (single manual test, Claude Code 2.1.325, Android + Claude Pro): shows a QR code to install the app and a hint to run /rc; does not pair a session by itself.
- It has one short sentence that the UserPromptSubmit analytics hook still runs (its notices can also show on the phone).
- It states the "not supported" firmly with no roadmap promises, notes the rejection was shown at Claude Code CLI level with the same env vars rather than a full manual SSO session, and suggests native `claude` outside CodeMie for sessions to pair with a phone.
- README.md has a one-line pointer near the Providers table; `docs/AUTHENTICATION.md` has one short note under `## Authentication Methods` (option A). Neither repeats the facts.
- No code, tests, new doc files, index entries or git tasks.

Negative-constraints: honored. "No tests" and "no git ops" mean no test or commit task (none exist). "No new doc files / no new index entry" and "do not duplicate facts" mean Tasks 2 and 3 are pointers only. "Do not invent roadmap commitments" is covered in Task 1's wording. "Not a guarantee" for `/mobile` is covered in Task 1's wording.

---

### Task 1: Remote Control section in docs/AGENTS.md

**Files:**
- Modify: `docs/AGENTS.md` (insert after the end of `## Claude Code`, ~line 60, before `## Claude Code ACP`, ~line 62)

Test-first: no — docs-only, no tests requested

- [ ] Insert `### Remote Control and /mobile` following the file's style (bold labels, bash fences with trailing `#` comments, no table). Cover, in this order, each as a bold label:
  - **Support:** supported only with the `anthropic-subscription` provider (Anthropic Subscription, native Claude Code login via a claude.ai subscription such as Pro/Max). Bullet list of unsupported cases from the acceptance criteria.
  - **Why:** the reasons and the link from the acceptance criteria.
  - **Usage:** a bash block with `claude auth login`, `codemie setup`, `codemie-claude --profile <name> --remote-control "session-name"`, each with a trailing `#` comment, then one sentence on `/remote-control` and the app steps.
  - **`/mobile`:** observed behaviour, worded as in the criteria.
  - **Notes:** the analytics hook sentence; the CLI-level-only SSO verification caveat; the native `claude` alternative.
- [ ] Check that the heading level is `###` and the `## Claude Code ACP` heading is intact after the insert.

### Task 2: Pointer in README.md

**Files:**
- Modify: `README.md:404-407` (Providers table row for Anthropic Subscription, or the sentence after the table)

Test-first: no — docs-only, no tests requested

- [ ] Add one line after the Providers table, next to the "See [Authentication]..." sentence: Claude Code Remote Control works only with the Anthropic Subscription provider, see [Remote Control and /mobile](docs/AGENTS.md#remote-control-and-mobile). Do not edit the table row and do not repeat other facts.

### Task 3: Note in docs/AUTHENTICATION.md

**Files:**
- Modify: `docs/AUTHENTICATION.md` (under `## Authentication Methods`, line ~3, option A)

Test-first: no — docs-only, no tests requested

- [ ] Add one short note under option A: Claude Code Remote Control (`--remote-control`, `/rc`) is available only with the Anthropic Subscription provider, linking to `AGENTS.md#remote-control-and-mobile` with a path relative to `docs/` (`./AGENTS.md#remote-control-and-mobile`). Add no new section.
