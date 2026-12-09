/**
 * CLI Help Command Integration Test
 *
 * Tests the 'codemie --help' command by executing it directly
 * and verifying its output and behavior.
 *
 * Performance: Command executed once in beforeAll, validated multiple times
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { createCLIRunner } from '../../helpers/index.js';
import { setupTestIsolation } from '../../helpers/test-isolation.js';

const cli = createCLIRunner();

describe('Help Command', () => {
  // Setup isolated CODEMIE_HOME for this test suite
  setupTestIsolation();

  let helpOutput: string;

  beforeAll(() => {
    helpOutput = cli.run('--help');
  });

  it('should display help information', () => {
    // Should show usage information
    expect(helpOutput).toMatch(/Usage|Commands|Options/i);
  });

  it('should show available commands', () => {
    // Should list main commands
    expect(helpOutput).toMatch(/setup|install|list|doctor/i);
  });

  // Hosted apps — guards the codemie-sdk bump to ^0.1.702 (AC-53): the built CLI
  // still loads, and the hosted-apps group and the existing sdk groups are all registered.
  describe('codemie sdk hosted-apps and existing sdk groups', () => {
    const HOSTED_SUBCOMMANDS = ['list', 'get', 'download', 'deploy', 'activate', 'update', 'delete', 'cancel', 'uploads'];
    const EXISTING_SDK_GROUPS: Array<[group: string, subcommand: string]> = [
      ['assistants', 'list'],
      ['workflows', 'list'],
      ['datasources', 'list'],
      ['integrations', 'list'],
      ['skills', 'list'],
      ['users', 'me'],
    ];

    /** A subcommand is listed on its own line of the "Commands:" section, indented by two spaces. */
    function listsCommand(output: string, name: string): boolean {
      return new RegExp(`^ {2}${name}\\b`, 'm').test(output);
    }

    // @case manage-hosted-apps-sdk-codemie_TC_001
    it('lists every hosted-apps subcommand', () => {
      const output = cli.run('sdk hosted-apps --help');

      const missing = HOSTED_SUBCOMMANDS.filter((name) => !listsCommand(output, name));
      expect(missing).toEqual([]);
    });

    // @case manage-hosted-apps-sdk-codemie_TC_001
    it('shows the deploy options and no idempotency option', () => {
      const output = cli.run('sdk hosted-apps deploy --help');

      for (const option of ['--app <id>', '--activate', '--spa', '--no-spa', '--dry-run', '--json', '--timeout <seconds>']) {
        expect(output).toContain(option);
      }
      expect(output).not.toMatch(/idempoten/i);
    });

    // @case manage-hosted-apps-sdk-codemie_TC_001
    it.each(EXISTING_SDK_GROUPS)('still loads `codemie sdk %s` and lists its subcommands', (group, subcommand) => {
      const result = cli.runSilent(`sdk ${group} --help`);

      expect(result.exitCode).toBe(0);
      expect(result.output).toMatch(/^Commands:/m);
      expect(listsCommand(result.output, subcommand)).toBe(true);
    });
  });
});
