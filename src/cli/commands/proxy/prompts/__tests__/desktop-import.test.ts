import { beforeEach, describe, expect, it, vi } from 'vitest';

const promptMock = vi.hoisted(() => vi.fn());

vi.mock('inquirer', () => ({ default: { prompt: promptMock } }));

import {
  buildCategoryMessage,
  buildSourceMessage,
  confirmCategory,
  parseImportOption,
  pickSource,
} from '../desktop-import.js';
import { ConfigurationError } from '@/utils/errors.js';
import { IMPORT_NOTHING } from '../../connectors/desktop-import.js';

function hasControlCharacter(text: string): boolean {
  return Array.from(text).some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
  });
}

describe('desktop import prompt messages', () => {
  it('strips control characters from a hostile name in the category message', () => {
    const message = buildCategoryMessage('mcp', ['Evil\u001b[2J name']);
    expect(hasControlCharacter(message)).toBe(false);
    expect(message).toContain('Evil[2J name');
  });

  it('says that none of the user\'s own profiles is applied, and what the last choice does', () => {
    const message = buildSourceMessage(['Work', 'Home']);
    expect(message).toContain('none of your own profiles is applied');
    expect(message).not.toContain('none is applied');
  });

  it('strips control characters from the names of the source message', () => {
    const message = buildSourceMessage(['Work\u0007\nprofile', 'Other']);
    expect(hasControlCharacter(message)).toBe(false);
  });

  it('caps the length of a hostile name', () => {
    const message = buildCategoryMessage('settings', ['x'.repeat(5000)]);
    expect(message.length).toBeLessThan(400);
  });

  it('caps how many names one message lists', () => {
    const names = Array.from({ length: 50 }, (_, index) => `server-${index}`);
    const message = buildCategoryMessage('mcp', names);
    expect(message).toContain('server-0');
    expect(message).not.toContain('server-49');
    expect(message).toContain('more');
  });

  it.each([
    ['mcp', 'MCP servers'],
    ['plugins', 'plugin marketplaces'],
    ['settings', 'settings'],
  ] as const)('names the %s category in plain words', (category, words) => {
    expect(buildCategoryMessage(category, ['one'])).toContain(words);
  });
});

describe('desktop import prompts', () => {
  beforeEach(() => {
    promptMock.mockReset();
  });

  it('pickSource returns the chosen name exactly as given, so the caller can map it back', async () => {
    promptMock.mockResolvedValue({ answer: 'Work' });
    const names = ['Work', 'Home'];
    await expect(pickSource(names)).resolves.toBe('Work');
    const question = promptMock.mock.calls[0][0][0];
    expect(question.type).toBe('list');
    expect(question.choices.map((choice: { value: string }) => choice.value)).toEqual([...names, IMPORT_NOTHING]);
  });

  it('pickSource offers a last "Import nothing" choice whose value is IMPORT_NOTHING', async () => {
    promptMock.mockResolvedValue({ answer: IMPORT_NOTHING });
    await expect(pickSource(['Work', 'Home'])).resolves.toBe(IMPORT_NOTHING);
    const { choices } = promptMock.mock.calls[0][0][0];
    expect(choices).toHaveLength(3);
    expect(choices[2]).toEqual({ name: 'Import nothing', value: IMPORT_NOTHING });
  });

  it('shows a hostile choice name cleaned while keeping the value the caller gave', async () => {
    promptMock.mockResolvedValue({ answer: 'x' });
    await pickSource(['A\u001b[2Jb']);
    const [choice] = promptMock.mock.calls[0][0][0].choices;
    expect(hasControlCharacter(choice.name)).toBe(false);
    expect(choice.value).toBe('A\u001b[2Jb');
  });

  it('confirmCategory returns the answer', async () => {
    promptMock.mockResolvedValueOnce({ answer: true }).mockResolvedValueOnce({ answer: false });
    await expect(confirmCategory('mcp', ['a'])).resolves.toBe(true);
    await expect(confirmCategory('plugins', ['a'])).resolves.toBe(false);
  });

  it.each(['ExitPromptError', 'AbortPromptError'])('a closed prompt (%s) returns null', async (name) => {
    const closed = Object.assign(new Error('closed'), { name });
    promptMock.mockRejectedValue(closed);
    await expect(pickSource(['a', 'b'])).resolves.toBeNull();
    await expect(confirmCategory('mcp', ['a'])).resolves.toBeNull();
  });

  it('rethrows any other prompt error', async () => {
    promptMock.mockRejectedValue(new Error('boom'));
    await expect(confirmCategory('mcp', ['a'])).rejects.toThrow('boom');
  });
});

describe('parseImportOption', () => {
  it('passes all and none through', () => {
    expect(parseImportOption('all')).toBe('all');
    expect(parseImportOption('none')).toBe('none');
  });

  it('parses a comma list, trimming, ignoring case and repeats', () => {
    expect(parseImportOption('mcp, Plugins,mcp')).toEqual(['mcp', 'plugins']);
    expect(parseImportOption('settings')).toEqual(['settings']);
  });

  it('rejects an unknown category with a ConfigurationError listing the valid values', () => {
    expect(() => parseImportOption('bogus')).toThrow(ConfigurationError);
    expect(() => parseImportOption('mcp,bogus')).toThrow(/mcp, plugins, settings, all, none/);
  });

  it('does not echo control characters of a hostile value', () => {
    try {
      parseImportOption('bad\u001b[2J');
      expect.unreachable('should throw');
    } catch (error) {
      expect(hasControlCharacter((error as Error).message)).toBe(false);
    }
  });

  it.each(['', ' ', ',', 'all,mcp', 'none,settings'])('rejects %j', (value) => {
    expect(() => parseImportOption(value)).toThrow(ConfigurationError);
  });
});
