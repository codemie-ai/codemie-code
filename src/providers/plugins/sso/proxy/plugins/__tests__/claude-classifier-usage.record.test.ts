/**
 * Classifier-usage event builder and idempotency check.
 *
 * Records auto-mode classifier calls as `agent.usage.request` events with
 * `is_classifier_call: true` marker. Dedup checks the marker plus request_id,
 * never bare event type, so an ordinary unmarked usage record for the same
 * session is never mistaken for an already-recorded classifier call (AR-5).
 * @group unit
 */

import { describe, it, expect, vi } from 'vitest';
import { buildClassifierUsageEvent, isClassifierUsageRecorded } from '../claude-classifier-usage.record.js';

// Mock listHookRecords for isClassifierUsageRecorded tests
vi.mock('../otlp-spool/copilot-usage-spool.js');

describe('claude-classifier-usage.record', () => {
  describe('buildClassifierUsageEvent', () => {
    it('test 1: templateFields provided — template values copied exactly, not fallback', () => {
      const result = buildClassifierUsageEvent({
        sessionId: 's1',
        requestId: 'req_1',
        model: 'litellm-backend-id',
        modelRaw: 'claude-sonnet-4-6',
        usage: {
          inputTokens: 107,
          outputTokens: 7,
          cacheReadTokens: 0,
          cacheCreation5mTokens: 0,
          cacheCreation1hTokens: 33171,
        },
        stopReason: 'stop_sequence',
        isApiError: false,
        timestamp: '2026-12-11T00:00:00.000Z',
        templateFields: {
          user_email: 'a@b.com',
          developer_name: 'a@b.com',
          identity_source: 'jwt',
          codemie_project_name: 'p',
          git_branch: 'main',
          cwd: '/x',
          schema_version: 2,
        },
        fallbackEmail: 'fallback@b.com',
      });

      expect(result.user_email).toBe('a@b.com');
      expect(result.developer_name).toBe('a@b.com');
      expect(result.identity_source).toBe('jwt');
      expect(result.codemie_project_name).toBe('p');
      expect(result.git_branch).toBe('main');
      expect(result.cwd).toBe('/x');
      expect(result.schema_version).toBe(2);
      expect(result.model).toBe('litellm-backend-id');
      expect(result.model_raw).toBe('claude-sonnet-4-6');
      expect(result.input_tokens).toBe(107);
      expect(result.output_tokens).toBe(7);
      expect(result.cache_read_tokens).toBe(0);
      expect(result.cache_creation_1h_tokens).toBe(33171);
      expect(result.stop_reason).toBe('stop_sequence');
      expect(result.is_api_error).toBe(false);
      expect(result.is_classifier_call).toBe(true);
      expect(result.event_id).toBeDefined();
      expect(typeof result.event_id).toBe('string');
    });

    it('test 2: templateFields undefined — fallback email + identity_source: jwt', () => {
      const result = buildClassifierUsageEvent({
        sessionId: 's1',
        requestId: 'req_1',
        model: 'litellm-backend-id',
        modelRaw: 'claude-sonnet-4-6',
        usage: {
          inputTokens: 107,
          outputTokens: 7,
          cacheReadTokens: 0,
          cacheCreation5mTokens: 0,
          cacheCreation1hTokens: 33171,
        },
        stopReason: 'stop_sequence',
        isApiError: false,
        timestamp: '2026-12-11T00:00:00.000Z',
        templateFields: undefined,
        fallbackEmail: 'fallback@b.com',
      });

      expect(result.user_email).toBe('fallback@b.com');
      expect(result.developer_name).toBe('fallback@b.com');
      expect(result.identity_source).toBe('jwt');
    });

    it('test 3: templateFields empty object — fallback email + identity_source: jwt', () => {
      const result = buildClassifierUsageEvent({
        sessionId: 's1',
        requestId: 'req_1',
        model: 'litellm-backend-id',
        modelRaw: 'claude-sonnet-4-6',
        usage: {
          inputTokens: 107,
          outputTokens: 7,
          cacheReadTokens: 0,
          cacheCreation5mTokens: 0,
          cacheCreation1hTokens: 33171,
        },
        stopReason: 'stop_sequence',
        isApiError: false,
        timestamp: '2026-12-11T00:00:00.000Z',
        templateFields: {},
        fallbackEmail: 'fallback@b.com',
      });

      expect(result.user_email).toBe('fallback@b.com');
      expect(result.developer_name).toBe('fallback@b.com');
      expect(result.identity_source).toBe('jwt');
    });

    it('test 3b: templateFields carries only identity_source — user_email/developer_name from it are NOT clobbered by fallback', () => {
      const result = buildClassifierUsageEvent({
        sessionId: 's1',
        requestId: 'req_1',
        model: 'litellm-backend-id',
        modelRaw: 'claude-sonnet-4-6',
        usage: {
          inputTokens: 107,
          outputTokens: 7,
          cacheReadTokens: 0,
          cacheCreation5mTokens: 0,
          cacheCreation1hTokens: 33171,
        },
        stopReason: 'stop_sequence',
        isApiError: false,
        timestamp: '2026-12-11T00:00:00.000Z',
        templateFields: {
          user_email: 'a@b.com',
          developer_name: 'a@b.com',
          // identity_source intentionally omitted — a partial templateFields.
        },
        fallbackEmail: 'fallback@b.com',
      });

      // The fallback must only fire when NONE of the three came from templateFields.
      // Here two of three did, so neither must be overwritten with fallbackEmail.
      expect(result.user_email).toBe('a@b.com');
      expect(result.developer_name).toBe('a@b.com');
    });

    it('test 4: is_classifier_call always true', () => {
      const result = buildClassifierUsageEvent({
        sessionId: 's1',
        requestId: 'req_1',
        model: 'litellm-backend-id',
        modelRaw: 'claude-sonnet-4-6',
        usage: {
          inputTokens: 107,
          outputTokens: 7,
          cacheReadTokens: 0,
          cacheCreation5mTokens: 0,
          cacheCreation1hTokens: 33171,
        },
        stopReason: 'stop_sequence',
        isApiError: false,
        timestamp: '2026-12-11T00:00:00.000Z',
        templateFields: undefined,
        fallbackEmail: 'fallback@b.com',
      });

      expect(result.is_classifier_call).toBe(true);
    });

    it('test 5: event_id deterministic — same input produces same event_id', () => {
      const input = {
        sessionId: 's1',
        requestId: 'req_1',
        model: 'litellm-backend-id',
        modelRaw: 'claude-sonnet-4-6',
        usage: {
          inputTokens: 107,
          outputTokens: 7,
          cacheReadTokens: 0,
          cacheCreation5mTokens: 0,
          cacheCreation1hTokens: 33171,
        },
        stopReason: 'stop_sequence',
        isApiError: false,
        timestamp: '2026-12-11T00:00:00.000Z',
        templateFields: undefined,
        fallbackEmail: 'fallback@b.com',
      };

      const result1 = buildClassifierUsageEvent(input);
      const result2 = buildClassifierUsageEvent(input);

      expect(result1.event_id).toBe(result2.event_id);
    });

    it('test 5b: event_id differs when requestId changes', () => {
      const input1 = {
        sessionId: 's1',
        requestId: 'req_1',
        model: 'litellm-backend-id',
        modelRaw: 'claude-sonnet-4-6',
        usage: {
          inputTokens: 107,
          outputTokens: 7,
          cacheReadTokens: 0,
          cacheCreation5mTokens: 0,
          cacheCreation1hTokens: 33171,
        },
        stopReason: 'stop_sequence',
        isApiError: false,
        timestamp: '2026-12-11T00:00:00.000Z',
        templateFields: undefined,
        fallbackEmail: 'fallback@b.com',
      };

      const input2 = {
        ...input1,
        requestId: 'req_2',
      };

      const result1 = buildClassifierUsageEvent(input1);
      const result2 = buildClassifierUsageEvent(input2);

      expect(result1.event_id).not.toBe(result2.event_id);
    });

    it('test 6: isClassifierUsageRecorded — classifier call already recorded', async () => {
      const { listHookRecords } = await import('../otlp-spool/copilot-usage-spool.js');
      vi.mocked(listHookRecords).mockResolvedValueOnce([
        { type: 'agent.usage.request', is_classifier_call: true, request_id: 'req_1' },
      ]);

      const result = await isClassifierUsageRecorded('s1', 'req_1');

      expect(result).toBe(true);
    });

    it('test 6b: isClassifierUsageRecorded — different request_id not found', async () => {
      const { listHookRecords } = await import('../otlp-spool/copilot-usage-spool.js');
      vi.mocked(listHookRecords).mockResolvedValueOnce([
        { type: 'agent.usage.request', is_classifier_call: true, request_id: 'req_1' },
      ]);

      const result = await isClassifierUsageRecorded('s1', 'req_2');

      expect(result).toBe(false);
    });

    it('test 7 (AR-5): isClassifierUsageRecorded — ordinary unmarked record not mistaken for classifier call', async () => {
      const { listHookRecords } = await import('../otlp-spool/copilot-usage-spool.js');
      vi.mocked(listHookRecords).mockResolvedValueOnce([
        { type: 'agent.usage.request', request_id: 'req_1' }, // No is_classifier_call field
      ]);

      const result = await isClassifierUsageRecorded('s1', 'req_1');

      expect(result).toBe(false);
    });
  });
});
