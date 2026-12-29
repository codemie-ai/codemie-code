import { describe, it, expect } from 'vitest';
import type { Command } from 'commander';
import { createAnalyticsCommand, parseFilterOptions } from '../index.js';
import { projectFilterLabel } from '../project-filter.js';
import { redactPayloadPerSession, REDACTED_PROJECT_FILTER } from '../report/redact.js';
import type { ReportPayload } from '../report/types.js';

/** Run the real command's option parsing only (no action) and return the parsed options. */
function parseOptions(args: string[]): { project?: string[] } {
  const command: Command = createAnalyticsCommand();
  command.exitOverride();
  command.action(() => undefined);
  command.parse(args, { from: 'user' });
  return command.opts();
}

describe('analytics --project option', () => {
  it('marks --project as repeatable in the help', () => {
    const help = createAnalyticsCommand().helpInformation();
    const entry = help.slice(help.indexOf('--project'), help.indexOf('--agent')).replace(/\s+/g, ' ');
    expect(entry).toContain('(repeatable)');
  });

  it('collects repeated --project values in order into the filter', () => {
    const options = parseOptions(['--project', '/a', '--project', '/b']);
    expect(options.project).toEqual(['/a', '/b']);
    expect(parseFilterOptions(options).projectPattern).toEqual(['/a', '/b']);
  });

  it('treats an empty --project as no filter', () => {
    const options = parseOptions(['--project', '']);
    // commander substitutes '' when the collector returns undefined; it must still mean "no filter".
    expect(options.project?.length ?? 0).toBe(0);
    expect(parseFilterOptions(options).projectPattern).toBeUndefined();
    expect(projectFilterLabel(options.project)).toBe('all');
  });

  // @case analytics-repeated-project-option_TC_006
  it('keeps analytics view --project single-valued', () => {
    const view = createAnalyticsCommand().commands.find((command) => command.name() === 'view');
    expect(view).toBeDefined();

    const help = view!.helpInformation();
    const entry = help.slice(help.indexOf('--project'), help.indexOf('--branch')).replace(/\s+/g, ' ');
    expect(entry).toContain('--project <path>');
    expect(entry).not.toContain('(repeatable)');

    // Parse a repeated --project through the real command: the later value replaces the earlier one.
    view!.exitOverride();
    view!.action(() => undefined);
    view!.parse(['--input', 'export.json', '--project', '/a', '--project', '/b'], { from: 'user' });
    expect(view!.opts().project).toBe('/b');
    expect(Array.isArray(view!.opts().project)).toBe(false);
  });

  it('redacts a multi-pattern project filter label', async () => {
    const payload = {
      meta: { projectFilter: projectFilterLabel(['/a', '/b']) },
      sessions: [],
    } as unknown as ReportPayload;
    const out = await redactPayloadPerSession(payload, { redact: true } as never);
    expect(out.meta.projectFilter).toBe(REDACTED_PROJECT_FILTER);
  });
});
