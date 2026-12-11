import { ApiError, ContractValidationError } from 'codemie-sdk';
import type { ContractCoverage, ContractIssue } from 'codemie-sdk';

export interface WorkflowReport {
  errors: ContractIssue[];
  warnings: ContractIssue[];
  coverage: ContractCoverage | null;
  warnings_truncated: number;
}

export type ReportFormat = 'text' | 'json';

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

const LINE_BREAKS = /[\t\n\r\v\f\u2028\u2029]+/g;

/** Replace line breaks and tabs with a space, then strip C0 and C1 control characters, ESC and DEL from server-supplied text. */
export function sanitizeText(value: unknown): string {
  return String(value ?? '').replace(LINE_BREAKS, ' ').replace(CONTROL_CHARS, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const MAX_BODY_TEXT_LENGTH = 500;

const HTML_BODY = /<(?:!doctype\s+html|html|head|body)[\s>]/i;

function capText(text: string): string {
  return text.length > MAX_BODY_TEXT_LENGTH ? `${text.slice(0, MAX_BODY_TEXT_LENGTH)}...` : text;
}

/**
 * Message of an API error, safe to print. The SDK uses a whole text body (a gateway's
 * HTML page, for example) as the message; keep the status and a bounded excerpt instead.
 * Every branch returns sanitized text capped at MAX_BODY_TEXT_LENGTH.
 */
export function apiErrorText(error: ApiError): string {
  const { body, statusCode } = error;
  if (typeof body !== 'string' || body === '') return capText(sanitizeText(error.message).trim());
  const status = statusCode === undefined ? 'HTTP error' : `HTTP ${statusCode} error`;
  const text = sanitizeText(body).trim();
  if (text === '' || HTML_BODY.test(body)) return status;
  return `${status}: ${capText(text)}`;
}

/** Keep records, turn non-empty strings into messages and drop anything else. */
export function normalizeIssues(value: unknown): ContractIssue[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown): ContractIssue[] => {
    if (isRecord(item)) return [item];
    return typeof item === 'string' && item.trim() ? [{ message: item }] : [];
  });
}

function errorsFromApiError(error: ApiError): ContractIssue[] {
  const body = error.body;
  const err = isRecord(body) && isRecord(body.error) ? body.error : undefined;
  const details = err?.details;
  if (isRecord(details)) {
    const errors = normalizeIssues(details.errors);
    if (errors.length > 0) return errors;
    if (typeof details.message === 'string' && details.message) {
      return [{ message: details.message }];
    }
  } else if (typeof details === 'string' && details) {
    return [{ message: details }];
  }
  const message = typeof err?.message === 'string' && err.message ? err.message : apiErrorText(error);
  return [{ message }];
}

/**
 * Single handler for what a platform rejection is: a ContractValidationError or
 * any ApiError with status 400. Anything else returns undefined.
 */
export function toReport(error: unknown): WorkflowReport | undefined {
  if (error instanceof ContractValidationError) {
    const errors = normalizeIssues(error.errors);
    return {
      errors: errors.length > 0 ? errors : [{ message: error.message }],
      warnings: normalizeIssues(error.warnings),
      coverage: error.coverage ?? null,
      warnings_truncated: error.warnings_truncated ?? 0,
    };
  }
  if (error instanceof ApiError && error.statusCode === 400) {
    return {
      errors: errorsFromApiError(error),
      warnings: [],
      coverage: null,
      warnings_truncated: 0,
    };
  }
  return undefined;
}

function detailsText(details: unknown): string | undefined {
  if (details === undefined || details === null || details === '') return undefined;
  return typeof details === 'string' ? details : JSON.stringify(details);
}

function renderError(issue: ContractIssue): string[] {
  const where: string[] = [];
  if (issue.state_id) where.push(`state ${sanitizeText(issue.state_id)}`);
  if (issue.path) where.push(`path ${sanitizeText(issue.path)}`);
  if (issue.config_line !== undefined && issue.config_line !== null) {
    where.push(`line ${sanitizeText(issue.config_line)}`);
  }
  const prefix = where.length > 0 ? `[${where.join(', ')}] ` : '';
  const lines = [`ERROR ${prefix}${sanitizeText(issue.message)}`];
  const details = detailsText(issue.details);
  if (details) lines.push(`  ${sanitizeText(details)}`);
  return lines;
}

function warningLabel(issue: ContractIssue): string {
  if (issue.kind === 'consumer_slot' || issue.kind === 'tool_access_owner_integration') {
    return 'WARNING';
  }
  return issue.outcome ? sanitizeText(issue.outcome) : 'WARNING';
}

function warningText(issue: ContractIssue): string {
  if (issue.kind === 'consumer_slot' && !issue.message) {
    return `Assistant '${sanitizeText(issue.assistant_ref)}': ${sanitizeText(issue.tool_name)} (${sanitizeText(issue.credential_type)}) will use each user's own integration`;
  }
  let text = sanitizeText(issue.message);
  if (issue.kind === 'tool_access_owner_integration' && issue.step_id) {
    text += ` (step ${sanitizeText(issue.step_id)})`;
  }
  return text;
}

function renderWarning(issue: ContractIssue): string[] {
  const where = issue.state_id ? `[state ${sanitizeText(issue.state_id)}] ` : '';
  const lines = [`${warningLabel(issue)} ${where}${warningText(issue)}`];
  const details = detailsText(issue.details);
  if (details) lines.push(`  ${sanitizeText(details)}`);
  return lines;
}

/** Render a report as lines of text. Every server-supplied string is sanitized. */
export function renderReport(report: WorkflowReport): string[] {
  const lines: string[] = [];
  for (const issue of report.errors) lines.push(...renderError(issue));
  for (const issue of report.warnings) lines.push(...renderWarning(issue));
  if (report.warnings_truncated > 0) {
    lines.push(`${report.warnings_truncated} more warnings omitted`);
  }
  if (report.coverage) {
    const { validated_states, total_states, uncovered_state_ids } = report.coverage;
    lines.push(`Coverage: ${validated_states} of ${total_states} states validated`);
    if (uncovered_state_ids && uncovered_state_ids.length > 0) {
      lines.push(`Uncovered states: ${uncovered_state_ids.map(sanitizeText).join(', ')}`);
    }
  }
  return lines;
}

/** The only stdout writer in JSON mode. Callers set process.exitCode, never process.exit. */
export function emitJson(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

/** Text-mode rejection report goes to stderr; JSON mode writes the report to stdout. */
export function printReport(report: WorkflowReport, options: { format?: ReportFormat } = {}): void {
  if (options.format === 'json') {
    emitJson(report);
    return;
  }
  const lines = renderReport(report);
  if (lines.length > 0) process.stderr.write(`${lines.join('\n')}\n`);
}

/** Text-mode report of a successful save/validate goes to stdout. */
export function printSuccessReport(report: WorkflowReport): void {
  const lines = renderReport(report);
  if (lines.length > 0) process.stdout.write(`${lines.join('\n')}\n`);
}
