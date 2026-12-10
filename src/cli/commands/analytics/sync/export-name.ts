/**
 * The base of the names of the files `codemie analytics sync run` delivers — the JSON report's and the OTLP files' —
 * built here alone: the email's slug, a hash of the email and the machine's installation id, and the UTC date, so two
 * emails of one slug and two machines of one developer never write one name.
 */
import { createHash } from 'node:crypto';
import { ConfigurationError, getErrorMessage } from '@/utils/errors.js';
import { getInstallationId, installationIdPath } from '@/utils/config.js';
import { emailSlug } from '../report/report-generator.js';
import { formatUtcDate } from './window.js';

const REMEDY = 'Remove the file and the next run makes a new id.';

/**
 * `codemie-analytics-<slug of the lowercased email>-<first 8 hex of SHA-256 of lower(email) + "\n" + id>-<UTC date>`.
 * The id is taken trimmed; one that is empty or blank throws a `ConfigurationError` naming the id file: no name is
 * built without it.
 */
export function exportBaseName(email: string, now: Date, installationId: string): string {
  const id = installationId.trim();
  if (id === '') {
    throw new ConfigurationError(`The installation id in ${installationIdPath()} is empty. ${REMEDY}`);
  }
  const lower = email.toLowerCase();
  const hash = createHash('sha256').update(`${lower}\n${id}`).digest('hex').slice(0, 8);
  return `codemie-analytics-${emailSlug(lower)}-${hash}-${formatUtcDate(now)}`;
}

/** The machine's installation id for a run's names; a file that cannot be read throws a `ConfigurationError` naming it. */
export async function exportInstallationId(read: () => Promise<string> = getInstallationId): Promise<string> {
  try {
    return await read();
  } catch (err) {
    const reason = getErrorMessage(err);
    throw new ConfigurationError(`The installation id in ${installationIdPath()} cannot be read (${reason}). ${REMEDY}`);
  }
}
