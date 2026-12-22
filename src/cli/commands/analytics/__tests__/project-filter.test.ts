import { describe, it, expect } from 'vitest';
import { collectProject, projectFilterLabel } from '../project-filter.js';

describe('collectProject', () => {
  it('accumulates repeated values in order', () => {
    expect(collectProject('v2', collectProject('v1'))).toEqual(['v1', 'v2']);
  });

  it.each([
    ['', undefined, undefined],
    ['', ['a'], ['a']],
    ['a', undefined, ['a']],
  ])('collectProject(%j, %j) returns %j, never an empty list', (value, previous, expected) => {
    expect(collectProject(value, previous)).toEqual(expected);
  });
});

describe('projectFilterLabel', () => {
  it.each([
    [undefined, 'all'],
    [[], 'all'],
    [['/a'], '/a'],
    [['/a', '/b'], '/a, /b'],
  ])('labels %j as %j', (patterns, expected) => {
    expect(projectFilterLabel(patterns)).toBe(expected);
  });
});
