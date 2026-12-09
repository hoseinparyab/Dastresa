const SKIP_ANCESTOR =
  'aside, nav, footer, [role="complementary"], [role="navigation"], [data-Dastresa], #Dastresa-toolbar-host, #Dastresa-root';
const BLOCK_SELECTOR = 'h1, h2, h3, h4, p, li, blockquote, figcaption, dt, dd';
const IGNORED_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG']);

function isHiddenElement(el: Element): boolean {
  if (el.closest('[hidden], [aria-hidden="true"]')) return true;
  if (el instanceof HTMLElement) {
    if (el.style.display === 'none' || el.style.visibility === 'hidden') return true;
  }
  return false;
}

function extractElementLines(root: Element): string[] {
  let raw = '';
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      raw += (node.nodeValue ?? '').replace(/\s+/g, ' ');
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (IGNORED_TAGS.has(el.tagName) || isHiddenElement(el)) return;
    if (el.tagName === 'BR') {
      raw += '\n';
      return;
    }
    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }
  };

  walk(root);
  return raw
    .replace(/\r\n?/g, '\n')
    .split(/\n+/)
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter((line) => line.length >= 2 && /[\p{L}\p{N}]/u.test(line));
}

/**
 * Default read target: readable lines inside the main <article> only, in DOM order.
 * Sidebars / promo / chrome are ignored unless the user selects them.
 */
export function collectArticleParagraphs(doc: Document): string[] {
  const articles = Array.from(doc.querySelectorAll('article')).filter((el) => {
    if (el.closest(SKIP_ANCESTOR)) return false;
    // Ignore tiny / empty shells.
    return (el.textContent ?? '').replace(/\s+/g, ' ').trim().length > 40;
  });

  if (articles.length === 0) return [];

  // Prefer the longest article body (main story vs tiny card articles).
  const root = articles.sort(
    (a, b) => (b.textContent?.length ?? 0) - (a.textContent?.length ?? 0),
  )[0]!;

  const lines: string[] = [];
  for (const el of Array.from(root.querySelectorAll(BLOCK_SELECTOR))) {
    if (el.closest(SKIP_ANCESTOR) || isHiddenElement(el)) continue;
    // Skip container blocks (e.g. <li><p>...</p></li>) so nested blocks aren't read twice.
    if (el.querySelector(BLOCK_SELECTOR)) continue;
    lines.push(...extractElementLines(el));
  }
  return lines;
}
