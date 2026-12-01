/**
 * Configuration of ticket-key detection: which keys a session's evidence reports.
 *
 * Sources, highest priority first, resolved per field: CLI flags, environment variables, the `tickets`
 * section of the analytics-sync settings file. Nothing configured means the built-in defaults.
 * Invalid input is never fatal: it is ignored with one warning and the default applies.
 */

import type { TicketKeyConfig } from './ticket-evidence.js';
import type { TicketSettings } from './sync/types.js';

export const TICKET_PROJECTS_ENV = 'CODEMIE_ANALYTICS_TICKET_PROJECTS';
export const TICKET_KEY_PATTERN_ENV = 'CODEMIE_ANALYTICS_TICKET_KEY_PATTERN';

/** Longest accepted `keyPattern` source. */
export const MAX_KEY_PATTERN_CHARS = 200;

/** A group that is itself quantified and holds a quantifier: `(a+)+`, `(\w*)*`, `(a|b+){2,}`. */
const NESTED_QUANTIFIER_RE = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/;
const PREFIX_RE = /^[A-Z][A-Z0-9_]*$/;

export interface TicketConfigFlags {
  ticketProjects?: string;
  ticketKeyPattern?: string;
}

export interface TicketConfigSources {
  flags?: TicketConfigFlags;
  env?: Record<string, string | undefined>;
  settings?: TicketSettings;
  /** Receives one message per ignored value. */
  warn?: (message: string) => void;
}

/** Upper-cased, de-duplicated project prefixes from a comma-separated string or an array; invalid entries are dropped. */
export function parsePrefixList(value: unknown): string[] | undefined {
  const items = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : undefined;
  if (!items) return undefined;
  const prefixes = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const prefix = item.trim().toUpperCase();
    if (PREFIX_RE.test(prefix)) prefixes.add(prefix);
  }
  return prefixes.size > 0 ? [...prefixes] : undefined;
}

/** Why a key pattern cannot be used, or `undefined` when it is acceptable. */
export function keyPatternProblem(source: string): string | undefined {
  if (source.length === 0) return 'it is empty';
  if (source.length > MAX_KEY_PATTERN_CHARS) return `it is longer than ${MAX_KEY_PATTERN_CHARS} characters`;
  if (NESTED_QUANTIFIER_RE.test(source)) return 'it has a nested quantifier (risk of catastrophic backtracking)';
  let re: RegExp;
  try {
    re = new RegExp(source, 'g');
  } catch {
    return 'it is not a valid regular expression';
  }
  if (re.test('')) return 'it matches the empty string';
  return undefined;
}

/** The sanitized `tickets` section of a settings file: only well-shaped fields survive. */
export function readTicketSettings(value: unknown): TicketSettings | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const settings: TicketSettings = {};
  if (typeof raw.keyPattern === 'string' && raw.keyPattern.trim() !== '') settings.keyPattern = raw.keyPattern;
  const ignorePrefixes = Array.isArray(raw.ignorePrefixes) ? parsePrefixList(raw.ignorePrefixes) : undefined;
  if (ignorePrefixes) settings.ignorePrefixes = ignorePrefixes;
  const projects = Array.isArray(raw.projects) ? parsePrefixList(raw.projects) : undefined;
  if (projects) settings.projects = projects;
  return Object.keys(settings).length > 0 ? settings : undefined;
}

function firstNonBlank(...values: Array<string | undefined>): string | undefined {
  return values.find((v) => typeof v === 'string' && v.trim() !== '');
}

/**
 * The effective key configuration, or `undefined` when nothing is configured (the defaults).
 * Per field, the first source that provides a value wins; a value that is then invalid is ignored with a warning.
 */
export function resolveTicketKeyConfig(sources: TicketConfigSources): TicketKeyConfig | undefined {
  const { flags, env, settings, warn } = sources;
  const config: { keyPattern?: string; ignorePrefixes?: ReadonlySet<string>; projects?: ReadonlySet<string> } = {};

  const pattern = firstNonBlank(flags?.ticketKeyPattern, env?.[TICKET_KEY_PATTERN_ENV], settings?.keyPattern);
  if (pattern !== undefined) {
    const problem = keyPatternProblem(pattern);
    if (problem) warn?.(`Ignoring the ticket key pattern: ${problem}. Using the default key detection.`);
    else config.keyPattern = pattern;
  }

  const projectsText = firstNonBlank(flags?.ticketProjects, env?.[TICKET_PROJECTS_ENV]);
  if (projectsText !== undefined) {
    const projects = parsePrefixList(projectsText);
    if (projects) config.projects = new Set(projects);
    else warn?.('Ignoring the ticket projects: no valid project prefix in the list.');
  } else if (settings?.projects?.length) {
    config.projects = new Set(settings.projects);
  }

  if (settings?.ignorePrefixes?.length) config.ignorePrefixes = new Set(settings.ignorePrefixes);

  return Object.keys(config).length > 0 ? config : undefined;
}

/** Resolve from the real environment and the settings file (never throws). */
export async function loadTicketKeyConfig(
  flags: TicketConfigFlags | undefined,
  warn?: (message: string) => void
): Promise<TicketKeyConfig | undefined> {
  let settings: TicketSettings | undefined;
  try {
    const { loadTicketSettings } = await import('./sync/config-store.js');
    settings = await loadTicketSettings();
  } catch {
    settings = undefined;
  }
  return resolveTicketKeyConfig({ flags, env: process.env, settings, warn });
}
