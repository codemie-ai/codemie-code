/**
 * Body conversion. Outbound: a small Markdown to HTML converter that escapes all text and emits only
 * h1-h6, p, br, em, strong, code, pre, ul, ol, li, a. Inbound: HTML is reduced to text and never rendered; quoted
 * history is cut by heuristics.
 */

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const SAFE_LINK_PROTOCOLS: readonly string[] = ['http:', 'https:', 'mailto:'];

function safeHref(raw: string): string | undefined {
  try {
    return SAFE_LINK_PROTOCOLS.includes(new URL(raw).protocol) ? raw : undefined;
  } catch {
    return undefined;
  }
}

const INLINE =
  /`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|\*([^*\n]+)\*|(?<![\w])_([^_\n]+)_(?![\w])/g;

function inline(text: string): string {
  let out = '';
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    out += escapeHtml(text.slice(last, match.index));
    last = (match.index ?? 0) + match[0].length;
    const [, code, label, href, strongA, strongB, emA, emB] = match;
    if (code !== undefined) out += `<code>${escapeHtml(code)}</code>`;
    else if (label !== undefined) {
      const safe = safeHref(href);
      out += safe ? `<a href="${escapeHtml(safe)}">${inline(label)}</a>` : inline(label);
    } else if (strongA !== undefined || strongB !== undefined) out += `<strong>${inline(strongA ?? strongB)}</strong>`;
    else out += `<em>${inline(emA ?? emB)}</em>`;
  }
  return out + escapeHtml(text.slice(last));
}

const HEADING = /^(#{1,6})\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const ORDERED = /^\s*\d+[.)]\s+(.*)$/;

/** Convert Markdown to the closed HTML tag set above. All text is escaped; raw HTML in the input stays text. */
export function markdownToHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const html: string[] = [];
  let paragraph: string[] = [];
  const flush = (): void => {
    if (paragraph.length > 0) html.push(`<p>${paragraph.map(inline).join('<br>')}</p>`);
    paragraph = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^```/.test(line)) {
      flush();
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[i++]);
      html.push(`<pre><code>${escapeHtml(code.join('\n'))}${code.length > 0 ? '\n' : ''}</code></pre>`);
      continue;
    }
    if (line.trim() === '') {
      flush();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      html.push(`<h${heading[1].length}>${inline(heading[2].trim())}</h${heading[1].length}>`);
      continue;
    }
    const list = BULLET.test(line) ? { tag: 'ul', re: BULLET } : ORDERED.test(line) ? { tag: 'ol', re: ORDERED } : undefined;
    if (list) {
      flush();
      const items: string[] = [];
      while (i < lines.length && list.re.test(lines[i])) {
        items.push(`<li>${inline((list.re.exec(lines[i]) as RegExpExecArray)[1].trim())}</li>`);
        i += 1;
      }
      i -= 1;
      html.push(`<${list.tag}>${items.join('')}</${list.tag}>`);
      continue;
    }
    paragraph.push(line.trim());
  }
  flush();
  return html.join('');
}

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

/** Drop control characters (ESC and the like) that untrusted content could use to drive the terminal; keeps tab and newline. */
export function stripControlChars(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');
}

/** Reduce an HTML body to plain text. Nothing is rendered or fetched; scripts, styles and tags are dropped. */
export function htmlToText(html: string): string {
  const text = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote|pre|ul|ol|table)\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '');
  return stripControlChars(decodeEntities(text))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const WROTE_LINE = /^\s*On .+wrote:\s*$/i;
const ORIGINAL_MARKER = /^\s*-{2,}\s*Original Message\s*-{2,}\s*$/i;
const FROM_LINE = /^\s*From:\s/i;
const SENT_LINE = /^\s*(Sent|Date):\s/i;
const SEPARATOR_LINE = /^\s*_{5,}\s*$/;
/** A reply header line in any language Outlook writes it in: `From:`, `Von:`, `De :`, `Від:`. */
const HEADER_LINE = /^\s*\p{L}[\p{L} .-]{0,24}\s?:\s/u;

function startsQuote(lines: string[], i: number): boolean {
  const line = lines[i];
  if (/^\s*>/.test(line) || ORIGINAL_MARKER.test(line) || WROTE_LINE.test(line)) return true;
  if (/^\s*On\s/i.test(line) && i + 1 < lines.length && /wrote:\s*$/i.test(lines[i + 1]) && !/wrote:/i.test(line)) return true;
  // Outlook's underscore rule above a localized header block is the language-independent marker of a reply.
  if (SEPARATOR_LINE.test(line)) return i + 1 < lines.length && HEADER_LINE.test(lines[i + 1]);
  if (FROM_LINE.test(line)) return lines.slice(i + 1, i + 5).some((l) => SENT_LINE.test(l));
  return false;
}

/** The new part of a message text: everything before the first quoted-history marker. */
export function cutQuotedHistory(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const cut = lines.findIndex((_line, i) => startsQuote(lines, i));
  return (cut === -1 ? lines : lines.slice(0, cut)).join('\n').trim();
}

export interface InboundBody {
  contentType?: string;
  content?: string;
}

/** The text of an inbound body: HTML reduced to text, then (unless `full`) only the new part. */
export function newText(body: InboundBody | undefined, full: boolean): string {
  const raw = body?.content ?? '';
  const text = /html/i.test(body?.contentType ?? '') ? htmlToText(raw) : stripControlChars(raw.replace(/\r\n?/g, '\n')).trim();
  return full ? text : cutQuotedHistory(text);
}
