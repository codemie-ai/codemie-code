import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mergeHookRecordFields, resolveSessionHookFields, resolveSessionCwd, invalidateSessionHookFieldsCache } from '../claude-classifier-usage.cwd.js';
import * as copilotUsageSpool from '../otlp-spool/copilot-usage-spool.js';

vi.mock('../otlp-spool/copilot-usage-spool.js');

describe('mergeHookRecordFields', () => {
  it('merges cwd from a single event', () => {
    const result = mergeHookRecordFields([{ cwd: '/a' }]);
    expect(result).toEqual({ cwd: '/a' });
  });

  it('overwrites cwd with new_cwd when both are present', () => {
    const result = mergeHookRecordFields([{ cwd: '/a' }, { new_cwd: '/b' }]);
    expect(result.cwd).toBe('/b');
  });

  it('keeps new_cwd over the same event cwd, and ignores an empty cwd', () => {
    expect(mergeHookRecordFields([{ cwd: '/a', new_cwd: '/b' }]).cwd).toBe('/b');
    expect(mergeHookRecordFields([{ cwd: '/a' }, { cwd: '' }]).cwd).toBe('/a');
  });

  it('includes TEMPLATE_FIELDS in the result', () => {
    const result = mergeHookRecordFields([
      { user_email: 'a@b.com', identity_source: 'jwt', schema_version: 2 },
    ]);
    expect(result).toMatchObject({
      user_email: 'a@b.com',
      identity_source: 'jwt',
      schema_version: 2,
    });
  });

  it('applies last-write-wins for TEMPLATE_FIELDS', () => {
    const result = mergeHookRecordFields([
      { user_email: 'old@b.com' },
      { user_email: 'new@b.com' },
    ]);
    expect(result.user_email).toBe('new@b.com');
  });

  it('ignores fields not in TEMPLATE_FIELDS and not cwd/new_cwd', () => {
    const result = mergeHookRecordFields([
      { type: 'agent.session.start', random_field: 'x', user_email: 'test@b.com' },
    ]);
    expect(result).toMatchObject({ user_email: 'test@b.com' });
    expect(result).not.toHaveProperty('type');
    expect(result).not.toHaveProperty('random_field');
  });

  it('applies last-write-wins for cwd and new_cwd', () => {
    const result = mergeHookRecordFields([
      { cwd: '/a' },
      { new_cwd: '/b' },
      { cwd: '/c' },
    ]);
    // cwd '/a' is set first, then overwritten by new_cwd '/b', then overwritten by cwd '/c'
    expect(result.cwd).toBe('/c');
  });
});

describe('resolveSessionHookFields and caching', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateSessionHookFieldsCache('s1');
    invalidateSessionHookFieldsCache('s2');
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns undefined when listHookRecords returns empty array', async () => {
    vi.mocked(copilotUsageSpool.listHookRecords).mockResolvedValue([]);
    const result = await resolveSessionHookFields('s1');
    expect(result).toBeUndefined();
  });

  it('caches results and does not call listHookRecords again within TTL', async () => {
    vi.mocked(copilotUsageSpool.listHookRecords).mockResolvedValue([]);

    // First call
    await resolveSessionHookFields('s1');
    expect(vi.mocked(copilotUsageSpool.listHookRecords)).toHaveBeenCalledTimes(1);

    // Second call within TTL
    await resolveSessionHookFields('s1');
    expect(vi.mocked(copilotUsageSpool.listHookRecords)).toHaveBeenCalledTimes(1);
  });

  it('invalidates cache and re-reads on invalidateSessionHookFieldsCache', async () => {
    vi.mocked(copilotUsageSpool.listHookRecords).mockResolvedValue([]);

    // First call
    await resolveSessionHookFields('s1');
    expect(vi.mocked(copilotUsageSpool.listHookRecords)).toHaveBeenCalledTimes(1);

    // Invalidate
    invalidateSessionHookFieldsCache('s1');

    // Call again
    await resolveSessionHookFields('s1');
    expect(vi.mocked(copilotUsageSpool.listHookRecords)).toHaveBeenCalledTimes(2);
  });

  it('updates mock and returns new data after invalidation', async () => {
    vi.mocked(copilotUsageSpool.listHookRecords).mockResolvedValue([]);

    const result1 = await resolveSessionHookFields('s1');
    expect(result1).toBeUndefined();

    // Invalidate and update mock
    invalidateSessionHookFieldsCache('s1');
    vi.mocked(copilotUsageSpool.listHookRecords).mockResolvedValue([{ cwd: '/a' }]);

    const result2 = await resolveSessionHookFields('s1');
    expect(result2).toMatchObject({ cwd: '/a' });
  });

  it('caches per session ID independently', async () => {
    vi.mocked(copilotUsageSpool.listHookRecords)
      .mockResolvedValueOnce([{ cwd: '/s1-path' }])
      .mockResolvedValueOnce([{ cwd: '/s2-path' }]);

    const result1 = await resolveSessionHookFields('s1');
    const result2 = await resolveSessionHookFields('s2');

    expect(result1?.cwd).toBe('/s1-path');
    expect(result2?.cwd).toBe('/s2-path');
    expect(vi.mocked(copilotUsageSpool.listHookRecords)).toHaveBeenCalledTimes(2);

    // Calling again should use cache
    const result1Again = await resolveSessionHookFields('s1');
    expect(result1Again?.cwd).toBe('/s1-path');
    expect(vi.mocked(copilotUsageSpool.listHookRecords)).toHaveBeenCalledTimes(2);
  });
});

describe('resolveSessionCwd', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateSessionHookFieldsCache('s1');
  });

  it('returns cwd when present', async () => {
    vi.mocked(copilotUsageSpool.listHookRecords).mockResolvedValue([{ cwd: '/test-path' }]);
    const result = await resolveSessionCwd('s1');
    expect(result).toBe('/test-path');
  });

  it('returns undefined when fields are undefined', async () => {
    vi.mocked(copilotUsageSpool.listHookRecords).mockResolvedValue([]);
    const result = await resolveSessionCwd('s1');
    expect(result).toBeUndefined();
  });

  it('returns undefined when cwd is empty string', async () => {
    vi.mocked(copilotUsageSpool.listHookRecords).mockResolvedValue([{ cwd: '' }]);
    const result = await resolveSessionCwd('s1');
    expect(result).toBeUndefined();
  });
});
