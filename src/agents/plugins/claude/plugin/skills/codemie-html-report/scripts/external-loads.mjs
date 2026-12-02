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
