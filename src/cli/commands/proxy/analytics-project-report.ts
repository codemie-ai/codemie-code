/**
 * What `proxy start|connect|restart|status` and `doctor` report about the analytics project: the CodeMie project OTLP
 * analytics sessions are attributed to (the proxy profile's, from its global record), a warning when it has none,
 * a hint when no proxy was ever connected, and the connected folders whose consent, granted for another project, now
 * covers the analytics project (`ConsentScope.proxyProject`). Nothing while no analytics connector is connected.
 */
import chalk from 'chalk';
import { ConfigLoader } from '@/utils/config.js';
import { logger } from '@/utils/logger.js';
import { renderHint } from '@/utils/hint.js';
import { currentEvidenceIdentity } from '@/agents/core/evidence/hook-identity.js';
import { listConsents } from '@/agents/core/evidence/consent-store.js';
import { rawProjectHeader } from '@/utils/header-value.js';
import { ConfigurationError } from '@/utils/errors.js';
import { countUnresolvedStarts } from '@/agents/core/evidence/unresolved-start.js';
import { coldStartTarget } from './cold-start-target.js';
import { hasActiveAnalyticsConnector } from './analytics-connectors.js';
import type { ProxyDoctorSection } from './doctor/compose.js';
import type { Sections } from './doctor/sections.js';

const canon = (project: string): string => project.trim().toLowerCase();

/** One finding of the report: `warn` for anything the user may want to act on, with the command that does it. */
export interface AnalyticsProjectFinding {
  level: 'ok' | 'warn';
  message: string;
  /** What the command does and the command itself. */
  fix?: { reason: string; command: string };
}

/**
 * The findings for the analytics project of `opts.profile`, else of the proxy's target profile (`coldStartTarget`).
 * Empty with no analytics connector connected (no session is attributed, so
 * nothing to report and no credentials read) or on failure. Never throws.
 */
export async function analyticsProjectFindings(opts: { profile?: string } = {}): Promise<AnalyticsProjectFinding[]> {
  try {
    if (!(await hasActiveAnalyticsConnector())) return [];
    const target = opts.profile ? undefined : await coldStartTarget();
    const profile = opts.profile ?? target?.profile;
    const lookup = await lookUpProject(profile);
    if (lookup.kind === 'failed') return [{ level: 'warn', message: unresolvedWarning(lookup.reason, await countUnresolvedStarts()) }];
    const project = lookup.project;
    const findings: AnalyticsProjectFinding[] = [
      project
        ? { level: 'ok', message: `Analytics project: ${project} (profile ${profile})` }
        : { level: 'warn', message: noProjectWarning(profile) },
    ];
    if (target?.kind === 'cwd') {
      findings.push({
        level: 'warn',
        message: "No proxy connection recorded: analytics use this folder's active profile",
        fix: { reason: 'pin the proxy profile', command: 'codemie proxy connect --profile <yours>' },
      });
    }
    if (project) findings.push(...(await carriedConsents(project)));
    return findings;
  } catch (error) {
    logger.debug(`[analytics-project] report unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

const lineOf = ({ message, fix }: AnalyticsProjectFinding): string =>
  fix ? renderHint({ reason: message, command: fix.command }) : message;

/** {@link analyticsProjectFindings} as printable lines (`message — run: command`). Never throws. */
export async function analyticsProjectLines(opts: { profile?: string } = {}): Promise<string[]> {
  return (await analyticsProjectFindings(opts)).map(lineOf);
}

/** Prints {@link analyticsProjectLines}, warnings in yellow, each line prefixed with `indent`. Never throws. */
export async function printAnalyticsProject(opts: { profile?: string; indent?: string } = {}): Promise<void> {
  for (const finding of await analyticsProjectFindings(opts)) {
    const line = `${opts.indent ?? ''}${lineOf(finding)}`;
    console.log(finding.level === 'warn' ? chalk.yellow(line) : line);
  }
}

/**
 * The analytics-project line, the no-project warning, the connect hint and consent mismatches, as doctor sections
 * (id `analytics-project`). Never rejects.
 */
export async function analyticsProjectSections(): Promise<Sections> {
  return (await analyticsProjectFindings()).map(({ level, message, fix }) => ({
    id: 'analytics-project',
    status: level === 'ok' ? 'ok' : 'warn',
    message,
    ...(fix ? { hint: renderHint(fix) } : {}),
  }));
}

/**
 * Prints the `analytics-project` sections of a doctor composition (or of {@link analyticsProjectSections}) the
 * way {@link printAnalyticsProject} prints its findings: warnings in yellow, a fix hint on the line below.
 */
export function printAnalyticsProjectSections(sections: readonly ProxyDoctorSection[], indent = ''): void {
  for (const section of sections) {
    if (section.id !== 'analytics-project') continue;
    const line = `${indent}${section.message}`;
    console.log(section.status === 'ok' ? line : chalk.yellow(line));
    if (section.hint) console.log(chalk.dim(`${indent}  ${section.hint}`));
  }
}

/** The profile's analytics project, or `failed` with the reason when the global config cannot be read or parsed. */
async function lookUpProject(profile: string | undefined): Promise<{ kind: 'ok'; project?: string } | { kind: 'failed'; reason: string }> {
  try {
    return { kind: 'ok', project: await ConfigLoader.analyticsProjectOf(profile) };
  } catch (error) {
    if (error instanceof ConfigurationError) return { kind: 'failed', reason: error.message };
    throw error;
  }
}

function unresolvedWarning(reason: string, held: number): string {
  const waiting = held > 0 ? `; ${held} session start(s) held until it can be read` : '';
  return `Analytics project: unknown (${reason}); new sessions are not recorded until the global config can be read${waiting}`;
}

function noProjectWarning(profile: string | undefined): string {
  const who = profile ? `profile ${profile}` : 'the proxy profile';
  return `Analytics project: none (${who} has no CodeMie project in the global config); sessions fall back to the folder's project`;
}

/**
 * One `ok` finding per folder the signed-in account connected for a project other than `project`: that consent covers
 * the proxy profile's analytics project too, so the user sees where its sessions now go. None when signed out; a
 * warning instead when the project is not a Latin-1 header value, which no consent covers.
 */
async function carriedConsents(project: string): Promise<AnalyticsProjectFinding[]> {
  if (rawProjectHeader(project) === undefined) {
    // No consent covers a project the backend cannot receive (`scopeMatches`): say so instead of listing folders
    return [{ level: 'warn', message: `Analytics project ${project} is not Latin-1 text, so it cannot be sent and no folder consent covers it` }];
  }
  const identity = await currentEvidenceIdentity();
  if (!identity) return [];
  const listed = await listConsents(identity);
  if (listed.kind !== 'ok') return [];
  return listed.entries
    .filter((entry) => !entry.all_folders && canon(entry.project) !== canon(project))
    .map((entry) => ({
      level: 'ok' as const,
      message: `Consent for ${entry.folder} (granted for project ${entry.project}) covers the analytics project ${project}`,
    }));
}
