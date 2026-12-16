import { describe, expect, it, vi } from 'vitest';

import { ExportTooLargeError, SyncDeliveryError } from '../../../../../utils/errors.js';
import {
  MAX_EXPORT_BYTES,
  OTLP_FILE_BUILD_BYTES,
  WEBHOOK_TIMEOUT_MS,
  WebhookTarget,
  sendWebhook,
  sendWebhookFiles,
} from '../targets/webhook-target.js';

describe('WebhookTarget', () => {
  it('resolves on a 2xx response and sends the expected request shape', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 202 });
    const target = new WebhookTarget('https://example.invalid/hook?sig=FAKE', fetchImpl);

    const bytes = Buffer.from('{"a":1}');
    await expect(target.deliver({ fileName: 'report.json', bytes })).resolves.toBeUndefined();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://example.invalid/hook?sig=FAKE');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({ 'content-type': 'application/json' });

    const body = JSON.parse(init.body);
    expect(body).toEqual({
      type: 'message',
      attachments: [
        {
          contentType: 'application/json',
          name: 'report.json',
          contentBytes: bytes.toString('base64'),
        },
      ],
    });
  });

  it('throws SyncDeliveryError with status on a non-2xx response', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    const target = new WebhookTarget('https://example.invalid/hook?sig=FAKE', fetchImpl);

    await expect(target.deliver({ fileName: 'report.json', bytes: Buffer.from('{}') })).rejects.toSatisfy(
      (err: unknown) => err instanceof SyncDeliveryError && err.status === 500
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('redacts the signature from a fetch rejection message', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new Error('network failure for sig=FAKESIG'));
    const target = new WebhookTarget('https://example.invalid/hook?sig=FAKESIG', fetchImpl);

    await expect(target.deliver({ fileName: 'report.json', bytes: Buffer.from('{}') })).rejects.toSatisfy(
      (err: unknown) => {
        if (!(err instanceof SyncDeliveryError)) return false;
        return !err.message.includes('FAKESIG');
      }
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('bounds the POST with a timeout signal', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const target = new WebhookTarget('https://example.invalid/hook?sig=FAKE', fetchImpl);

    await target.deliver({ fileName: 'report.json', bytes: Buffer.from('{}') });

    expect(fetchImpl.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it('maps a timeout abort to SyncDeliveryError naming the timeout', async () => {
    const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    const fetchImpl = vi.fn().mockRejectedValue(timeout);
    const target = new WebhookTarget('https://example.invalid/hook?sig=FAKE', fetchImpl);

    await expect(target.deliver({ fileName: 'report.json', bytes: Buffer.from('{}') })).rejects.toSatisfy(
      (err: unknown) => err instanceof SyncDeliveryError && /did not respond within 5 minutes/.test(err.message)
    );
  });

  it('bounds the POST with WEBHOOK_TIMEOUT_MS by default', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const spy = vi.spyOn(AbortSignal, 'timeout');
    const target = new WebhookTarget('https://example.invalid/hook?sig=FAKE', fetchImpl);

    await target.deliver({ fileName: 'report.json', bytes: Buffer.from('{}') });

    expect(spy).toHaveBeenCalledWith(WEBHOOK_TIMEOUT_MS);
  });

  it('honors a custom timeoutMs passed to the constructor', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const spy = vi.spyOn(AbortSignal, 'timeout');
    const target = new WebhookTarget('https://example.invalid/hook?sig=FAKE', fetchImpl, 30_000);

    await target.deliver({ fileName: 'report.json', bytes: Buffer.from('{}') });

    expect(spy).toHaveBeenCalledWith(30_000);
  });

  it('honors a custom timeoutMs passed to sendWebhook', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    const spy = vi.spyOn(AbortSignal, 'timeout');

    await sendWebhook('https://example.invalid/hook?sig=FAKE', { fileName: 'report.json', bytes: Buffer.from('{}') }, fetchImpl, 30_000);

    expect(spy).toHaveBeenCalledWith(30_000);
  });

  it('throws ExportTooLargeError above the size limit without calling fetch', async () => {
    const fetchImpl = vi.fn();
    const target = new WebhookTarget('https://example.invalid/hook?sig=FAKE', fetchImpl);

    const bytes = Buffer.alloc(MAX_EXPORT_BYTES + 1);
    await expect(target.deliver({ fileName: 'report.json', bytes })).rejects.toSatisfy(
      (err: unknown) => err instanceof ExportTooLargeError
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('sendWebhookFiles', () => {
  const URL = 'https://example.invalid/hook?sig=FAKE';
  /** The attachment of each request the stand-in webhook received, in order. */
  const attachments = (fetchImpl: ReturnType<typeof vi.fn>) =>
    fetchImpl.mock.calls.map(([, init]) => JSON.parse((init as { body: string }).body).attachments[0] as Record<string, string>);

  it('posts one request per file in order, each with its own content type', async () => {
    const fetchImpl = vi.fn().mockResolvedValue({ ok: true, status: 202 });

    await sendWebhookFiles(URL, [
      { fileName: 'a.otlp.jsonl.gz', bytes: Buffer.from([1]), contentType: 'application/gzip' },
      { fileName: 'a.report.json', bytes: Buffer.from('{}') },
    ], fetchImpl);

    expect(attachments(fetchImpl).map(({ name, contentType }) => [name, contentType])).toEqual([
      ['a.otlp.jsonl.gz', 'application/gzip'],
      ['a.report.json', 'application/json'],
    ]);
  });

  it('a failed file does not stop the rest; the first error is thrown at the end', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockResolvedValueOnce({ ok: true, status: 202 });

    const error = await sendWebhookFiles(URL, [
      { fileName: 'p1', bytes: Buffer.from('1') },
      { fileName: 'p2', bytes: Buffer.from('2') },
      { fileName: 'p3', bytes: Buffer.from('3') },
    ], fetchImpl).catch((err: unknown) => err);

    expect(attachments(fetchImpl).map(({ name }) => name)).toEqual(['p1', 'p2', 'p3']);
    expect(error).toBeInstanceOf(SyncDeliveryError);
    expect((error as SyncDeliveryError).status).toBe(500);
  });

  it('keeps the two sizes: a file is built to 50 000 000 bytes and refused above 70 000 000', () => {
    expect(OTLP_FILE_BUILD_BYTES).toBe(50_000_000);
    expect(MAX_EXPORT_BYTES).toBe(70_000_000);
  });
});
