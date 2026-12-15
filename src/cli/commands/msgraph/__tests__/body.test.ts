import { describe, expect, it } from 'vitest';
import { cutQuotedHistory, htmlToText, markdownToHtml, newText } from '../body.js';

describe('control characters (CR-003)', () => {
  it('drops raw and entity-encoded escape characters but keeps newlines and tabs', () => {
    expect(htmlToText('<p>a\u001b[31mred&#27;[0m&#x7;b</p><p>c\td</p>')).toBe('a[31mred[0mb\nc\td');
    expect(newText({ contentType: 'text', content: 'x\u001b]0;title\u0007y\nz' }, true)).toBe('x]0;titley\nz');
  });
});

describe('markdownToHtml', () => {
  it('renders the supported tag set', () => {
    const html = markdownToHtml('# Title\n\nHello **bold** and *em* and `code`.\n\n- a\n- b\n\n1. x\n2. y\n\n[site](https://example.com)');
    expect(html).toContain('<h1>Title</h1>');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<em>em</em>');
    expect(html).toContain('<code>code</code>');
    expect(html).toContain('<ul><li>a</li><li>b</li></ul>');
    expect(html).toContain('<ol><li>x</li><li>y</li></ol>');
    expect(html).toContain('<a href="https://example.com">site</a>');
  });

  it('escapes script tags and raw html', () => {
    const html = markdownToHtml('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;script&gt;');
  });

  it('drops javascript and data links but keeps the label', () => {
    const html = markdownToHtml('[click](javascript:alert(1)) [d](data:text/html,x) [m](mailto:a@b.co)');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:');
    expect(html).toContain('click');
    expect(html).toContain('<a href="mailto:a@b.co">m</a>');
  });

  it('escapes quotes in a link target', () => {
    const html = markdownToHtml('[x](https://e.com/"onmouseover="alert(1))');
    expect(html).not.toMatch(/href="[^"]*"[^>]*onmouseover/);
  });

  it('keeps fenced code literal', () => {
    expect(markdownToHtml('```\n<b>*x*</b>\n```')).toBe('<pre><code>&lt;b&gt;*x*&lt;/b&gt;\n</code></pre>');
  });
});

describe('htmlToText', () => {
  it('drops scripts and styles and tags, decodes entities, keeps line structure', () => {
    const text = htmlToText('<style>p{}</style><p>Hi &amp; bye</p><script>evil()</script><div>Line<br>two</div>');
    expect(text).not.toContain('evil');
    expect(text).not.toContain('p{}');
    expect(text).toContain('Hi & bye');
    expect(text).toMatch(/Line\s*\ntwo/);
  });
});

describe('quoted history', () => {
  it("cuts at Outlook's underscore rule above a reply header in any language", () => {
    const rule = '_'.repeat(32);
    expect(cutQuotedHistory(`Danke.\n\n${rule}\nVon: Ann <a@x.example>\nGesendet: Montag\n\nalt`)).toBe('Danke.');
    expect(cutQuotedHistory(`Дякую.\n\n${rule}\nВід: Ann <a@x.example>\nНадіслано: понеділок\n\nстаре`)).toBe('Дякую.');
    expect(cutQuotedHistory(`Merci.\n\n${rule}\nDe : Ann\nEnvoyé : lundi`)).toBe('Merci.');
    expect(cutQuotedHistory(`Sign below\n${rule}\nthanks`)).toBe(`Sign below\n${rule}\nthanks`);
  });
  it('cuts at > lines', () => {
    expect(cutQuotedHistory('Thanks, done.\n\n> old text\n> more')).toBe('Thanks, done.');
  });
  it('cuts at "On ... wrote:" including a wrapped one', () => {
    expect(cutQuotedHistory('New reply\n\nOn Mon, 3 Mar 2025 at 10:00, Ann <a@b.co>\nwrote:\nold')).toBe('New reply');
    expect(cutQuotedHistory('New reply\nOn Mon, Ann <a@b.co> wrote:\nold')).toBe('New reply');
  });
  it('cuts at an Outlook From/Sent block', () => {
    expect(cutQuotedHistory('Ok\n\nFrom: Ann\nSent: Monday\nTo: Bob\nSubject: x\n\nold')).toBe('Ok');
  });
  it('cuts at the original message marker', () => {
    expect(cutQuotedHistory('Ok\n-----Original Message-----\nFrom: x\nold')).toBe('Ok');
  });
  it('keeps a reply thread to the new text only, and the whole body with full', () => {
    const body = { contentType: 'html', content: '<p>Sounds good.</p><p>On Mon, Ann wrote:</p><blockquote>earlier text</blockquote>' };
    expect(newText(body, false)).toBe('Sounds good.');
    expect(newText(body, true)).toContain('earlier text');
  });
});
