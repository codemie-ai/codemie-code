import { describe, expect, it } from 'vitest';
import { backendCollection } from '../backend.js';
import { BackendPolicy } from '@/agents/core/collection-policy.js';
import { ensureOtlpProxy } from '../../../proxy/otlp-cold-start.js';
import { backgroundDestination } from '../destination.js';

describe('backendCollection', () => {
  const collection = backendCollection();

  it('collects under BackendPolicy, reports to the background destination and launches with ensureOtlpProxy', () => {
    expect(collection.hookPolicy()).toBeInstanceOf(BackendPolicy);
    expect(collection.destination).toBe(backgroundDestination);
    expect(collection.launcher).toBe(ensureOtlpProxy);
  });
});
