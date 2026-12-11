import { describe, it, expect } from 'vitest';
import { isClassifierRequest } from '../claude-classifier-usage.detection.js';

describe('claude-classifier-usage.detection', () => {
  describe('isClassifierRequest', () => {
    // Test 1: Classifier sample from task0-findings.md (a)
    // Both real captured classifier calls were identical in shape.
    it('recognizes a classifier call by system-prompt marker + no tools', () => {
      const classifierBody = {
        model: 'claude-sonnet-4-6',
        system: [
          { type: 'text', text: '<some cache-control system block, irrelevant to detection>' },
          {
            type: 'text',
            text: 'You are a security monitor for autonomous AI coding agents. ...(rest of the real prompt, abbreviated in the capture)...',
          },
        ],
        max_tokens: 64,
        stop_sequences: ['</block>'],
        temperature: 0,
      };

      expect(isClassifierRequest(classifierBody)).toBe(true);
    });

    // Test 2: Ordinary call from same session (task0-findings.md (a))
    it('rejects an ordinary tool-use call even with same model', () => {
      const ordinaryBody = {
        model: 'claude-sonnet-4-6',
        system: [
          { type: 'text', text: '<some cache-control system block>' },
          {
            type: 'text',
            text: 'You are a Claude agent, built on Anthropic\'s Claude Agent SDK. ...(rest of the real prompt, abbreviated)...',
          },
        ],
        tools: [
          { name: 'tool1', description: 'Tool 1' },
          { name: 'tool2', description: 'Tool 2' },
          // ... 10 more tools in the real capture, but content doesn't matter
        ],
        max_tokens: 32000,
        stream: true,
      };

      expect(isClassifierRequest(ordinaryBody)).toBe(false);
    });

    // Test 3: Ordinary shape with same model id as classifier
    // This proves the detector is driven entirely by body shape (system prompt + no tools),
    // not by model name. The classifier always runs on the session's main model, so a
    // model check could never distinguish the two.
    it('rejects an ordinary body even with identical model id to classifier', () => {
      const ordinaryWithClassifierModel = {
        model: 'claude-sonnet-4-6', // Same model id as classifier sample
        system: [
          { type: 'text', text: '<some cache-control system block>' },
          {
            type: 'text',
            text: 'You are a Claude agent, built on Anthropic\'s Claude Agent SDK. ...(rest of the real prompt)...',
          },
        ],
        tools: [{ name: 'tool', description: 'A tool' }],
        max_tokens: 32000,
        stream: true,
      };

      expect(isClassifierRequest(ordinaryWithClassifierModel)).toBe(false);
    });

    // Edge case: Security monitor marker present, but tools array is non-empty
    // The marker alone is not sufficient; both signals must be present.
    it('rejects a body with security-monitor marker but non-empty tools array', () => {
      const withMarkerAndTools = {
        model: 'claude-sonnet-4-6',
        system: [
          { type: 'text', text: '<cache-control>' },
          {
            type: 'text',
            text: 'You are a security monitor for autonomous AI coding agents. Some prompt text.',
          },
        ],
        tools: [{ name: 'some_tool', description: 'A tool' }],
        max_tokens: 64,
      };

      expect(isClassifierRequest(withMarkerAndTools)).toBe(false);
    });

    // Edge case: No system field at all
    it('returns false when system field is missing', () => {
      const noSystemField = {
        model: 'claude-sonnet-4-6',
        max_tokens: 64,
      };

      expect(isClassifierRequest(noSystemField)).toBe(false);
    });

    // Edge case: Empty system array
    it('returns false when system array is empty', () => {
      const emptySystemArray = {
        model: 'claude-sonnet-4-6',
        system: [],
        max_tokens: 64,
      };

      expect(isClassifierRequest(emptySystemArray)).toBe(false);
    });

    // Edge case: system is not an array (malformed)
    it('returns false when system is not an array', () => {
      const systemNotArray = {
        model: 'claude-sonnet-4-6',
        system: 'some string',
        max_tokens: 64,
      };

      expect(isClassifierRequest(systemNotArray)).toBe(false);
    });

    // Edge case: tools is an empty array (explicitly empty, not absent)
    it('recognizes classifier call when tools is an empty array', () => {
      const withEmptyToolsArray = {
        model: 'claude-sonnet-4-6',
        system: [
          { type: 'text', text: '<cache>' },
          {
            type: 'text',
            text: 'You are a security monitor for autonomous AI coding agents.',
          },
        ],
        max_tokens: 64,
        tools: [],
      };

      expect(isClassifierRequest(withEmptyToolsArray)).toBe(true);
    });

    // Edge case: tools is undefined (not present in body)
    it('recognizes classifier call when tools is undefined', () => {
      const withUndefinedTools = {
        model: 'claude-sonnet-4-6',
        system: [
          { type: 'text', text: '<cache>' },
          {
            type: 'text',
            text: 'You are a security monitor for autonomous AI coding agents.',
          },
        ],
        max_tokens: 64,
        tools: undefined,
      };

      expect(isClassifierRequest(withUndefinedTools)).toBe(true);
    });

    // Edge case: system array element has no text field
    it('returns false when system array element has no text field', () => {
      const noTextField = {
        model: 'claude-sonnet-4-6',
        system: [
          { type: 'text', text: '<cache>' },
          { type: 'text' }, // Missing text field
        ],
        max_tokens: 64,
      };

      expect(isClassifierRequest(noTextField)).toBe(false);
    });

    // Edge case: text field is not a string
    it('returns false when system text field is not a string', () => {
      const textNotString = {
        model: 'claude-sonnet-4-6',
        system: [
          { type: 'text', text: '<cache>' },
          { type: 'text', text: 123 }, // Not a string
        ],
        max_tokens: 64,
      };

      expect(isClassifierRequest(textNotString)).toBe(false);
    });
  });
});
