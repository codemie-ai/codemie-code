/**
 * Webhook delivery target for `codemie analytics sync`.
 *
 * POSTs the analytics export as a single JSON attachment to a configured HTTPS webhook URL —
 * the one target `codemie analytics sync` ships to (no per-target grouping, no retry). Any 2xx
 * response resolves; a response above {@link MAX_EXPORT_BYTES} throws `ExportTooLargeError`
 * before any network call; a POST that takes longer than {@link WEBHOOK_TIMEOUT_MS} is aborted;
 * a redirect response or a non-2xx response or a `fetchImpl`
 * rejection becomes a `SyncDeliveryError` with a redacted message (the signed URL query
 * parameter must never leak into it).
 *
 * `sendWebhook` is the free-function seam `run-sync.ts`'s `SyncDeps.send(url, report)` wires to;
 * `WebhookTarget` is its implementation, constructed fresh per call since the URL can change
 * between settings reads.
 */

import { ExportTooLargeError, SyncDeliveryError } from '../../../../../utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { errorMessage } from '../redact.js';
import type { SyncReport } from '../types.js';

export const MAX_EXPORT_BYTES = 70_000_000;

/** The size a run builds each OTLP file to, gzipped: below {@link MAX_EXPORT_BYTES}, which a file is refused above. */
export const OTLP_FILE_BUILD_BYTES = 50_000_000;

/** Upper bound on one POST, so a webhook that accepts the connection but never answers cannot
 * keep the daily job (systemd oneshot / launchd, both without their own limit) running. */
export const WEBHOOK_TIMEOUT_MS = 5 * 60_000;

function deliveryFailureMessage(err: unknown, timeoutMs: number): string {
  if (err instanceof Error && err.name === 'TimeoutError') {
    return `Webhook did not respond within ${timeoutMs / 60_000} minutes`;
  }
  return errorMessage(err);
}

const defaultFetch: typeof fetch = (...args: Parameters<typeof fetch>) => fetch(...args);

/** POSTs one analytics export to one webhook URL. */
export class WebhookTarget {
  readonly id = 'webhook';

  constructor(
    private readonly url: string,
    private readonly fetchImpl: typeof fetch = defaultFetch,
    private readonly timeoutMs: number = WEBHOOK_TIMEOUT_MS
  ) {}

  async deliver(report: SyncReport): Promise<void> {
    if (report.bytes.length > MAX_EXPORT_BYTES) {
      throw new ExportTooLargeError(report.bytes.length, MAX_EXPORT_BYTES);
    }

    const body = JSON.stringify({
      type: 'message',
      attachments: [
        {
          contentType: report.contentType ?? 'application/json',
          name: report.fileName,
          contentBytes: report.bytes.toString('base64'),
        },
      ],
    });

    let response: { ok: boolean; status: number };
    try {
      response = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new SyncDeliveryError(deliveryFailureMessage(err, this.timeoutMs));
    }

    if (!response.ok) {
      throw new SyncDeliveryError(`Webhook delivery failed with status ${response.status}`, response.status);
    }
  }
}

/**
 * POSTs every one of `reports` to `url`, one request per file in order: a file that fails does not stop the ones after
 * it, and once the last was attempted the first error met is thrown (each later one logged at debug level).
 */
export async function sendWebhookFiles(url: string, reports: SyncReport[], fetchImpl?: typeof fetch): Promise<void> {
  const target = new WebhookTarget(url, fetchImpl);
  let first: { error: unknown } | undefined;
  for (const report of reports) {
    try {
      await target.deliver(report);
    } catch (error) {
      if (first) logger.debug('[sync:webhook] file not delivered', ...sanitizeLogArgs({ file: report.fileName, err: errorMessage(error) }));
      else first = { error };
    }
  }
  if (first) throw first.error;
}

/** Convenience wrapper matching `SyncDeps.send` in `run-sync.ts`: POST `report` to `url`. `timeoutMs`
 * defaults to {@link WEBHOOK_TIMEOUT_MS}; the bootstrap wizard's interactive test-send (Task 7)
 * passes a shorter one so a hung flow does not block the terminal for the full 5 minutes. */
export async function sendWebhook(
  url: string,
  report: SyncReport,
  fetchImpl?: typeof fetch,
  timeoutMs?: number
): Promise<void> {
  return new WebhookTarget(url, fetchImpl, timeoutMs).deliver(report);
}
