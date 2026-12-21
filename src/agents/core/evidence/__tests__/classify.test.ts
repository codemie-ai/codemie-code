import { describe, it, expect } from 'vitest';
import { classify, workConsentRequired, type SessionClass } from '../classify.js';
import { routedViaCodemie } from '../routing.js';

describe('classify', () => {
  it('a session routed via CodeMie is codemie, any other is unknown', () => {
    expect(classify(true)).toBe('codemie');
    expect(classify(false)).toBe('unknown');
  });

  it('a native session through the live local proxy daemon classifies as codemie', () => {
    const r = routedViaCodemie({
      env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:4001', ANTHROPIC_AUTH_TOKEN: 'gw' },
      codemieProvider: true,
      profileBaseUrl: 'https://llm.example.com',
      profileName: 'p',
      localProxy: { url: 'http://127.0.0.1:4001', targetUrl: 'https://llm.example.com', profile: 'p' },
    });
    expect(classify(r.routed)).toBe('codemie');
  });
});

describe('workConsentRequired', () => {
  it.each<[SessionClass, string | undefined, boolean]>([
    ['unknown', 'subscription', true],
    ['unknown', 'api_based', false],
    ['unknown', 'unknown', false],
    ['unknown', undefined, false],
    ['codemie', 'subscription', false],
    ['codemie', 'api_based', false],
  ])('class %s with funding %s: %s', (cls, funding, required) => {
    expect(workConsentRequired(cls, funding)).toBe(required);
  });
});
