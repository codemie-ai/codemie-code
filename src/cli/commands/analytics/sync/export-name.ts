/**
 * The base of the name of every file `codemie analytics sync` delivers, the OTLP files and the JSON report alike.
 */
import { createHash } from 'node:crypto';
import { INSTALLATION_ID_PATH } from '@/utils/config.js';
import { ConfigurationError } from '@/utils/errors.js';
import { emailSlug } from '../report/report-generator.js';
import { formatUtcDate } from './window.js';

/**
 * `codemie-analytics-<slug>-<hash8>-<UTC date>`: the slug of the lowercased email, the first 8 hex digits of SHA-256 of
 * the lowercased email, a line feed and the installation id, and the run's UTC date. Two developers whose emails share
 * a slug, or two machines of one developer, never write one name. `installationId` is read once; its error is thrown.
 * An empty or blank id throws a `ConfigurationError`: the hash of the email alone would be a second name for the machine.
 */
export async function exportBaseName(email: string, now: Date, installationId: () => Promise<string>): Promise<string> {
  const lowered = email.toLowerCase();
  const id = (await installationId()).trim();
  if (id === '') {
    throw new ConfigurationError(`The installation id is empty: remove ${INSTALLATION_ID_PATH} before the next run.`);
  }
  const hash8 = createHash('sha256').update(`${lowered}\n${id}`).digest('hex').slice(0, 8);
  return `codemie-analytics-${emailSlug(lowered)}-${hash8}-${formatUtcDate(now)}`;
}
