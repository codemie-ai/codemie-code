/**
 * `codemie msgraph` is part of the real root program, and help and completion pick it up from the live
 * command tree without any edit to related-commands.ts or the completion model.
 * @group unit
 */

import { describe, expect, it } from 'vitest';
import { createProgram } from '@/cli/program.js';
import { generate } from '@/cli/completion/index.js';
import { applyRelatedHelp } from '@/cli/related-commands.js';

describe('msgraph registration', () => {
  it('adds msgraph to the root program with a description', () => {
    const msgraph = createProgram().commands.find((c) => c.name() === 'msgraph');
    expect(msgraph).toBeDefined();
    expect(msgraph?.description()).toMatch(/Microsoft/);
  });

  it('lists the contract flags in help (CR-010)', () => {
    const msgraph = createProgram().commands.find((c) => c.name() === 'msgraph');
    const flags = (group: string, command: string): string[] =>
      (msgraph?.commands.find((c) => c.name() === group)?.commands.find((c) => c.name() === command)?.options ?? []).map((o) => o.long ?? '');
    expect(flags('mail', 'send')).toContain('--bcc');
    expect(flags('mail', 'draft')).toEqual(expect.arrayContaining(['--bcc', '--html']));
    expect(msgraph?.commands.find((c) => c.name() === 'search')?.options.map((o) => o.long)).toContain('--in');
    expect(flags('calendar', 'create')).toContain('--title');
    expect(flags('teams', 'read')).toContain('--days');
    expect(flags('teams', 'channel')).toEqual(expect.arrayContaining(['--days', '--replies']));
    expect(flags('teams', 'post')).toContain('--subject');
    expect(flags('meetings', 'list')).toContain('--subject');
  });

  it('is offered by bash completion', () => {
    expect(generate('bash', createProgram())).toContain('msgraph');
  });

  it('does not break the related-commands walk', () => {
    expect(() => applyRelatedHelp(createProgram())).not.toThrow();
  });
});
