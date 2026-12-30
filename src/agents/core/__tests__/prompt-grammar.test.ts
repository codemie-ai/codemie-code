import { describe, it, expect } from 'vitest';
import { stripDesktopWrappers } from '../prompt-grammar.js';

const systemNotification =
  '<system_notification> Reminder: rename the session with `rename_session`. </system_notification>';
const sourceJson = '<app_user_message_source_json>{"source":"user","id":"m1"}</app_user_message_source_json>';
const sourceSentence = 'This reference identifies this direct user message and its metadata.';

describe('stripDesktopWrappers', () => {
  describe('leading desktop blocks', () => {
    it.each([
      ['workspace block', '<copilot_tauri_workspace>\nBranch fields.\n</copilot_tauri_workspace>\nFix the bug'],
      ['unknown copilot_* block', '<copilot_future_context>\ninternal\n</copilot_future_context>\nFix the bug'],
      ['current_datetime block', '<current_datetime>2026-11-13T12:00:00+02:00</current_datetime>\nFix the bug'],
      ['branch_rename_request block', '<branch_rename_request>\nRename.\n</branch_rename_request>\nFix the bug'],
    ])('removes a leading %s', (_name, input) => {
      expect(stripDesktopWrappers(input)).toBe('Fix the bug');
    });

    it('removes several leading blocks in a row', () => {
      const input =
        '<copilot_tauri_workspace>a</copilot_tauri_workspace>\n<copilot_working_context>b</copilot_working_context>\n' +
        '<copilot_artifacts>c</copilot_artifacts>\nFix the bug';
      expect(stripDesktopWrappers(input)).toBe('Fix the bug');
    });
  });

  describe('attached folder line (Desktop 1.4.3)', () => {
    it.each([
      ['POSIX path', 'Attached folder: /Users/dev/qa-16523-plain\nFix the bug'],
      ['home-relative path', 'Attached folder: ~/proj\nFix the bug'],
      ['path without colon', 'Attached folder /Users/dev/proj\nFix the bug'],
      ['plural label', 'Attached folders: /Users/dev/proj\nFix the bug'],
      ['quoted path', 'Attached folder "/Users/dev/my proj"\nFix the bug'],
      ['Windows path with spaces', String.raw`Attached folder: C:\Users\dev\my proj` + '\nFix the bug'],
      ['CRLF line ending', 'Attached folder: /Users/dev/proj\r\nFix the bug'],
      ['blank line before the text', 'Attached folder: /Users/dev/proj\n\nFix the bug'],
    ])('removes the line for a %s', (_name, input) => {
      expect(stripDesktopWrappers(input)).toBe('Fix the bug');
    });

    it('removes several folder lines', () => {
      expect(stripDesktopWrappers('Attached folder: /a\nAttached folder: /b\nFix the bug')).toBe('Fix the bug');
    });

    it('removes the folder line and the blocks around it in either order', () => {
      const block = '<copilot_working_context>x</copilot_working_context>';
      expect(stripDesktopWrappers(`${block}\nAttached folder: ~/proj\nFix the bug`)).toBe('Fix the bug');
      expect(stripDesktopWrappers(`Attached folder: ~/proj\n${block}\nFix the bug`)).toBe('Fix the bug');
    });

    it.each([
      ['prose without a path', 'Attached folder structure looks wrong, fix it'],
      ['a path with prose on the same line and no newline', 'Attached folder: /tmp is what I used, why empty?'],
      ['a home path with prose and no newline', 'Attached folder ~/x has no files, list them'],
      ['a folder phrase after the text', 'Fix the bug\nAttached folder: /Users/dev/proj\n'],
    ])('keeps %s', (_name, input) => {
      expect(stripDesktopWrappers(input)).toBe(input.trim());
    });
  });

  describe('trailing desktop blocks', () => {
    it('removes a trailing <system_notification> reminder', () => {
      expect(stripDesktopWrappers(`Read notes.txt. ${systemNotification}`)).toBe('Read notes.txt.');
    });

    it('removes the source-json block and the plain text Desktop 1.4.3 adds after it', () => {
      expect(stripDesktopWrappers(`Read notes.txt.\n${sourceJson}\n${sourceSentence}`)).toBe('Read notes.txt.');
    });

    it('removes a truncated, unclosed source-json block', () => {
      expect(stripDesktopWrappers('Read notes.txt.\n<app_user_message_source_json>{"source":"us')).toBe('Read notes.txt.');
    });

    it('removes a reminder, the source-json block and its text together', () => {
      expect(stripDesktopWrappers(`Do it\n${systemNotification}\n${sourceJson}\n${sourceSentence}`)).toBe('Do it');
    });

    it.each([
      ['a newline', '\n'],
      ['a blank line', '\n\n'],
      ['an indented line', '\n  '],
    ])('removes a <canvas-context> block that starts after %s, with its metadata', (_name, separator) => {
      const input = `Reply BRAVO.${separator}<canvas-context>\nterminal: zsh\n</canvas-context>\ncwd=/x`;
      expect(stripDesktopWrappers(input)).toBe('Reply BRAVO.');
    });

    it('removes an unclosed <canvas-context> block that starts its own line', () => {
      expect(stripDesktopWrappers('Reply BRAVO.\n<canvas-context>\nterminal: zsh')).toBe('Reply BRAVO.');
    });

    it('removes a complete <canvas-context> block at the end of the same line', () => {
      expect(stripDesktopWrappers('Reply BRAVO. <canvas-context>terminal</canvas-context>')).toBe('Reply BRAVO.');
    });

    it('removes a CRLF-separated tail', () => {
      expect(stripDesktopWrappers(`Fix it\r\n${sourceJson}\r\n${sourceSentence}`)).toBe('Fix it');
    });
  });

  describe("user's own text", () => {
    it.each([
      ['<canvas-context> inside a line', 'How do I parse <canvas-context> tags in my app? thanks'],
      ['<app_user_message_source_json> inside a line', 'Why is <app_user_message_source_json> emitted? Explain.'],
      ['a hyphenated lookalike tag', 'see <canvas-context-x> thing'],
      ['a <canvas-context> block at the very start', '<canvas-context>x</canvas-context>\nFix bug'],
      ['a mid-text <system_notification> block', 'What is <system_notification>x</system_notification> for? Please explain'],
      ['an unclosed <system_notification> mention', 'See <system_notification>'],
      ['a leading-only tag written at the end', 'Explain this: <copilot_artifacts>x</copilot_artifacts>'],
      ['other XML-style tags', 'Explain <div> tags in HTML'],
    ])('keeps %s', (_name, input) => {
      expect(stripDesktopWrappers(input)).toBe(input);
    });

    it('keeps a mid-text mention and still removes the real reminder after it', () => {
      const input = `What is <system_notification>x</system_notification> for?\n${systemNotification}`;
      expect(stripDesktopWrappers(input)).toBe('What is <system_notification>x</system_notification> for?');
    });

    it('keeps a story id the user wrote before the tail and drops one that only appears inside it', () => {
      expect(stripDesktopWrappers(`EPMCDME-16523 check: reply with ok\n${sourceJson}`)).toBe(
        'EPMCDME-16523 check: reply with ok'
      );
      expect(stripDesktopWrappers('reply with ok\n<canvas-context>cwd=/qa-16018/chat1</canvas-context>')).toBe(
        'reply with ok'
      );
    });
  });

  describe('combined desktop context', () => {
    it('reduces a full Desktop 1.4.3 prompt to the user text', () => {
      const input =
        '<copilot_tauri_workspace>\nBranch fields.\n</copilot_tauri_workspace>\n' +
        'Attached folder: /Users/dev/qa-16523-plain\n' +
        `QA16523_DESKTOP_P1. Read notes.txt and reply with its first line only.\n${sourceJson}\n${sourceSentence}`;
      expect(stripDesktopWrappers(input)).toBe('QA16523_DESKTOP_P1. Read notes.txt and reply with its first line only.');
    });

    it('returns an empty string when only desktop context is left', () => {
      expect(stripDesktopWrappers(`${systemNotification}\n${sourceJson}`)).toBe('');
      expect(stripDesktopWrappers('<copilot_tauri_workspace>x</copilot_tauri_workspace>\nAttached folder: /a\n')).toBe('');
    });

    it.each([
      ['a folder line, then the source-json block and its text', `Attached folder: /Users/dev/proj\n${sourceJson}\n${sourceSentence}`],
      ['a copilot_* block, then the source-json block and its text', `<copilot_tauri_workspace>x</copilot_tauri_workspace>\n${sourceJson}\n${sourceSentence}`],
      ['a folder line, a copilot_* block, then the source-json block', `Attached folder: ~/proj\n<copilot_artifacts>x</copilot_artifacts>\n${sourceJson}\n${sourceSentence}`],
      ['the source-json block and its text alone', `${sourceJson}\n${sourceSentence}`],
      ['an unclosed source-json block alone', '<app_user_message_source_json>{"source":"us'],
      ['a CRLF-separated folder line and source-json block', `Attached folder: /a\r\n${sourceJson}\r\n${sourceSentence}`],
    ])('returns an empty string for %s', (_name, input) => {
      expect(stripDesktopWrappers(input)).toBe('');
    });

    it('keeps a user mention of the source-json tag that has no JSON after it', () => {
      const input = '<app_user_message_source_json> why is this emitted?';
      expect(stripDesktopWrappers(input)).toBe(input);
      expect(stripDesktopWrappers(`Attached folder: /a\n${input}`)).toBe(input);
    });

    it('leaves a prompt without any desktop context unchanged', () => {
      expect(stripDesktopWrappers('  Fix the bug  ')).toBe('Fix the bug');
    });
  });

  describe('cost on large input', () => {
    it.each([
      ['a long folder line with no newline', 'Attached folder: /' + 'a'.repeat(1_000_000)],
      ['many folder lines', 'Attached folder: /a\n'.repeat(50_000) + 'x'],
      ['many newlines followed by <', '\n<'.repeat(200_000)],
    ])('finishes quickly for %s', (_name, input) => {
      const started = performance.now();
      stripDesktopWrappers(input);
      expect(performance.now() - started).toBeLessThan(1000);
    });
  });
});
