import { describe, it, expect } from 'vitest';
import { HEALTH_CHECK_HEADER, signInOriginOfPath } from '../request-origin.js';

describe('signInOriginOfPath', () => {
  it.each([
    '/v1/messages',
    '/v1/chat/completions',
    '/v1/chat/completions?x=1',
    '/v1/completions',
    '/v1/responses',
    '/v1/responses/compact',
    '/v1beta/models/gemini-2.5-pro:generateContent',
    '/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
    '/v1/messages/',
    '/v1/chat/completions/?x=1',
    '/v1/embeddings',
    '/v1/embeddings/',
  ])('treats the model call %s as user-driven', (path) => {
    expect(signInOriginOfPath(path)).toBe('user');
  });

  it.each([
    '/v1/messages/count_tokens',
    '/v1/messages/count_tokens/',
    '/v1/llm_models?include_all=true',
    '/v1/analytics/events',
    '/v1/responses/abc123',
    '/health',
    '',
  ])('treats %s as background', (path) => {
    expect(signInOriginOfPath(path)).toBe('background');
  });

  it('exposes the health-check marker header in lower case', () => {
    expect(HEALTH_CHECK_HEADER).toBe('x-codemie-health-check');
  });
});
