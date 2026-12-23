import { describe, expect, it } from 'vitest';
import { gzipSync } from 'node:zlib';
import type { IncomingMessage } from 'http';
import {
  MAX_ERROR_BODY_BYTES,
  decodeErrorBody,
  isAzureRouteCandidate,
  readRequestModel,
} from '../azure-openai-shared.js';

function responseWith(encoding?: string): IncomingMessage {
  return { headers: encoding ? { 'content-encoding': encoding } : {} } as unknown as IncomingMessage;
}

describe('azure-openai-shared', () => {
  describe('decodeErrorBody', () => {
    it('returns an unencoded body untouched', async () => {
      const body = Buffer.from('plain');
      expect(await decodeErrorBody(responseWith(), body)).toBe(body);
    });

    it('decodes gzip and a gzip, identity list', async () => {
      const gz = gzipSync(Buffer.from('{"error":"x"}'));
      expect((await decodeErrorBody(responseWith('gzip'), gz))?.toString()).toBe('{"error":"x"}');
      expect((await decodeErrorBody(responseWith('gzip, identity'), gz))?.toString()).toBe('{"error":"x"}');
    });

    it('returns undefined for a corrupt body, an unsupported encoding and an oversize output', async () => {
      expect(await decodeErrorBody(responseWith('gzip'), Buffer.from('not gzip'))).toBeUndefined();
      expect(await decodeErrorBody(responseWith('zstd'), Buffer.from('x'))).toBeUndefined();
      const big = gzipSync(Buffer.alloc(MAX_ERROR_BODY_BYTES + 1024, 'a'));
      expect(await decodeErrorBody(responseWith('gzip'), big)).toBeUndefined();
    });
  });

  describe('readRequestModel', () => {
    it('strips the azure-openai/ prefix and trims', () => {
      expect(readRequestModel(Buffer.from('{"model":" azure-openai/gpt-x "}'))).toBe('gpt-x');
      expect(readRequestModel(Buffer.from('{"model":"claude-sonnet-5@default"}'))).toBe('claude-sonnet-5@default');
    });

    it('returns undefined for no body, invalid JSON, a missing or blank model', () => {
      expect(readRequestModel(null)).toBeUndefined();
      expect(readRequestModel(Buffer.from('not json'))).toBeUndefined();
      expect(readRequestModel(Buffer.from('{}'))).toBeUndefined();
      expect(readRequestModel(Buffer.from('{"model":"  "}'))).toBeUndefined();
      expect(readRequestModel(Buffer.from('null'))).toBeUndefined();
    });
  });

  describe('isAzureRouteCandidate', () => {
    it('accepts a full candidate and rejects partial ones', () => {
      expect(isAzureRouteCandidate({ harnessWire: 'chat', azureWire: 'responses', transport: 'v1', bridged: true })).toBe(true);
      expect(isAzureRouteCandidate({ harnessWire: 'chat', azureWire: 'chat', transport: 'v1' })).toBe(false);
      expect(isAzureRouteCandidate(null)).toBe(false);
    });
  });
});
