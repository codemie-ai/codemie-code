#!/usr/bin/env node
// CodeMie statusline — shows model, project, branch, context, session cost/duration,
// and (when a CodeMie profile is configured) the CLI budget for the authenticated user.
// When the request was routed to a different backend model, the actual model is read from
// the routing headers the proxy injects into the transcript and shown alongside the nominal
// one — see resolveActualModel().
//
// Deployed to ~/.claude/ by `codemie install statusline` (also triggered by the `--status`
// CLI flag, which calls the same installer). Runs standalone — Claude Code invokes it as
// `node <path>` from ~/.claude/settings.json as a detached process after the CLI itself has
// already exited, with no node_modules resolution available. This source file is nonetheless
// normal TypeScript with normal project imports: a bundling build step (esbuild) is planned to
// bundle it into a single self-contained ESM file at build time, which the installer would then
// deploy as one flat artifact with no sibling files or shims — see the statusline-installer.ts
// and scripts/ directory for the current state of that pipeline.
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { exec } from '@/utils/exec.js';
// Bundled directly into the artifact by scripts/bundle-statusline.mjs — the same modules the rest
// of the CLI imports unbundled, so routing headers, Bedrock regional pricing, and credential
// decryption are each resolved in exactly one place, read here and there rather than re-derived.
// credential-crypto.js specifically (not security.js, which also owns it) — security.ts pulls in
// the optional `keytar` native module, which esbuild cannot bundle at all (see that file's own
// header comment); importing security.js here breaks the build outright.
import { parseRoutingHeaders } from '@/utils/routing-headers.mjs';
import { deriveMachineEncryptionKey, decryptWithKey, deriveUrlStorageKey, deriveLegacyUrlStorageKey } from '@/utils/credential-crypto.js';
// Cookie-vs-JWT selection is the SSO plugin's own pure module (keytar-free, so it bundles), shared
// with every other request path instead of a statusline-local copy of the rules.
import { selectRecord, toSSOAuth } from '@/providers/plugins/sso/auth/selection.js';
import type { RecordCandidate } from '@/providers/plugins/sso/auth/selection.js';
// Session cost (transcript pricing, the price file, the cost cache) lives in its own module; it is
// bundled into the same artifact. Re-exported for the callers and tests that import it from here.
import { computeSessionCost } from './statusline-cost.js';
export { computeSessionCost, lookupRate, rateCardFromLiteLlm } from './statusline-cost.js';

const HOME = process.env.CODEMIE_HOME || path.join(os.homedir(), '.codemie');
const CACHE_FILE = path.join(HOME, 'budget-cache.json');
const CONFIG_FILE = path.join(HOME, 'codemie-cli.config.json');
const CREDS_DIR = path.join(HOME, 'credentials');
const CACHE_TTL_MS = 60_000;
const BUDGET_FETCH_TIMEOUT_MS = 2_000; // an unreachable API must not stall every render
const CACHE_SCHEMA = 4; // bump when the cache.value shape or rendered text meaning changes (shared rows now show project spend), to discard stale entries

const ENCRYPTION_KEY = deriveMachineEncryptionKey();

async function readCredsFile(filePath) {
  try {
    return JSON.parse(decryptWithKey(await fs.readFile(filePath, 'utf8'), ENCRYPTION_KEY));
  } catch {
    return null;
  }
}

/**
 * Reads whichever of the current (`deriveUrlStorageKey`) or legacy (`deriveLegacyUrlStorageKey`)
 * storage keys has a file on disk — CredentialStore migrates a credential from the legacy key to
 * the current one on first read but only ever writes through the CLI itself, so a set of
 * credentials this statusline finds only under the legacy key (not yet migrated) must still be
 * readable here. `deriveUrlStorageKey`/`deriveLegacyUrlStorageKey` already return the `sso-`
 * prefixed key CredentialStore uses for SSO cookies; `jwtPrefix` adds the extra `jwt-` layer it
 * uses for JWT tokens (`jwt-sso-<hash>.enc`).
 */
async function readStoredCredsFile(jwtPrefix, codeMieUrl) {
  const current = await readCredsFile(path.join(CREDS_DIR, `${jwtPrefix}${deriveUrlStorageKey(codeMieUrl)}.enc`));
  if (current) return current;
  return readCredsFile(path.join(CREDS_DIR, `${jwtPrefix}${deriveLegacyUrlStorageKey(codeMieUrl)}.enc`));
}

/**
 * Auth headers for the budget request. Reads both credential files (no keychain here) and lets the
 * SSO plugin's selection rules (`selectRecord`) pick between them, the same rules every other
 * CodeMie request path uses. A record that is not an object of the expected shape is skipped, so
 * a corrupt file never throws.
 */
export async function getAuthHeaders(codeMieUrl) {
  const [sso, jwt] = await Promise.all([
    readStoredCredsFile('', codeMieUrl),
    readStoredCredsFile('jwt-', codeMieUrl),
  ]);

  const candidates: RecordCandidate[] = [];
  if (sso && typeof sso === 'object' && sso.cookies && typeof sso.cookies === 'object') {
    candidates.push({ type: 'cookie', record: sso });
  }
  if (jwt && typeof jwt === 'object' && typeof jwt.token === 'string') {
    candidates.push({ type: 'jwt', record: jwt });
  }

  const selected = selectRecord(candidates);
  return selected ? toSSOAuth(selected, codeMieUrl).headers : null;
}

// --- Pure functions (unit-testable, no filesystem/network access) ---

interface BudgetRow {
  project_name: string;
  current_spending: number;
  total: number;
  budget_reset_at: string;
  budget_limit: number;
  is_default?: boolean;
  is_shared_limit?: boolean;
}

export function selectBudgetRow(rows: BudgetRow[], project: string | null | undefined, userEmail: string): BudgetRow | undefined {
  if (!Array.isArray(rows)) return undefined;

  // When a project is selected, show the budget that CodeMie charges against —
  // the project's own CLI allocation, not the user's personal one.
  if (project) {
    const target = `${project.trim().toLowerCase()} (cli)`;
    const projectRow = rows.find(r => r.project_name?.trim().toLowerCase() === target);
    if (projectRow) {
      // A member's fixed override changes this same row (is_shared_limit: false, own limit);
      // it never arrives as a separate `<email> (cli)` row, which is the personal budget.
      return projectRow;
    }
  }

  // No project is selected, or the selected project has no CLI budget — show
  // whatever CodeMie would charge by default. The backend marks this row with
  // is_default: true so we don't have to know the user's email format.
  const defaultRow = rows.find(r => r.is_default === true && r.project_name?.trim().toLowerCase().endsWith(' (cli)'));
  if (defaultRow) return defaultRow;

  // Guard against backend API changes where is_default stops being returned —
  // the email-keyed row is always the personal CLI budget.
  if (userEmail) {
    const emailTarget = `${userEmail.trim().toLowerCase()} (cli)`;
    return rows.find(r => r.project_name?.trim().toLowerCase() === emailTarget);
  }

  return undefined;
}

export function sharedProjectSpend(row): number | null {
  if (row?.is_shared_limit !== true) return null;
  const limit = parseFloat(row.budget_limit);
  const total = parseFloat(row.total);
  if (!Number.isFinite(limit) || limit <= 0 || !Number.isFinite(total)) return null;
  return (limit * total) / 100;
}

export function formatBudgetSegment(row) {
  if (!row) return null;
  // parseFloat handles numbers and numeric strings; null/undefined/''/text give NaN. Spend the
  // backend reports as unavailable must not be shown as $0.00, so no segment. On shared rows
  // current_spending is the member's own spend, so the project spend is derived from total and
  // budget_limit instead.
  const spend = sharedProjectSpend(row) ?? parseFloat(row.current_spending);
  if (Number.isNaN(spend)) return null;
  const pct = Math.round(parseFloat(row.total)) || 0;
  const reset = row.budget_reset_at ? new Date(row.budget_reset_at).toLocaleDateString() : '?';
  return {
    text: `$${spend.toFixed(2)} (${pct}%) resets ${reset}`,
    pct,
  };
}

export function extractBasicInfo(ctx) {
  const cwd = ctx?.workspace?.current_dir ?? ctx?.cwd ?? '';
  return {
    projectName: cwd ? path.basename(cwd) : '',
    cwd,
    transcriptPath: ctx?.transcript_path ?? '',
    modelId: ctx?.model?.id ?? '',
    model: ctx?.model?.display_name ?? '',
    ctxPct: ctx?.context_window?.used_percentage ?? null,
    tokIn: ctx?.context_window?.total_input_tokens ?? null,
    tokOut: ctx?.context_window?.total_output_tokens ?? null,
    cost: ctx?.cost?.total_cost_usd ?? null,
    durationMs: ctx?.cost?.total_duration_ms ?? null,
  };
}

// --- Actual (routed) model resolution ---
//
// Claude Code's own stdin JSON only ever reports the nominal model (`model.id`, the
// alias/tier the session was started with). When the CodeMie proxy's router dispatches a
// turn to a different backend model, that can surface two ways in the transcript's most
// recent assistant turn (transcript_path):
//   1. Routing headers — the proxy's routing-header-injector plugin copies the upstream
//      router's response headers onto the response body (see
//      src/providers/plugins/sso/proxy/plugins/routing-header-injector.plugin.ts), which
//      Claude Code then persists verbatim. Authoritative when present: the proxy tags these
//      explicitly, so they win over the body-model heuristic below.
//   2. The response body's own `model` field — every Anthropic-compatible response reports
//      the model that actually generated it. A router that doesn't emit routing headers (or
//      a deployment where this proxy isn't involved at all) still shows the truth here, so
//      it's a fallback signal rather than depending on headers alone.
//
// Header parsing itself (case 1) is `parseRoutingHeaders()`, imported from routing-headers.mjs
// — the same function the analytics report's cost engine
// (src/cli/commands/analytics/cost/usage-readers.ts) calls, so the two can no longer drift on
// which header wins or how it's normalized.

const ROUTED_MODEL_TAIL_BYTES = 65_536; // starting window — covers the common case in one read
// Upper bound on how far resolveActualModel() will grow the tail window looking for the last
// assistant turn (see there). Large enough to comfortably contain a multi-megabyte pasted
// image/file attachment without resorting to reading arbitrarily large transcripts on every
// render, which happens every few seconds.
const ROUTED_MODEL_TAIL_MAX_BYTES = 8 * 1024 * 1024; // 8MB

/**
 * Strips Bedrock region/provider qualifiers (`converse/global.anthropic.` / `eu.anthropic.` /
 * Switchyard's `bedrock/us.anthropic.` alias, which carries no version suffix — including both
 * stacked together as `bedrock/converse/`, observed on real usage data) and any `-v1:0`
 * inference-profile version suffix. The region segment is optional so a bare Bedrock on-demand
 * id with no region prefix at all (e.g. `anthropic.claude-haiku-4-5-20251001-v1:0`, observed via
 * ai-run-sso) is stripped the same way — kept in parity with the identical fix in
 * model-normalizer.ts's own Bedrock regex (EPMCDME-15316), which this file does not import
 * directly: this module is deliberately bundled standalone (see file header) and already has
 * different lowercasing/suffix-stripping semantics than normalizeModelName for a non-Bedrock id,
 * so a parity regex fix is lower-risk here than delegating to it.
 */
export function normalizeModelId(modelId) {
  if (!modelId) return '';
  return modelId
    .toLowerCase()
    .replace(/^(?:bedrock\/)?(?:converse\/)?/, '')
    .replace(/^(?:[a-z0-9-]+\.)?anthropic\./, '')
    .replace(/-v\d+:\d+$/, '');
}

/**
 * Scans transcript JSONL text backwards for the most recent assistant turn and returns the
 * response body's own model plus any header-injected routed model. The first (partial) line
 * of a tail read is expected to fail JSON.parse when the read didn't start at a line boundary
 * — that's normal, not an error, so parse failures are skipped rather than treated as a reason
 * to stop scanning.
 */
export function parseLastAssistantTurn(tailText) {
  if (!tailText) return null;
  const lines = tailText.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    const message = parsed?.message;
    // Claude Code inserts local placeholder assistant turns (interrupted/timed-out/no-response)
    // with the literal model id "<synthetic>" — these never went through the proxy, so they
    // carry no real routing signal and must not be mistaken for the last real API response.
    if (parsed?.type === 'assistant' && message?.model && message.model !== '<synthetic>') {
      return { responseModel: message.model, headerRoutedModel: parseRoutingHeaders(message)?.routedModel ?? null };
    }
  }
  return null;
}

async function defaultReadTail(filePath, maxBytes) {
  const handle = await fs.open(filePath, 'r');
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    if (length <= 0) return '';
    const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(length), position: start });
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Parses the live CodeMie catalog's router-id list, set once at session start by
 * claude.plugin.ts's `beforeRun` hook (see `listRouterModelIds()` in claude.models.ts) and
 * inherited here via process env since this script runs detached and cannot query the catalog
 * itself. Never throws; an unset, empty, or malformed value yields an empty set.
 */
export function parseRouterModelIds(env) {
  if (!env.CODEMIE_ROUTER_MODEL_IDS) return new Set();
  try {
    const parsed = JSON.parse(env.CODEMIE_ROUTER_MODEL_IDS);
    return new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    return new Set();
  }
}

/**
 * True only when `modelId` — the model Claude Code currently reports, which may have changed
 * mid-session via its own `/model` command — is itself a router (a Switchyard virtual router or
 * a declared LiteLLM auto-router). Checked against the live list on every render rather than a
 * boolean baked in at session start, since `/model` does not re-run claude.plugin.ts's
 * `beforeRun` hook.
 *
 * Gates {@link resolveActualModel} so the "routed to" widget only ever runs for a model that can
 * actually be routed — resolveActualModel itself shows whatever the transcript reports
 * unconditionally, even when it happens to name the same tier as the request (a router
 * legitimately dispatching "capable" back to the requested model is still worth confirming). A
 * plain, non-router deployment must never show the widget at all: its response `model` can differ
 * from the request for reasons that mean nothing (Bedrock region snapshots, LiteLLM replica
 * naming) rather than an actual routing decision, and this is the only thing telling those apart.
 */
export function isRoutingConfigured(env, modelId) {
  const routerIds = parseRouterModelIds(env);
  return routerIds.has(modelId) || routerIds.has(stripOneMillionSuffix(modelId));
}

/**
 * Drops Claude Code's trailing `[1m]` 1M-context opt-in (case-insensitive). The catalog lists —
 * router ids and labels alike — carry bare ids, while a session kept on `<id>[1m]` reports the
 * suffixed form in `model.id`, so lookups must fall back to the bare id.
 */
function stripOneMillionSuffix(modelId) {
  return (modelId ?? '').replace(/\[1m\]$/i, '');
}

/**
 * The catalog's display label for the model Claude Code reports, or undefined when there is none.
 * Tries the exact id first (a catalog may expose a literal `<id>[1m]` entry), then the bare id.
 */
export function lookupNominalLabel(labels, modelId) {
  if (!modelId) return undefined;
  return labels[modelId] ?? labels[stripOneMillionSuffix(modelId)];
}

/**
 * The live CodeMie catalog's id → display-label map, set once at session start by
 * claude.plugin.ts's `beforeRun` hook (see `buildModelLabelMap()` in claude.models.ts) and
 * inherited here via process env, same mechanism as {@link isRoutingConfigured}.
 *
 * Exists because neither of the two model names this script would otherwise show is
 * necessarily human-readable: `ctx.model.display_name` is Claude Code's own best guess for an
 * id it may not recognize (a Switchyard router's custom `base_name`, for instance — it can
 * surface a capable-tier family name the id only happens to embed, unrelated to what the router
 * actually is), and the routed-to model resolved by {@link resolveActualModel} is an id/base_name
 * rather than a display label at all. The catalog's own label is the one name CodeMie actually
 * configured, so callers prefer it whenever the lookup succeeds.
 *
 * Never throws; an unset, empty, or malformed value yields `{}`, so a lookup miss always falls
 * back to whatever the caller already had.
 */
export function parseModelLabels(env) {
  if (!env.CODEMIE_MODEL_LABELS) return {};
  try {
    const parsed = JSON.parse(env.CODEMIE_MODEL_LABELS);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Resolves the actual routed model for the current session's most recent turn, or null when
 * there is nothing to show — no transcript, an unreadable transcript, or no model signal on the
 * last assistant turn. Only ever called for a router (see {@link isRoutingConfigured}), so the
 * result is shown unconditionally — even when it names the same tier the router was asked for,
 * since that is itself useful confirmation ("routed to capable, as requested") rather than noise
 * to suppress. Never throws: the statusline must keep rendering even if the transcript is
 * mid-write or has already rotated away.
 *
 * Grows the read window geometrically when the last assistant turn isn't found, rather than
 * trusting a single fixed-size tail. Claude Code interleaves non-conversation bookkeeping lines
 * (attachments, cost-state, mode/latch markers, ...) after the assistant turn, and a pasted
 * image or large file attachment can push hundreds of KB — even several MB — of that bookkeeping
 * between the turn we want and EOF. A fixed 64KB tail then reads only bookkeeping and never sees
 * the turn at all: observed live where a 187KB attachment line alone buried a turn sitting well
 * inside 200KB of EOF. Stops growing once a turn is found, the whole file has been read (the
 * returned tail is shorter than requested), or {@link ROUTED_MODEL_TAIL_MAX_BYTES} is hit.
 */
export async function resolveActualModel(transcriptPath, { readTail = defaultReadTail, labels = {} } = {}) {
  if (!transcriptPath) return null;
  let turn: ReturnType<typeof parseLastAssistantTurn> = null;
  let bytes = ROUTED_MODEL_TAIL_BYTES;
  for (;;) {
    let tail;
    try {
      tail = await readTail(transcriptPath, bytes);
    } catch {
      return null;
    }
    turn = parseLastAssistantTurn(tail);
    // Buffer.byteLength (not tail.length) — a JS string's UTF-16 length under-counts multi-byte
    // UTF-8 content, which would otherwise mistake "we only got fewer bytes than we asked for
    // because the file is smaller than the window" for a false positive on non-ASCII transcripts.
    if (turn || Buffer.byteLength(tail, 'utf8') < bytes || bytes >= ROUTED_MODEL_TAIL_MAX_BYTES) break;
    // Clamp to the cap rather than multiplying past it — otherwise the next read is issued at
    // the post-multiply size before this loop's own break check ever sees it, so the 8x growth
    // from just under the cap (e.g. 4MB) can overshoot to 32MB before stopping.
    bytes = Math.min(bytes * 8, ROUTED_MODEL_TAIL_MAX_BYTES);
  }
  if (!turn) return null;
  const candidate = turn.headerRoutedModel ?? turn.responseModel;
  if (!candidate) return null;
  // Display the Bedrock-stripped form as a fallback — the raw candidate may be a fully
  // qualified backend id (e.g. `converse/global.anthropic.claude-haiku-4-5-20251001-v1:0`),
  // which is accurate but not what a human wants to read in a one-line statusline. Prefer the
  // catalog's own label over either form when the lookup succeeds — try the raw candidate
  // first, since it is closer to how the catalog names a deployment than the stripped form.
  const normalized = normalizeModelId(candidate);
  return labels[candidate] ?? labels[normalized] ?? normalized;
}


export function formatDuration(ms) {
  if (typeof ms !== 'number' || Number.isNaN(ms) || ms < 0) return null;
  const mins = Math.floor(ms / 60000);
  const secs = Math.floor((ms % 60000) / 1000);
  return `${mins}m ${secs}s`;
}

export function fmt(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000)     return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

const C = {
  reset:  '\x1b[0m',
  purple: '\x1b[38;2;177;185;249m',
  boldPurple: '\x1b[1;38;2;177;185;249m',
  green:  '\x1b[0;32m',
  brightGreen: '\x1b[1;92m',
  yellow: '\x1b[0;33m',
  red:    '\x1b[0;31m',
  cyan:   '\x1b[0;36m',
  blue:   '\x1b[0;94m',
  gray:   '\x1b[0;37m',
};
const c = (color, text) => `${color}${text}${C.reset}`;

export function ctxBar(pct) {
  if (typeof pct !== 'number' || Number.isNaN(pct)) return null;
  const clamped = Math.max(0, Math.min(100, pct));
  const color = clamped >= 90 ? C.red : clamped >= 70 ? C.yellow : C.green;
  const filled = Math.floor(clamped / 10);
  const bar = '█'.repeat(filled) + '░'.repeat(10 - filled);
  return `${c(color, bar)} ${pct}%`;
}

function budgetColor(pct) {
  return pct > 85 ? C.red : pct > 30 ? C.yellow : C.green;
}

const MAX_PROJECT_CHARS = 20;
const MAX_BRANCH_CHARS = 20;

// Ellipsis-truncate to at most `max` visible characters (code points, so surrogate pairs are not split).
export function truncate(text, max) {
  if (typeof text !== 'string') return '';
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

// A CodeMie-managed session is launched with CODEMIE_SESSION_ID (same discriminator as launchMode()
// in src/agents/core/evidence/routing.ts). An empty or whitespace-only value counts as not managed.
export function isManagedSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.CODEMIE_SESSION_ID?.trim());
}

export function buildStatusLine({ projectName, branch, model, actualModel, ctxPct, tokIn, tokOut, cost, costExact, durationMs, budget = null as { pct: number; text: string } | null, budgetError = null as string | null, managed = false }) {
  const parts: string[] = [];

  if (managed) parts.push(`${c(C.boldPurple, '[')}${c(C.brightGreen, '⏺')}${c(C.boldPurple, ' CodeMie]')}`);

  if (projectName) parts.push(c(C.purple, `[${truncate(projectName, MAX_PROJECT_CHARS)}]`));
  if (budget)            parts.push(c(budgetColor(budget.pct), budget.text));
  else if (budgetError)  parts.push(c(C.yellow, `⚠ ${budgetError}`));
  if (branch) parts.push(c(C.blue, `(${truncate(branch, MAX_BRANCH_CHARS)})`));
  if (model)  parts.push(c(C.cyan, `[${actualModel ? `${model} → ${actualModel}` : model}]`));

  // `costExact` is set when the figure was priced from the transcript by computeSessionCost()
  // — every message attributed to the model that actually answered it. It is false when we fell
  // back to Claude Code's own `total_cost_usd`, which prices the whole session against the model
  // the session *requested*: on a router alias Claude Code has no rate card for that id and
  // guesses, measured 8x over the real spend. Only then is the number marked an estimate.
  if (typeof cost === 'number' && !Number.isNaN(cost)) {
    parts.push(c(C.yellow, `${costExact ? '' : '~'}$${cost.toFixed(4)}`));
  }

  const bar = ctxBar(ctxPct);
  if (bar) parts.push(bar);

  const stats: string[] = [];
  if (tokIn != null)  stats.push(`in:${fmt(tokIn)}`);
  if (tokOut != null) stats.push(`out:${fmt(tokOut)}`);
  if (stats.length) parts.push(c(C.gray, stats.join(' ')));

  const dur = formatDuration(durationMs);
  if (dur) parts.push(c(C.gray, dur));

  return parts.join(' | ');
}

function readStdin(): Promise<string> {
  return new Promise<string>(resolve => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

async function gitBranch(cwd) {
  try {
    const { stdout } = await exec('git', ['--no-optional-locks', 'symbolic-ref', '--short', 'HEAD'], { cwd, timeout: 2000 });
    if (stdout.trim()) return stdout.trim();
  } catch {
    // Detached HEAD (symbolic-ref fails) — fall through to rev-parse.
  }
  try {
    const { stdout } = await exec('git', ['--no-optional-locks', 'rev-parse', '--short', 'HEAD'], { cwd, timeout: 2000 });
    return stdout.trim() || '';
  } catch {
    return '';
  }
}

/**
 * CodeMie URL of a global profile, inline (this file runs standalone and must not import
 * ConfigLoader): the profile's own `codeMieUrl`, else the shared workspace one, except a
 * profile kept off CodeMie (`codeMieProject: null`), which has none. Mirrors the URL rule
 * of ConfigLoader.resolveProfileIdentity() (EPMCDME-15411).
 */
export function sessionCodeMieUrl(
  profile: { codeMieUrl?: unknown; codeMieProject?: unknown } | undefined,
  workspace: { codeMieUrl?: unknown } | undefined
): string | undefined {
  if (!profile || profile.codeMieProject === null) return undefined;
  if (typeof profile.codeMieUrl === 'string' && profile.codeMieUrl) return profile.codeMieUrl;
  return typeof workspace?.codeMieUrl === 'string' && workspace.codeMieUrl ? workspace.codeMieUrl : undefined;
}

// --- Budget resolution (network/filesystem; dependencies injectable for tests) ---

export async function resolveBudget({
  readFile = fs.readFile,
  writeFile = fs.writeFile,
  fetchImpl = fetch,
  getAuthHeadersImpl = getAuthHeaders,
} = {}) {
  let config;
  try {
    config = JSON.parse(await readFile(CONFIG_FILE, 'utf8'));
  } catch {
    return { budget: null, budgetError: null }; // no CodeMie config at all → skip silently
  }

  // Which profile is this session actually running on? `config.activeProfile` is global mutable
  // state: any other command — a benchmark run, a second terminal doing `codemie profile use` —
  // repoints it underneath a session that is already running, and the statusline then reports
  // the budget for a profile this session never used. CodeMie exports the launch profile as
  // CODEMIE_PROFILE_NAME (see AgentCLI.ts), and Claude Code passes its environment down to the
  // statusline subprocess, so prefer that and fall back to the global only when it is absent or
  // names a profile that no longer exists.
  const sessionProfile = process.env.CODEMIE_PROFILE_NAME;
  const profileName = sessionProfile && config.profiles?.[sessionProfile]
    ? sessionProfile
    : config.activeProfile;

  // Pre-compute activeProject from config and env — needed for the cache key so a
  // profile-project switch causes a cache miss (AC8). The profile object is available here
  // because the config is already parsed; the guard check below re-reads it and exits early
  // when any required field is absent.
  const earlyProfile = config.profiles?.[profileName];
  let activeProject: string | null = null;
  if (earlyProfile?.codeMieProject === null) {
    // Explicitly off CodeMie — no project.
    activeProject = null;
  } else if (process.env.CODEMIE_PROJECT?.trim()) {
    activeProject = process.env.CODEMIE_PROJECT.trim();
  } else if (typeof earlyProfile?.codeMieProject === 'string' && earlyProfile.codeMieProject) {
    activeProject = earlyProfile.codeMieProject;
  } else if (typeof config.workspace?.codeMieProject === 'string' && config.workspace.codeMieProject) {
    activeProject = config.workspace.codeMieProject;
  }

  // Explicitly opted out of CodeMie — skip budget entirely; don't let a stale cache
  // from a prior no-project session on the same profile bypass this guard.
  if (earlyProfile?.codeMieProject === null) return { budget: null, budgetError: null };

  // Fast path: fresh cache, skip the network. Discard any entry that isn't this schema version
  // (e.g. a pre-upgrade string-shaped value), that was written for a different profile, or that
  // was written for a different project — budgets are per-profile and per-project, and two
  // sessions on different profiles or projects share this one cache file.
  //
  // A failed lookup is cached too (`value: null` plus its `error`) and served for the same TTL.
  // Caching only successes made every timeout, HTTP error or missing row fall through to a live
  // request on the next render, and the statusline re-renders on every Claude Code event in
  // every open session: against a slow API that is a stream of abandoned requests that each
  // still run to completion on the server. Now a failing API is asked once per TTL per machine.
  try {
    const cache = JSON.parse(await readFile(CACHE_FILE, 'utf8'));
    const fresh = cache.schema === CACHE_SCHEMA
      && cache.profile === profileName
      && cache.project === (activeProject ?? '')
      && Date.now() - cache.ts < CACHE_TTL_MS;
    if (fresh && typeof cache.value === 'object' && cache.value !== null && typeof cache.value.text === 'string') {
      return { budget: cache.value, budgetError: null };
    }
    if (fresh && cache.value === null && (cache.error === null || typeof cache.error === 'string')) {
      return { budget: null, budgetError: cache.error };
    }
  } catch {
    // No cache, unreadable, or a stale/mismatched schema — fall through to a live lookup below.
  }

  const profile = config.profiles?.[profileName];
  const { baseUrl } = profile ?? {};
  // Per-profile CodeMie URL with the same rule as ConfigLoader.resolveProfileIdentity();
  // userEmail is a top-level MultiProviderConfig field.
  const codeMieUrl = sessionCodeMieUrl(profile, config.workspace);
  const userEmail = config.userEmail;
  if (!profile || !codeMieUrl || !baseUrl || !userEmail) {
    return { budget: null, budgetError: null }; // no CodeMie profile configured → skip silently
  }

  // The stored credentials belong to `codeMieUrl`; send them nowhere else. A profile on another
  // backend (an Anthropic subscription, a LiteLLM gateway, a local stack) has no CodeMie budget API,
  // and posting the CodeMie cookie/JWT to its baseUrl would hand it to a third party.
  let sameOrigin = false;
  try {
    sameOrigin = new URL(baseUrl).origin === new URL(codeMieUrl).origin;
  } catch {
    // malformed URL → not the same origin
  }
  if (!sameOrigin) return { budget: null, budgetError: null };

  let headers;
  try {
    headers = await getAuthHeadersImpl(codeMieUrl);
  } catch (e) {
    return { budget: null, budgetError: e instanceof Error ? e.message : String(e) };
  }
  if (!headers) {
    return { budget: null, budgetError: 'reauthenticate' };
  }

  // Records the outcome of a live lookup. Best-effort: an unwritable cache must not hide a budget
  // that did arrive - the next render simply asks again.
  const remember = async (budget: { text: string; pct: number } | null, budgetError: string | null) => {
    try {
      await writeFile(
        CACHE_FILE,
        JSON.stringify({ schema: CACHE_SCHEMA, profile: profileName, project: activeProject ?? '', ts: Date.now(), value: budget, error: budgetError }),
        'utf8'
      );
    } catch {
      // ignore
    }
    return { budget, budgetError };
  };

  try {
    const res = await fetchImpl(`${baseUrl}/v1/analytics/budget_usage`, {
      headers: { 'Content-Type': 'application/json', 'X-CodeMie-Client': 'codemie-cli', ...headers },
      signal: AbortSignal.timeout(BUDGET_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    // A 200 does not guarantee JSON. When the profile's baseUrl points at something that is not
    // the CodeMie API — a local gateway, an SSO login page — the body comes back as HTML with a
    // 200, and res.json() would surface a raw parser dump ("Unexpected token '<' ...") into the
    // status bar. That is not a budget outage worth a permanent warning slot: it means this
    // profile has no CodeMie budget API, the same situation as the unconfigured-profile checks
    // above, so skip the segment silently the way those do. Genuine failures — HTTP errors, auth
    // — still surface, because those are cases where a budget was expected and did not arrive.
    const contentType = res.headers?.get?.('content-type') ?? '';
    if (!contentType.includes('json')) return await remember(null, null);

    const json = await res.json() as { data?: { rows?: unknown[] } };
    const row = selectBudgetRow(json?.data?.rows as BudgetRow[], activeProject, userEmail);
    if (!row) throw new Error('budget row not found');

    return await remember(formatBudgetSegment(row), null);
  } catch (e) {
    // Node collapses every transport failure into a bare "fetch failed" and hides the real
    // reason on `cause` — ECONNREFUSED, ENOTFOUND, a TLS error. On its own that message names
    // nothing the reader can check. Surface the cause code instead, so the segment says which
    // failure it was and points at the profile's baseUrl.
    const code = e instanceof Error && e.cause && typeof e.cause === 'object' && 'code' in e.cause
      ? (e.cause as { code: unknown }).code
      : undefined;
    const message = e instanceof Error ? e.message : String(e);
    return await remember(null, code ? `budget: ${code}` : message);
  }
}

export async function main() {
  const stdinRaw = await readStdin();

  let basic;
  try {
    basic = extractBasicInfo(JSON.parse(stdinRaw));
  } catch {
    basic = extractBasicInfo({});
  }

  // Prefer the CodeMie catalog's own label over Claude Code's guessed display_name whenever
  // one is configured for this id — see parseModelLabels().
  const labels = parseModelLabels(process.env);
  const nominalLabel = lookupNominalLabel(labels, basic.modelId);
  if (nominalLabel) basic.model = nominalLabel;

  // resolveBudget() only goes to the network when its 60s cache is stale, so this is not one HTTP
  // round trip per render.
  const branchPromise = basic.cwd ? gitBranch(basic.cwd) : Promise.resolve('');
  const [budgetResult, branch, actualModel, priced] = await Promise.all([
    resolveBudget(),
    branchPromise,
    isRoutingConfigured(process.env, basic.modelId) ? resolveActualModel(basic.transcriptPath, { labels }) : Promise.resolve(null),
    computeSessionCost(basic.transcriptPath),
  ]);

  // Prefer our own per-model figure; fall back to Claude Code's (marked `~`) when the transcript
  // or the rate card could not be read, or no model in it had a rate.
  const cost = priced ? priced.cost : basic.cost;
  const costExact = priced ? priced.exact : false;

  // Only "reauthenticate" is rendered: it is the one budget failure the user can act on (log in
  // again), and it fires only for a profile on the CodeMie origin. Every other failure (HTTP error,
  // unreachable API, no such endpoint) is not worth a permanent warning slot — the segment simply
  // disappears until a lookup succeeds.
  const budgetError = budgetResult.budgetError === 'reauthenticate' ? budgetResult.budgetError : null;
  process.stdout.write(buildStatusLine({ ...basic, budget: budgetResult.budget, budgetError, branch, actualModel, cost, costExact, managed: isManagedSession() }));
}

// Compares decoded paths (not raw strings) so this correctly matches even when the
// script's path contains characters import.meta.url percent-encodes (e.g. spaces).
export function isMainModule(argv1, metaUrl) {
  if (!argv1) return false;
  try {
    return fileURLToPath(metaUrl) === argv1;
  } catch {
    return false;
  }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  // Statusline must never crash Claude Code — swallow any unexpected error.
  main().catch(() => { process.stdout.write(''); });
}
