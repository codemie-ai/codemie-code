import { describe, it, expect } from 'vitest';
import { FLOOR_ENV_VAR, resolveFloorFields } from '../floor-fields.js';

const envWith = (value: string | undefined): NodeJS.ProcessEnv => (value === undefined ? {} : { [FLOOR_ENV_VAR]: value });

describe('resolveFloorFields', () => {
  it('passes the floor counts, CLI states and found tickets through', () => {
    const value = {
      v: 1,
      repo: 'acme/app',
      counts: { flows: { hold: 2, skip: 1 }, prompts: { ask: 3 }, compact: { error: 1 } },
      cli: { glab: 'signed-in', gh: 'missing' },
      found: { typed: { billed: 1, replaced: 0 }, mr: { billed: 2, replaced: 1 } },
    };

    expect(resolveFloorFields(envWith(JSON.stringify(value)))).toEqual({
      floor: {
        v: 1,
        counts: { flows: { hold: 2, skip: 1 }, prompts: { ask: 3 }, compact: { error: 1 } },
        cli: { glab: 'signed-in', gh: 'missing' },
        found: { typed: { billed: 1, replaced: 0 }, mr: { billed: 2, replaced: 1 } },
      },
    });
  });

  it('fills the optional parts with empty values when the floor wrote only the start shape', () => {
    expect(resolveFloorFields(envWith('{"v":1,"repo":"acme/app","counts":{}}'))).toEqual({
      floor: { v: 1, counts: {}, cli: {}, found: {} },
    });
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['not JSON', '{v:1'],
    ['an array', '[1]'],
    ['another version', '{"v":2,"repo":"acme/app","counts":{}}'],
    ['no version', '{"repo":"acme/app","counts":{}}'],
    ['oversized', JSON.stringify({ v: 1, repo: 'acme/app', counts: {}, pad: 'x'.repeat(5000) })],
  ])('adds no field when the value is %s', (_label, value) => {
    expect(resolveFloorFields(envWith(value))).toEqual({});
  });

  it('drops what is not the floor shape: odd keys, outcomes, counts and CLI states', () => {
    const value = {
      v: 1,
      repo: 42,
      counts: {
        flows: { hold: 1, held: 5, skip: -1, ask: 1.5, error: '2' },
        'Bad Key': { hold: 1 },
        reviews: 'many',
        skills: { hold: 0 },
      },
      cli: { glab: 'signed-in', gh: 'token=abc', 'GH CLI': 'missing' },
      found: { typed: { billed: 1, extra: 9 }, read: { replaced: Number.MAX_VALUE } },
      secret: 'drop me',
    };

    expect(resolveFloorFields(envWith(JSON.stringify(value)))).toEqual({
      floor: {
        v: 1,
        counts: { flows: { hold: 1 }, skills: { hold: 0 } },
        cli: { glab: 'signed-in' },
        found: { typed: { billed: 1 } },
      },
    });
  });

  it('passes the start token through when it is a short lowercase token, and drops any other', () => {
    const at = (start: unknown) =>
      resolveFloorFields(envWith(JSON.stringify({ v: 1, repo: 'acme/app', start, counts: {} }))).floor;

    expect(at('k3x9q2ab')).toEqual({ v: 1, start: 'k3x9q2ab', counts: {}, cli: {}, found: {} });
    for (const odd of ['', 'ABC12345', 'a b', 'x'.repeat(33), 42, null]) {
      expect(at(odd)).toEqual({ v: 1, counts: {}, cli: {}, found: {} });
    }
  });

  it('caps the number of keys', () => {
    const counts = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, { hold: 1 }]));
    const fields = resolveFloorFields(envWith(JSON.stringify({ v: 1, repo: 'acme/app', counts })));

    expect(Object.keys(fields.floor?.counts ?? {})).toHaveLength(20);
  });

  // The event already names its repository through the common `repo_remote` (resolveRepoFields), so the
  // producer's own string never crosses: a launcher could put a local path (user name, folders) in it.
  it.each([
    ['a POSIX path', '/home/jane/work/app'],
    ['a Windows path', 'C:\\Users\\jane\\app'],
    ['a home path', '~/app'],
    ['a URL', 'https://gitlab.example.com/acme/app.git'],
    ['a repository name', 'acme/app'],
  ])('never forwards the producer repo (%s)', (_label, repo) => {
    const fields = resolveFloorFields(envWith(JSON.stringify({ v: 1, repo, counts: { flows: { hold: 1 } } })));

    expect(fields.floor).toBeDefined();
    expect(fields.floor).not.toHaveProperty('repo');
    expect(JSON.stringify(fields)).not.toContain(JSON.stringify(repo).slice(1, -1));
  });
});
