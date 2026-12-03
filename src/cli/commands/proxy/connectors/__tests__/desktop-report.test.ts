/**
 * The final report of the Claude Desktop connect: what was imported, what collided, what was skipped.
 * @group unit
 */
import { describe, it, expect } from 'vitest';
import { pluginLossLine, reportLines } from '../desktop-report.js';
import type { ComposeResult } from '../desktop-import.js';

function composed(overrides: Partial<ComposeResult> = {}): ComposeResult {
  return {
    shape: {},
    imported: { mcp: [], marketplaces: [], settings: [] },
    skipped: [],
    collisions: [],
    addedHosts: [],
    ...overrides,
  };
}

describe('reportLines', () => {
  it('says 0 imported and how many were already present when every accepted MCP server collided', () => {
    const collisions: ComposeResult['collisions'] = [
      { name: 'Notion', with: 'bundled' },
      { name: 'heroes', with: 'org' },
      { name: 'Slack', with: 'bundled' },
    ];
    const lines = reportLines('cm-1', { label: 'Work' }, composed({ collisions }), collisions);

    expect(lines.join('\n')).toContain('MCP servers: 0 imported, 3 already present');
    const collisionLines = lines.filter((line) => line.startsWith('Name collision:'));
    expect(collisionLines).toHaveLength(1);
    for (const name of ['Notion', 'heroes', 'Slack']) expect(collisionLines[0]).toContain(`"${name}"`);
  });

  it('keeps the single-collision wording and does not claim 0 imported when servers were imported', () => {
    const collisions: ComposeResult['collisions'] = [{ name: 'Heroes', with: 'org' }];
    const lines = reportLines('cm-1', { label: 'Work' }, composed({ imported: { mcp: ['mine'], marketplaces: [], settings: [] }, collisions }), collisions);
    const text = lines.join('\n');

    expect(text).not.toContain('0 imported');
    expect(text).toContain('"Heroes"');
    expect(text).toContain('organisation');
    expect(lines.filter((line) => line.startsWith('Name collision:'))).toHaveLength(1);
  });

  it('lists at most 12 collided names, then says how many more', () => {
    const collisions: ComposeResult['collisions'] = Array.from({ length: 15 }, (_, index) => ({ name: `srv${index}`, with: 'bundled' as const }));
    const line = reportLines('cm-1', { label: 'Work' }, composed({ collisions }), collisions).find((entry) => entry.startsWith('Name collision:')) ?? '';

    expect(line).toContain('"srv11"');
    expect(line).not.toContain('"srv12"');
    expect(line).toContain('and 3 more');
  });

  it('keeps the all-empty line when nothing was imported and nothing collided', () => {
    expect(reportLines('cm-1', { label: 'Work' }, composed(), []).join('\n')).toContain('Imported nothing from "Work"');
  });
});

describe('pluginLossLine', () => {
  it('names what is lost and the key facts of the sync and the restore', () => {
    const line = pluginLossLine(['acme/plugins', 'pluginX']);

    expect(line).toContain('acme/plugins, pluginX');
    expect(line).toContain('uninstalls');
    expect(line).toContain('next sync');
    expect(line).toContain('not reinstalled');
    expect(line).not.toContain('auto_install');
  });
});
