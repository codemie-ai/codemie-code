/**
 * What the page loads besides itself: scripts, styles, fonts, images, frames. `hosts` counts the
 * network hosts; `files` lists files read from beside the page, which break once the page is
 * sent on its own. Links, `data:` and in-page `#` references do not count.
 */
export function externalLoads(html) {
  // Script bodies and CSS comments are text, not loads; the opening tags keep their attributes.
  const markup = html.replace(/(<script\b[^>]*>)[\s\S]*?(<\/script>)/gi, '$1$2').replace(/\/\*[\s\S]*?\*\//g, '');
  const patterns = [
    /<(?:script|img|iframe|source|video|audio|embed|track|image|input)\b[^>]*?\s(?:src|srcset|href|xlink:href|poster)\s*=\s*["']?\s*([^\s"'>]+)/gi,
    /<link\b(?=[^>]*\srel\s*=\s*["']?[^"'>]*\b(?:stylesheet|icon|preload|modulepreload|manifest)\b)[^>]*?\shref\s*=\s*["']?\s*([^\s"'>]+)/gi,
    /@import\s+(?:url\(\s*)?["']?\s*([^\s"')]+)/gi,
    /url\(\s*["']?\s*([^\s"')]+)/gi,
  ];
  const hosts = new Map();
  const files = new Set();
  const seen = new Set(); // @import url(…) matches two patterns; count each URL once
  for (const re of patterns) {
    for (const m of markup.matchAll(re)) {
      const at = m.index + m[0].lastIndexOf(m[1]);
      if (seen.has(at)) continue;
      seen.add(at);
      const ref = m[1];
      if (/^(?:data|blob|about|javascript|mailto|tel):|^#|^\{|^\$/i.test(ref)) continue;
      if (/^(?:https?:)?\/\//i.test(ref)) {
        const host = ref.replace(/^(?:https?:)?\/\//i, '').split(/[/?#]/)[0];
        hosts.set(host, (hosts.get(host) || 0) + 1);
      } else {
        files.add(ref.replace(/^file:\/\//i, ''));
      }
    }
  }
  return { hosts, files };
}

/**
 * What a page needs to run from a hosted app, which only answers for its own origin: everything
 * `externalLoads` finds, plus the absolute `http(s)`, `ws(s)` or `//` URLs written literally into
 * inline scripts where they are passed to `fetch`, `WebSocket`, `EventSource`, `sendBeacon`, `import(`,
 * `new Worker` or `new SharedWorker`, to an XMLHttpRequest `.open(method, url)`, named by a static
 * `import`/`export … from`, or assigned to a `.src`. `window.open(url)` opens a link, not a load, so a
 * `.open` counts only with its method first. A relative URL such as `fetch("/api")` stays on the
 * page's own origin and does not count. A URL a script builds or keeps in a variable is not found:
 * the check reads the page, it does not run it.
 */
export function hostedLoads(html) {
  const { hosts, files } = externalLoads(html);
  const url = String.raw`["'\`]((?:https?:|wss?:)?\/\/[^"'\`\s)]+)`;
  const patterns = [
    new RegExp(String.raw`(?:\bfetch|\bWebSocket|\bEventSource|\bsendBeacon|\bimport|\b(?:Shared)?Worker)\s*\(\s*${url}`, 'gi'),
    new RegExp(String.raw`\.open\s*\(\s*["'\`][A-Za-z]+["'\`]\s*,\s*${url}`, 'gi'),
    new RegExp(String.raw`\b(?:import|export)\s*[\w$*{},\s]*?\bfrom\s*${url}|\bimport\s*${url}`, 'g'),
    new RegExp(String.raw`\.src\s*=\s*${url}`, 'g'),
  ];
  for (const [, body] of html.matchAll(/<script\b(?![^>]*\ssrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi)) {
    for (const re of patterns) {
      for (const m of body.matchAll(re)) {
        const host = (m[1] ?? m[2]).replace(/^(?:https?:|wss?:)?\/\//i, '').split(/[/?#]/)[0];
        hosts.set(host, (hosts.get(host) || 0) + 1);
      }
    }
  }
  return { hosts, files };
}
