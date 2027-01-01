import { describe, it, expect } from 'vitest';
import {
  CODEMIE_ENDPOINTS,
  CLI_ANALYTICS_BASE,
  CLI_ANALYTICS_SUFFIX,
} from '../sso.http-client.js';

describe('CLI analytics routes', () => {
  const base = 'https://host.example.com/api';

  it('keeps the base path', () => {
    expect(CLI_ANALYTICS_BASE).toBe('/v1/analytics/cli-analytics');
  });

  it.each([
    ['event-hooks', CODEMIE_ENDPOINTS.CLI_ANALYTICS_EVENT_HOOKS],
    ['metrics', CODEMIE_ENDPOINTS.CLI_ANALYTICS_METRICS],
    ['logs', CODEMIE_ENDPOINTS.CLI_ANALYTICS_LOGS],
    ['traces', CODEMIE_ENDPOINTS.CLI_ANALYTICS_TRACES],
  ] as const)('base + CLI_ANALYTICS_BASE + the %s suffix equals the endpoint constant', (key, endpoint) => {
    expect(`${base}${CLI_ANALYTICS_BASE}${CLI_ANALYTICS_SUFFIX[key]}`).toBe(base + endpoint);
  });

  it('builds the classification-policy url', () => {
    expect(`${base}${CLI_ANALYTICS_BASE}${CLI_ANALYTICS_SUFFIX['classification-policy']}`).toBe(
      `${base}/v1/analytics/cli-analytics/classification-policy`
    );
  });

  it('keeps the endpoint constant values', () => {
    expect(CODEMIE_ENDPOINTS.CLI_ANALYTICS_LOGS).toBe('/v1/analytics/cli-analytics/logs');
    expect(Object.keys(CLI_ANALYTICS_SUFFIX).sort()).toEqual(
      ['classification-policy', 'event-hooks', 'logs', 'metrics', 'traces']
    );
  });
});
