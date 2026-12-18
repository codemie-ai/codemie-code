import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CHANGES_HEADING } from '@/cli/commands/sdk/assistant-builder/report/page-data.js';
import { getDirname } from '@/utils/paths.js';

const IMPROVER = join(
  getDirname(import.meta.url),
  '..',
  'plugin',
  'skills',
  'codemie-assistant-builder',
  'agents',
  'improver.md',
);

describe('assistant-builder improver change-note format', () => {
  it('keeps the heading the CLI reads for the published page', async () => {
    const text = await readFile(IMPROVER, 'utf-8');
    expect(text.split(/\r?\n/).map((line) => line.trim())).toContain(CHANGES_HEADING);
    expect(text).toContain('read by the CLI');
  });
});
