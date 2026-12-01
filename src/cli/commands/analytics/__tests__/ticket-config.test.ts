import { describe, it, expect, vi } from 'vitest';
import {
  resolveTicketKeyConfig,
  keyPatternProblem,
  parsePrefixList,
  readTicketSettings,
  TICKET_KEY_PATTERN_ENV,
  TICKET_PROJECTS_ENV,
} from '../ticket-config.js';
import { buildTicketEvidence, extractKeys, extractPromptMarkers } from '../ticket-evidence.js';

describe('resolveTicketKeyConfig', () => {
  it('returns undefined when nothing is configured', () => {
    expect(resolveTicketKeyConfig({})).toBeUndefined();
    expect(resolveTicketKeyConfig({ flags: {}, env: {}, settings: {} })).toBeUndefined();
  });

  it('prefers flags over env over settings, per field', () => {
    const env = { [TICKET_PROJECTS_ENV]: 'ENV', [TICKET_KEY_PATTERN_ENV]: 'ENV-\\d+' };
    const settings = { projects: ['SET'], keyPattern: 'SET-\\d+', ignorePrefixes: ['ABC'] };

    const fromFlags = resolveTicketKeyConfig({ flags: { ticketProjects: 'flag', ticketKeyPattern: 'FLAG-\\d+' }, env, settings });
    expect([...(fromFlags?.projects ?? [])]).toEqual(['FLAG']);
    expect(fromFlags?.keyPattern).toBe('FLAG-\\d+');

    const fromEnv = resolveTicketKeyConfig({ env, settings });
    expect([...(fromEnv?.projects ?? [])]).toEqual(['ENV']);
    expect(fromEnv?.keyPattern).toBe('ENV-\\d+');

    const fromSettings = resolveTicketKeyConfig({ settings });
    expect([...(fromSettings?.projects ?? [])]).toEqual(['SET']);
    expect(fromSettings?.keyPattern).toBe('SET-\\d+');
    expect([...(fromSettings?.ignorePrefixes ?? [])]).toEqual(['ABC']);
  });

  it('ignores an invalid pattern with one warning and never throws', () => {
    const warn = vi.fn();
    const config = resolveTicketKeyConfig({ flags: { ticketKeyPattern: '([' }, settings: { keyPattern: 'OK-\\d+' }, warn });
    expect(config).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('rejects a too-long, empty-matching or nested-quantifier pattern', () => {
    expect(keyPatternProblem('A'.repeat(201))).toMatch(/longer than 200/);
    expect(keyPatternProblem('A{0,3}')).toMatch(/empty/);
    expect(keyPatternProblem('(A+)+-\\d+')).toMatch(/nested/);
    expect(keyPatternProblem('(AU|EPMCDME)-\\d+')).toBeUndefined();
  });
});

describe('prefix lists and settings', () => {
  it('normalizes and drops invalid prefixes', () => {
    expect(parsePrefixList(' au, EPMCDME ,,1x,a-b')).toEqual(['AU', 'EPMCDME']);
    expect(parsePrefixList(['au', 5, null])).toEqual(['AU']);
  });

  it('keeps only well-shaped tickets settings', () => {
    expect(readTicketSettings(undefined)).toBeUndefined();
    expect(readTicketSettings('x')).toBeUndefined();
    expect(readTicketSettings({ keyPattern: 5, projects: 'AU', ignorePrefixes: ['abc', 7] })).toEqual({ ignorePrefixes: ['ABC'] });
    expect(readTicketSettings({ keyPattern: 'AU-\\d+', projects: ['au'] })).toEqual({ keyPattern: 'AU-\\d+', projects: ['AU'] });
  });
});

describe('configured key detection', () => {
  it('leaves the default behaviour unchanged without a config', () => {
    expect(extractKeys('AU-1 and ABC-2 gpt-4', undefined, undefined)).toEqual(['AU-1', 'ABC-2']);
  });

  it('matches non-default shapes with a custom pattern', () => {
    const config = { keyPattern: 'PROJ_[A-Z]+#\\d+' };
    expect(extractKeys('see PROJ_X#12 and AU-1', undefined, config)).toEqual(['PROJ_X#12']);
  });

  it('filters by the allowlist and extends the denylist', () => {
    expect(extractKeys('AU-1 EPMCDME-2 OTHER-3', undefined, { projects: new Set(['AU', 'EPMCDME']) })).toEqual(['AU-1', 'EPMCDME-2']);
    expect(extractKeys('AU-1 ABC-2', undefined, { ignorePrefixes: new Set(['ABC']) })).toEqual(['AU-1']);
  });

  it('applies the config to markers and to the evidence builder', () => {
    const config = { projects: new Set(['AU']) };
    expect(extractPromptMarkers('[ticket: OTHER-1, au-2]', config)).toEqual(['AU-2']);
    const evidence = buildTicketEvidence(
      { prompts: ['AU-1 OTHER-2'], toolCalls: [{ name: 'bash', command: 'git checkout -b feature/OTHER-3-AU-4' }], turnBranches: [] },
      config
    );
    expect(evidence.promptMentions).toEqual(['AU-1']);
    expect(evidence.cliMarkers).toEqual(['AU-4']);
  });
});
