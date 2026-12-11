# Technical Research — OTLP Model Name Fallback (codemie-code)

**Task**: ai-usage spend attribution model-reporting otlp model-name fallback
**Generated**: 2026-12-10T00:00:00Z
**Research path**: filesystem (sliced from parent analysis for codemie-code component)

---

## 1. Original Context

JIRA EPMCDME-18309 / Child: `spend-reconciliation-otlp-model-name`

Fix the model name resolution fallback in codemie-code so that sessions without an `x-litellm-model-name` header resolve to a canonical, priceable model name rather than a date-tagged variant (e.g. `claude-sonnet-5-20261022`) that control-plane cannot price. Depends on sibling story `spend-reconciliation-attribution-fixes`.

---

## 2. Codebase Findings

### Existing Implementations

**OTLP model name resolution**

- **`src/utils/bedrock-pricing.mjs::parseBackendModelName`** (line 38): extracts `message['x-litellm-model-name']`. This is the model key used by both the OTLP pipeline and usage-readers.ts. When the LiteLLM header is absent, the caller falls back to `message.model`.
- **`codemie-code/src/providers/plugins/sso/proxy/plugins/routing-header-injector.plugin.ts`**: copies `x-litellm-model-name` and routing headers onto the API response body. Used by both OTLP and usage-readers pipelines. If this plugin is not in the path (direct Anthropic API access without the CodeMie proxy), the header is never injected.
- **`usage-request.ts:105`**: `model = parseBackendModelName(message) ?? modelRaw`. For sessions NOT routed through LiteLLM, `x-litellm-model-name` is absent and `model = message.model` = what Anthropic returned, typically a date-tagged variant (e.g. `claude-sonnet-5-20261022`).

**Downstream contract produced for control-plane**

The `model` field written into OTLP events is consumed by control-plane's `codemie_otlp.py::_feed` → `pricing.py::price_sessions` → catalog lookup. If `model` is `claude-sonnet-5-20261022` and control-plane's `model_prices.defaults.yaml` has no alias for it, the session is unpriced. The fix in this slice (suffix-stripping normalization) produces `claude-sonnet-5`, which is in control-plane's baseline catalog.

---

### Decisions Already in the Code

- **Model name set in OTLP pipeline** (`usage-request.ts:105`): `model = parseBackendModelName(message) ?? modelRaw`. Fallback to `modelRaw` already exists but `modelRaw` may also be a date-tagged variant when `x-litellm-model-name` is absent.
- **D5 (from parent story)**: fix approach is suffix-stripping normalization — strip the date suffix from versioned Anthropic model ids (e.g. `claude-sonnet-5-20261022` → `claude-sonnet-5`), closing the category for all future Anthropic dated releases.

---

### Task Statements Checked Against the Code

- **Date-tagged model name from direct API**: confirmed — `usage-request.ts:105` falls back to `message.model` when `x-litellm-model-name` is absent; Anthropic returns `claude-sonnet-5-20261022`; no alias exists in control-plane's defaults.yaml for versioned names (confirmed by parent analysis).
- **`routing-header-injector.plugin.ts` propagates the header**: confirmed for proxied sessions; absent for direct-API sessions by design.

---

### Consumers of Changed Contracts

- **`codemie_otlp.py::_feed`** (control-plane): reads the `model` field from OTLP events. A canonical model name from this fix allows the control-plane pricing catalog to price sessions that previously arrived as unaliased date-tagged variants.
- **`usage-request.ts`** callers: any pipeline that reads OTLP `agent.usage.request` events is a consumer of the resolved `model` field.

---

### Architecture and Layers Affected

- **codemie-code proxy plugin layer**: `routing-header-injector.plugin.ts` (read-only reference — no change needed), `bedrock-pricing.mjs::parseBackendModelName` (fix location), `usage-request.ts` (fix location).

---

## 4. Testing Landscape

### Existing Coverage

- Tests for `parseBackendModelName` and `usage-request.ts` model resolution exist in codemie-code's test suite but do not cover the date-tagged suffix-stripping scenario.
- `routing-header-injector.plugin.ts` has integration-level tests for header propagation on proxied responses.

### Coverage Gaps

- No test for suffix-stripping normalization: `claude-sonnet-5-20261022` → `claude-sonnet-5`.
- No test verifying that `x-litellm-model-name` present → header value used unchanged (non-regression).
- No test for `routing-header-injector.plugin.ts` correctly propagating `x-litellm-model-name` on a proxied response (verify header injection end-to-end).

---

## 6. Risk Indicators

- **Date-tagged model names with no alias**: confirmed mechanism causing unpriced sessions when LiteLLM proxy not in path. Suffix-stripping is targeted and low-risk.
- **Non-regression for proxied sessions**: suffix-stripping must not affect sessions where `x-litellm-model-name` is present (the header path is unaffected by the fallback change).
- **Future Anthropic release naming**: normalization pattern must be robust to new Anthropic dated variants (e.g. `claude-opus-5-20270101`); the stripping regex should be generic.

---

## 7. Summary for Complexity Assessment

Targeted fix in codemie-code's OTLP model name fallback: implement suffix-stripping normalization in `bedrock-pricing.mjs::parseBackendModelName` (or its caller in `usage-request.ts`) so that date-tagged Anthropic model ids resolve to their canonical base name before being written to OTLP events. Files touched: `bedrock-pricing.mjs` or `usage-request.ts` (fix), plus 2–3 new test cases. Small change surface; depends on sibling story `spend-reconciliation-attribution-fixes` having confirmed that date-tagged model names are a contributing mechanism.
