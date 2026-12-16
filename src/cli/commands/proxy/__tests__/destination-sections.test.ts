import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AnalyticsCollection } from '@/cli/commands/shared/analytics-collection/types.js';

const background = vi.hoisted(() => ({ current: {} as Partial<AnalyticsCollection> }));
const modeCalls = vi.hoisted(() => [] as unknown[][]);

vi.mock('@/cli/commands/shared/analytics-collection/resolve.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/cli/commands/shared/analytics-collection/resolve.js')>();
  return {
    ...actual,
    backgroundCollection: async () => background.current,
    collectionMode: (...args: Parameters<typeof actual.collectionMode>) => {
      modeCalls.push(args);
      return actual.collectionMode(...args);
    },
  };
});
vi.mock('../analytics-project-report.js', () => ({
  analyticsProjectSections: vi.fn(async () => []),
  printAnalyticsProjectSections: vi.fn(),
}));

const { localDoctorOf, guardedLocal, printLocalFindings, printLocalSections } = await import('../doctor/destination-sections.js');

const sections = async () => [{ title: 'Local', rows: [{ status: 'ok' as const, message: 'fine' }] }];
const sessionLines = async () => ({ lines: [], lookbackDays: 7, unread: false, unreadMessage: null });

beforeEach(() => {
  modeCalls.length = 0;
});

describe('doctor and proxy status read the collection mode table', () => {
  it('doctor: a local collection is the local doctor, decided by collectionMode', async () => {
    background.current = { kind: 'local', doctorSections: sections, sessionLines };
    expect(await guardedLocal([])).not.toBeNull();
    expect(modeCalls).toContainEqual(['local', null]);
  });

  it('doctor: a backend collection is never the local doctor, whatever members it carries', async () => {
    background.current = { kind: 'backend', doctorSections: sections, sessionLines };
    expect(await localDoctorOf()).toBeNull();
    expect(modeCalls).toContainEqual(['backend', null]);
  });

  it('proxy status (stopped): prints local findings only for the local mode', async () => {
    background.current = { kind: 'backend', doctorSections: sections, sessionLines };
    expect(await printLocalFindings('  ')).toBe(false);
    background.current = { kind: 'local', doctorSections: sections, sessionLines };
    expect(await printLocalFindings('  ')).toBe(true);
    expect(modeCalls).toEqual([['backend', null], ['local', null]]);
  });

  it('proxy status (running): prints local sections only for the local mode', async () => {
    background.current = { kind: 'backend', doctorSections: sections, sessionLines };
    expect(await printLocalSections([], '  ')).toBe(false);
    background.current = { kind: 'local', doctorSections: sections, sessionLines };
    expect(await printLocalSections([], '  ')).toBe(true);
    expect(modeCalls).toEqual([['backend', null], ['local', null]]);
  });
});
