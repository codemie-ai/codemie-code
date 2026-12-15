import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('@/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { branchToSend, isReductionOnForDirectory } from '../reduction-decision.js';

let home: string;
let work: string;
let prev: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'reduction-decision-home-'));
  work = mkdtempSync(join(tmpdir(), 'reduction-decision-work-'));
  prev = process.env.CODEMIE_HOME;
  process.env.CODEMIE_HOME = home;
});
afterEach(() => {
  if (prev === undefined) delete process.env.CODEMIE_HOME; else process.env.CODEMIE_HOME = prev;
  rmSync(home, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

function flaggedProject(): string {
  const project = join(work, 'flagged');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(join(project, '.codemie'));
  writeFileSync(join(project, '.codemie', 'codemie-cli.config.json'), JSON.stringify({ analytics: { promptReduction: true } }));
  mkdirSync(join(project, 'packages', 'x'), { recursive: true });
  return project;
}

describe('reduction decision for a working directory', () => {
  it('is off for a plain folder with nothing on', async () => {
    expect(await isReductionOnForDirectory(work)).toBe(false);
    expect(await branchToSend('feature/acme-EPMCDME-1', work)).toBe('feature/acme-EPMCDME-1');
  });

  it('follows a committed project flag from a subfolder up to the repository root', async () => {
    const project = flaggedProject();
    expect(await isReductionOnForDirectory(join(project, 'packages', 'x'))).toBe(true);
    expect(await branchToSend('feature/acme-EPMCDME-1', join(project, 'packages', 'x'))).toBe('EPMCDME-1');
  });

  it('follows the global setting', async () => {
    writeFileSync(join(home, 'codemie-cli.config.json'), JSON.stringify({ analytics: { promptReduction: true } }));
    expect(await branchToSend('my-private-branch', work)).toBe('REDACTED:BRANCH');
  });

  it('reduces a folder that is gone only when some project opted in', async () => {
    const gone = join(work, 'gone');
    expect(await isReductionOnForDirectory(gone)).toBe(false);
    writeFileSync(join(home, 'analytics-reduction-projects.json'), JSON.stringify(['/work/other']));
    expect(await isReductionOnForDirectory(gone)).toBe(true);
  });

  it('passes an empty branch through', async () => {
    flaggedProject();
    expect(await branchToSend(undefined, work)).toBeUndefined();
    expect(await branchToSend('', work)).toBe('');
  });
});
