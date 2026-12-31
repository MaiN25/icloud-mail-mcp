/**
 * Converts email HTML to plain text with a single linear pass, so a hostile message
 * can't make the server spend unbounded time (no backtracking regular expressions over the input).
 */
const BLOCK_TAGS = new Set([
  'p', 'div', 'br', 'tr', 'li', 'ul', 'ol', 'table', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'blockquote', 'pre', 'hr', 'section', 'article', 'header', 'footer'
]);
const SKIP_CONTENT_TAGS = new Set(['script', 'style', 'head', 'title', 'noscript', 'template', 'svg']);

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
  hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©', reg: '®', trade: '™',
  euro: '€', pound: '£', yen: '¥', cent: '¢', bull: '•', middot: '·', zwnj: '', zwj: ''
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/gi, (match, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      // fromCodePoint throws above U+10FFFF; such an entity stays as written.
      try {
        return String.fromCodePoint(code);
      } catch {
        return match;
      }
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named ?? match;
  });
}

export function htmlToText(html: string): string {
  const out: string[] = [];
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      out.push(html.slice(i));
      break;
    }
    if (lt > i) out.push(html.slice(i, lt));

    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? n : end + 3;
      continue;
    }
    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) {
      i = n;
      break;
    }
    const inner = html.slice(lt + 1, gt);
    const closing = inner.startsWith('/');
    const nameMatch = /^\/?\s*([a-zA-Z][a-zA-Z0-9]*)/.exec(inner.slice(0, 40));
    const name = nameMatch ? nameMatch[1].toLowerCase() : '';
    i = gt + 1;

    if (!closing && SKIP_CONTENT_TAGS.has(name) && !inner.endsWith('/')) {
      const closeRe = new RegExp(`</${name}`, 'gi');
      closeRe.lastIndex = i;
      const closeIdx = closeRe.exec(html)?.index ?? -1;
      if (closeIdx === -1) {
        i = n;
      } else {
        const closeGt = html.indexOf('>', closeIdx);
        i = closeGt === -1 ? n : closeGt + 1;
      }
      continue;
    }
    if (name === 'li') {
      if (!closing) out.push('\n• ');
    }
    else if (name === 'td' || name === 'th') out.push(' ');
    else if (BLOCK_TAGS.has(name)) out.push('\n');
  }

  return decodeEntities(out.join(''))
    .replace(/\r/g, '')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
