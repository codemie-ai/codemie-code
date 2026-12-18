# EPMCDME-19112 Free-text object keys in prompt reduction: Implementation Plan

> Commit per task using the repository's existing convention. Do not commit unless the caller's flow does.

**Goal:** object keys under kept containers (and top-level record keys) go through the same identifier rule as values, so free text used as a key is replaced instead of sent.

## Acceptance criteria

- `skills: {"review the SECRET contract": 1}` reduces to `skills: {"REDACTED:SKILLS": 1}`; the secret text appears nowhere in the output.
- The same holds for free-text keys in `tools`, `agents`, Copilot `tools`, and the top-level keys of model-written `tool_parameters` JSON.
- Keys matching `NESTED_IDENTIFIER_RE` (`codemie:msgraph`, `tech-lead`, `plugin/name`, `Bash`, model ids) are unchanged (AC4).
- Several rejected keys that map to one placeholder key never lose a count: numbers are summed.
- A real key is never silently overwritten by a placeholder key, or the reverse.
- `npm run lint`, `npm run typecheck` and `npm run build` pass.

## Assumptions (decided by the caller)

1. Identifier rule kept: a key matching `NESTED_IDENTIFIER_RE` is verbatim; any other key becomes `placeholder(<parent field>)` (top level: `placeholder('key')`).
2. Collision rule, one place in code: same output key twice -> both numbers: sum; both plain objects: merge recursively by this rule; otherwise the later reduced value wins.
3. Values still go through `reduceNested` with the original (unreduced) key as context, so placeholder names and nested keep-list lookups do not change.
4. A skill name containing a space is indistinguishable from free text and is replaced; this is stated in the docs.
5. Top-level `reduceRecord` keys are normally the event's own schema keys (all identifier-like, so unaffected), but the OTLP `tool_parameters` route (`otlp-json-reduction.ts:50`) feeds model-written JSON keys into it. So the top-level copy is covered too, with the same helper. The task 1 read-through must confirm every key in `HOOK_EVENT_KEEP_LIST`, `METRICS_KEEP_LIST`, `REPORT_SESSION_KEEP_LIST` and `OTLP_ATTRIBUTE_KEEP_LIST` matches the regex.
6. Tests: repo policy (AGENTS.md) allows tests only on explicit user request, and none was made. Every task is `Test-first: no`; the plan has no test-writing and no test-run steps. Validation is lint + typecheck + build (`.ai-run/guides/quality-gates.md`) plus a read-through of the changed functions, run by the calling flow.
7. Standards: ES modules, `.js` imports, `@/` alias, explicit return types on exports, no `any`, no logging of raw keys or values, at most one short WHY comment.

Negative-constraint pass: "tests only on request" -> no test tasks (all three tasks); "skill names unchanged (AC4)" -> task 1 keeps identifier keys verbatim; "no data loss of counts" -> task 1 collision rule; "no third regex copy" -> task 2; "no refactors beyond the shared helper" -> tasks touch only key handling; "docs: one sentence each" -> task 3.

### Task 1: Shared key-reduction helper in the reducer

**Files:** modify `src/agents/core/analytics-reduction.ts` (`NESTED_IDENTIFIER_RE` at :210, `reduceNested` :233-238, `reduceRecord` :244-258)

Test-first: no — repo policy: tests only on explicit user request

- [ ] Export `NESTED_IDENTIFIER_RE` (explicit `RegExp` type not needed for a const).
- [ ] Add two private functions next to `reduceNested`:

```ts
function reduceKey(key: string, field: string): string {
  return NESTED_IDENTIFIER_RE.test(key) ? key : placeholder(field);
}

// Own-property check: a placeholder or real key must not collide with an inherited name such as "constructor".
function setReducedEntry(out: Record<string, unknown>, key: string, value: unknown): void {
  if (!Object.prototype.hasOwnProperty.call(out, key)) {
    out[key] = value;
    return;
  }
  const prev = out[key];
  if (typeof prev === 'number' && typeof value === 'number') {
    out[key] = prev + value;
  } else if (isPlainObject(prev) && isPlainObject(value)) {
    for (const k of Object.keys(value)) setReducedEntry(prev, k, value[k]);
  } else {
    out[key] = value;
  }
}
```

- [ ] In `reduceNested` (:235-236) replace the assignment with `setReducedEntry(out, reduceKey(entryKey, key), reduceNested(entryKey, value[entryKey]))`; the value keeps using the original `entryKey`.
- [ ] In `reduceRecord` (:246-256) compute the output key once with `reduceKey(key, 'key')` and write both the success and the `FAILED` branches through `setReducedEntry`. `reduceValue` and the warn log keep the original `key` (the log line must not print a rejected key: log the reduced key instead).
- [ ] Read-through: confirm no key in the four keep-lists listed in assumption 5 fails the regex, so existing output is unchanged for schema keys.

### Task 2: Reuse the regex in the OTLP JSON route

**Files:** modify `src/providers/plugins/sso/proxy/plugins/otlp-spool/otlp-json-reduction.ts` (import :8, `IDENTIFIER_RE` :32, use :71)

Test-first: no — repo policy: tests only on explicit user request

- [ ] Import `NESTED_IDENTIFIER_RE` from `@/agents/core/analytics-reduction.js` alongside `placeholder`/`reduceRecord`, delete the local `IDENTIFIER_RE` and use the import at :71. The `tool_parameters` keys need no other change: they already go through `reduceRecord`, now key-reducing (task 1).

### Task 3: Docs and comments

**Files:** modify `docs/ARCHITECTURE-OTLP-PLUGIN.md` (~:424-439), `docs/PROXY-AND-ANALYTICS.md` (~:139-141), `src/agents/core/hook-event-keep-list.ts:64-66`, `src/agents/core/analytics-reduction.ts:212-215`

Test-first: no — repo policy: tests only on explicit user request

- [ ] Add one sentence to each of the four places: object keys follow the same rule as values; a key that is not a single identifier-like token becomes the key `REDACTED:<FIELD>` and its count or value is kept (colliding keys are summed); a skill, tool or agent name containing a space is treated as free text and replaced.
- [ ] Keep the doc sentences in the surrounding style; in the code comments extend the existing sentence, do not add new comment blocks.
