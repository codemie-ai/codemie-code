/**
 * Ticket evidence: the Jira keys, MR/PR URLs and branches a session's prompts and tool calls name.
 *
 * Pure (no I/O). Only keys, URLs and branch names are ever emitted — never prompt or command text.
 * Every input string is capped so one huge prompt or tool output cannot dominate a report run.
 */

import type { TicketEvidence } from './types.js';

/**
 * Ticket-key shape `KEY-N`, UPPER-CASE only: free text is full of `gpt-4`, `utf-8`, `ubuntu-22`.
 * A bare project name (`project = AU`) is not a key.
 */
export const DEFAULT_TICKET_KEY_RE = /\b[A-Z][A-Z0-9]+-\d+\b/g;

/** Case-insensitive variant, for places that are explicit about naming a ticket (markers, Jira tool args, branch names). */
export const CASE_INSENSITIVE_TICKET_KEY_RE = /\b[A-Z][A-Z0-9]+-\d+\b/gi;

/** Common `WORD-N` tokens that are not Jira projects. */
const NON_JIRA_PREFIXES: ReadonlySet<string> = new Set([
  'GPT', 'UTF', 'SHA', 'ISO', 'RFC', 'CVE', 'CWE', 'MD', 'AES', 'RSA', 'PEP', 'IEEE', 'TLS', 'SSL', 'HTTP', 'HTTPS',
  'UTC', 'GMT', 'ES', 'WIN', 'ARM', 'X', 'USB', 'IPV', 'TCP', 'UDP', 'CP', 'LATIN', 'WINDOWS', 'UBUNTU', 'DEBIAN',
]);

/** Longest slice of any single input string that is scanned. */
const MAX_INPUT_CHARS = 64 * 1024;
/** Longest MR/PR URL kept; a longer match is not a URL worth reporting. */
const MAX_URL_CHARS = 512;

const KEY_SOURCE = CASE_INSENSITIVE_TICKET_KEY_RE.source;
const BRACKET_MARKER_RE = /\[\s*ticket\s*:\s*([^\]\n]*)\]/gi;
const GITHUB_MR_RE = /https?:\/\/[^\s"'<>()[\]\\]{1,512}\/pull\/\d+(?!\d)/gi;
const GITLAB_MR_RE = /https?:\/\/[^\s"'<>()[\]\\]{1,512}\/-\/merge_requests\/\d+(?!\d)/gi;
const JIRA_TOOL_RE = /(^|[-_.])(get|transition|edit|addOrEdit|create)?JiraIssue(Comment)?$/i;
const JIRA_WRITE_TOOL_RE = /(^|[-_.])(transition|edit|addOrEdit|create)Jira[A-Za-z]*$/i;
const JIRA_READ_TOOL_RE = /(^|[-_.])(get|list|search)Jira[A-Za-z]*$/i;
const JIRA_CREATE_TOOL_RE = /(^|[-_.])createJira[A-Za-z]*$/i;
const BRANCH_SEGMENT_RE = /\bgit\b(?:\s+-C\s+\S+)?\s+(?:checkout\s+(?:-[bB]\b|--orphan\b)|switch\s+(?:-c\b|-C\b|--create\b)|branch\s+[^-\s])/i;
/** Compound-command separators: `&&`, `||`, `;`, `|`, `&`, newline. */
const SEGMENT_SPLIT_RE = /&&|\|\||[;|&\n]/;
const GH_SEGMENT_RE = /(?:^|&&|\|\||[;|&\n])\s*(?:gh|glab)\b/;

function cap(text: string): string {
  return text.length > MAX_INPUT_CHARS ? text.slice(0, MAX_INPUT_CHARS) : text;
}

function pushUnique(target: string[], seen: Set<string>, values: Iterable<string>): void {
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      target.push(value);
    }
  }
}

/**
 * User-configurable key detection (see `ticket-config.ts`). With nothing configured the defaults apply unchanged.
 * Every set holds UPPER-CASE project prefixes.
 */
export interface TicketKeyConfig {
  /** Regex source that replaces the generic `KEY-N` shape for prompts, commands and branches. */
  keyPattern?: string;
  /** Extra prefixes ignored on top of the built-in denylist. */
  ignorePrefixes?: ReadonlySet<string>;
  /** Allowlist: when set, only keys with one of these prefixes are emitted. */
  projects?: ReadonlySet<string>;
}

const customRegexCache = new Map<string, RegExp>();

function customRegex(source: string, ignoreCase: boolean): RegExp {
  const cacheKey = `${ignoreCase ? 'i' : 's'}:${source}`;
  let re = customRegexCache.get(cacheKey);
  if (!re) {
    re = new RegExp(source, ignoreCase ? 'gi' : 'g');
    customRegexCache.set(cacheKey, re);
  }
  return re;
}

/** The project prefix of a key: what precedes the last `-`, else its leading alphanumerics. */
function prefixOf(key: string): string {
  const dash = key.lastIndexOf('-');
  return dash >= 0 ? key.slice(0, dash) : /^[A-Z0-9]*/.exec(key)?.[0] ?? key;
}

/** Distinct upper-cased keys in first-seen order; a key whose number is 0 is noise (`X-0`). */
export function extractKeys(text: string, re: RegExp = DEFAULT_TICKET_KEY_RE, config?: TicketKeyConfig): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const base = config?.keyPattern ? customRegex(config.keyPattern, re.ignoreCase) : re;
  const global = base.global ? base : new RegExp(base.source, `${base.flags}g`);
  for (const match of cap(text).matchAll(global)) {
    const key = match[0].toUpperCase();
    const dash = key.lastIndexOf('-');
    if (dash >= 0 && Number(key.slice(dash + 1)) === 0) continue;
    const prefix = prefixOf(key);
    if (config?.projects && !config.projects.has(prefix)) continue;
    // An explicitly allowlisted project is never treated as noise.
    if (!config?.projects?.has(prefix) && (NON_JIRA_PREFIXES.has(prefix) || config?.ignorePrefixes?.has(prefix))) continue;
    pushUnique(keys, seen, [key]);
  }
  return keys;
}

const markerRegexCache = new Map<string, { slash: RegExp; colon: RegExp }>();

function markerRegexes(keySource: string): { slash: RegExp; colon: RegExp } {
  let res = markerRegexCache.get(keySource);
  if (!res) {
    res = {
      slash: new RegExp(`(?:^|\\s)/ticket\\s+(${keySource})`, 'gi'),
      colon: new RegExp(`\\bticket\\s*:\\s*(${keySource})`, 'gi'),
    };
    markerRegexCache.set(keySource, res);
  }
  return res;
}

/** Keys the prompt tags explicitly: `[ticket: X]`, `/ticket X`, `ticket: X`. */
export function extractPromptMarkers(text: string, config?: TicketKeyConfig): string[] {
  const capped = cap(text);
  const keys: string[] = [];
  const seen = new Set<string>();
  const { slash, colon } = markerRegexes(config?.keyPattern ?? KEY_SOURCE);
  const ci = (value: string): string[] => extractKeys(value, CASE_INSENSITIVE_TICKET_KEY_RE, config);
  for (const match of capped.matchAll(BRACKET_MARKER_RE)) pushUnique(keys, seen, ci(match[1]));
  for (const match of capped.matchAll(slash)) pushUnique(keys, seen, ci(match[1]));
  for (const match of capped.matchAll(colon)) pushUnique(keys, seen, ci(match[1]));
  return keys;
}

/** The URL rebuilt as origin + path: userinfo (`user:token@`), query and fragment never survive. */
function sanitizeUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    const clean = `${url.origin}${url.pathname}`;
    return clean.length <= MAX_URL_CHARS ? clean : undefined;
  } catch {
    return undefined;
  }
}

/** GitHub `/pull/N` and GitLab `/-/merge_requests/N` URLs, without credentials, query or fragment. */
export function extractMrUrls(text: string): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const capped = cap(text);
  for (const re of [GITHUB_MR_RE, GITLAB_MR_RE]) {
    const clean = [...capped.matchAll(re)].map((m) => sanitizeUrl(m[0])).filter((u): u is string => u !== undefined);
    pushUnique(urls, seen, clean);
  }
  return urls;
}

/** Whether a command line runs `gh` / `glab`, alone or as a segment of a compound command (`cd x && gh pr create`). */
export function isGhCommand(command: string): boolean {
  return GH_SEGMENT_RE.test(cap(command));
}

/** Whether a tool name is a Jira issue MCP tool (`getJiraIssue`, `atlassian-transitionJiraIssue`, ...). */
export function isJiraToolName(name: string): boolean {
  return JIRA_TOOL_RE.test(name);
}

/** Jira tools that change a ticket (transition, edit, comment, create): the work is about that ticket. */
export function isJiraWriteTool(name: string): boolean {
  return JIRA_WRITE_TOOL_RE.test(name);
}

/** Jira tools that only read (get, list, search): the ticket is merely looked at. */
export function isJiraReadTool(name: string): boolean {
  return JIRA_READ_TOOL_RE.test(name);
}

/** Jira tools that create an issue: the marker is the new key in the result, not anything in the arguments. */
export function isJiraCreateTool(name: string): boolean {
  return JIRA_CREATE_TOOL_RE.test(name);
}

/** Top-level argument names that identify the ticket a write tool acts on. */
const TARGET_ARG_NAMES = ['issueIdOrKey', 'issueKey', 'issue_key', 'key', 'issueId'];

function targetKeys(args: unknown, config?: TicketKeyConfig): string[] {
  if (typeof args !== 'object' || args === null) return [];
  const record = args as Record<string, unknown>;
  const keys: string[] = [];
  for (const name of TARGET_ARG_NAMES) {
    if (typeof record[name] === 'string') keys.push(...extractKeys(record[name] as string, CASE_INSENSITIVE_TICKET_KEY_RE, config));
  }
  return keys;
}

/** The new issue key from a create result: the JSON `key` field, else the first key in the text. */
function createdKeys(output: string | undefined, config?: TicketKeyConfig): string[] {
  if (!output) return [];
  const text = cap(output);
  const field = /"key"\s*:\s*"([^"]{1,64})"/i.exec(text);
  const fromField = field ? extractKeys(field[1], CASE_INSENSITIVE_TICKET_KEY_RE, config) : [];
  return fromField.length > 0 ? fromField : extractKeys(text, CASE_INSENSITIVE_TICKET_KEY_RE, config).slice(0, 1);
}

function isBranchSegment(segment: string): boolean {
  return BRANCH_SEGMENT_RE.test(segment);
}

/** `branch` when any segment of the command creates a git branch; `other` for everything else. */
export function classifyShellCommand(command: string): 'branch' | 'other' {
  return cap(command).split(SEGMENT_SPLIT_RE).some(isBranchSegment) ? 'branch' : 'other';
}

export interface EvidenceToolCall {
  name: string;
  /** Shell command line, for shell tools. */
  command?: string;
  /** Raw tool arguments (scanned for keys on Jira tools only). */
  arguments?: unknown;
  /** Output text; supplied only for commands whose output is worth scanning (gh / glab). */
  output?: string;
}

export interface EvidenceInputs {
  prompts: string[];
  toolCalls: EvidenceToolCall[];
  /** The branch in effect at each turn, in order. */
  turnBranches: string[];
}

function argumentText(args: unknown): string {
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args) ?? '';
  } catch {
    return '';
  }
}

/** Modal branch; the first seen wins a tie. */
function modalBranch(branches: string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const branch of branches) counts.set(branch, (counts.get(branch) ?? 0) + 1);
  let best: string | undefined;
  let bestCount = 0;
  for (const [branch, count] of counts) {
    if (count > bestCount) {
      best = branch;
      bestCount = count;
    }
  }
  return best;
}

export function buildTicketEvidence(inputs: EvidenceInputs, config?: TicketKeyConfig): TicketEvidence {
  const keys = (text: string, caseInsensitive = false): string[] =>
    extractKeys(text, caseInsensitive ? CASE_INSENSITIVE_TICKET_KEY_RE : DEFAULT_TICKET_KEY_RE, config);
  const promptMarkers: string[] = [];
  const promptMentions: string[] = [];
  const cliMarkers: string[] = [];
  const cliMentions: string[] = [];
  const promptMrUrls: string[] = [];
  const seen = { pm: new Set<string>(), pe: new Set<string>(), cm: new Set<string>(), ce: new Set<string>(), mr: new Set<string>() };

  for (const prompt of inputs.prompts) {
    pushUnique(promptMarkers, seen.pm, extractPromptMarkers(prompt, config));
    pushUnique(promptMentions, seen.pe, keys(prompt));
    pushUnique(promptMrUrls, seen.mr, extractMrUrls(prompt));
  }

  for (const call of inputs.toolCalls) {
    // Calls arrive chronologically, so first-seen order is chronological; the last marker is the strongest.
    if (isJiraWriteTool(call.name)) {
      const markers = isJiraCreateTool(call.name) ? createdKeys(call.output, config) : targetKeys(call.arguments, config);
      pushUnique(cliMarkers, seen.cm, markers);
      // Everything else in the arguments (parent, links, jql, ...) is only a mention.
      pushUnique(cliMentions, seen.ce, keys(argumentText(call.arguments), true).filter((k) => !markers.includes(k) && !seen.cm.has(k)));
    } else if (isJiraReadTool(call.name) || isJiraToolName(call.name)) {
      pushUnique(cliMentions, seen.ce, keys(argumentText(call.arguments), true));
    }
    if (typeof call.command === 'string') {
      // Only the branch-creating segment of a compound command marks a ticket; the rest merely mentions it.
      for (const segment of cap(call.command).split(SEGMENT_SPLIT_RE)) {
        if (isBranchSegment(segment)) pushUnique(cliMarkers, seen.cm, keys(segment, true));
        else pushUnique(cliMentions, seen.ce, keys(segment));
      }
      if (isGhCommand(call.command)) {
        pushUnique(promptMrUrls, seen.mr, extractMrUrls(call.command));
        if (call.output) pushUnique(promptMrUrls, seen.mr, extractMrUrls(call.output));
      }
    }
  }

  const branches: string[] = [];
  pushUnique(branches, new Set<string>(), inputs.turnBranches.filter((b) => typeof b === 'string' && b));
  const primaryBranch = modalBranch(inputs.turnBranches.filter((b) => typeof b === 'string' && b));

  return {
    promptMarkers,
    promptMentions,
    cliMarkers,
    cliMentions,
    promptMrUrls,
    branches,
    ...(primaryBranch ? { primaryBranch } : {}),
  };
}
