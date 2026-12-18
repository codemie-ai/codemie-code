import { describe, it, expect } from 'vitest';
import { renderHint, shellArg } from '../hint.js';

describe('renderHint', () => {
  it('renders the command variant', () => {
    expect(renderHint({ reason: 'Daemon stopped', command: 'codemie proxy start' })).toBe(
      'Daemon stopped — run: codemie proxy start'
    );
  });

  it('renders the action variant', () => {
    expect(renderHint({ reason: 'Config is invalid', action: 'fix or delete it' })).toBe(
      'Config is invalid — fix or delete it'
    );
  });

  it('prefers the command when both are given', () => {
    expect(renderHint({ reason: 'r', command: 'c', action: 'a' })).toBe('r — run: c');
  });

  it('returns the reason unchanged when there is no command or action', () => {
    expect(renderHint({ reason: 'Nothing to do' })).toBe('Nothing to do');
  });
});

describe('shellArg', () => {
  it('prints a plain value as is on every platform', () => {
    expect(shellArg('https://host.example/path', 'linux')).toBe('https://host.example/path');
    expect(shellArg('https://host.example/path', 'win32')).toBe('https://host.example/path');
  });

  it('single-quotes a value with metacharacters on POSIX, closing and reopening around an embedded quote', () => {
    expect(shellArg("https://h.example/a b?x=1&y='z'", 'darwin')).toBe(`'https://h.example/a b?x=1&y='\\''z'\\'''`);
  });

  it('double-quotes a value with metacharacters on Windows, keeping a %XX escape', () => {
    expect(shellArg('https://h.example/a b?x=1&y=%2F', 'win32')).toBe('"https://h.example/a b?x=1&y=%2F"');
  });

  it.each([
    ['a double quote', 'https://h.example/"x"'],
    ['a cmd.exe variable', 'https://h.example/%USERNAME%'],
    ['a PowerShell variable', 'https://h.example/$env:USERNAME'],
    ['a PowerShell escape', 'https://h.example/`n'],
    ['a delayed-expansion mark', 'https://h.example/!x!'],
  ])('answers nothing on Windows for a value with %s, which no quoting passes through unchanged', (_name, value) => {
    expect(shellArg(value, 'win32')).toBeUndefined();
  });

  it('keeps those values on POSIX, single-quoted', () => {
    expect(shellArg('https://h.example/$HOME', 'linux')).toBe("'https://h.example/$HOME'");
  });
});
