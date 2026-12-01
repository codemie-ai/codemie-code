/**
 * The base of the name of every file `codemie analytics sync` delivers, the OTLP files and the JSON report alike.
 */
import { createHash } from 'node:crypto';
import { emailSlug } from '../report/report-generator.js';
import { formatUtcDate } from './window.js';

/**
 * `codemie-analytics-<slug>-<hash8>-<UTC date>`: the slug of the lowercased email, the first 8 hex digits of SHA-256 of
 * the lowercased email, a line feed and the installation id, and the run's UTC date. Two developers whose emails share
 * a slug, or two machines of one developer, never write one name. `installationId` is read once; its error is thrown.
 */
export async function exportBaseName(email: string, now: Date, installationId: () => Promise<string>): Promise<string> {
  const lowered = email.toLowerCase();
  const hash8 = createHash('sha256').update(`${lowered}\n${await installationId()}`).digest('hex').slice(0, 8);
  return `codemie-analytics-${emailSlug(lowered)}-${hash8}-${formatUtcDate(now)}`;
}
