/**
 * HTML → markdown, keeping only the main content and the provenance.
 *
 * Readability strips chrome/nav/ads to the article; turndown converts what's
 * left to markdown. Both are best-effort: anything that throws falls back to
 * the raw document so we never lose the capture.
 */
import TurndownService from 'turndown';
import { parseHTML } from 'linkedom';
import { Readability } from '@mozilla/readability';

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
  emDelimiter: '_',
});
turndown.remove(['script', 'style', 'noscript', 'iframe', 'form']);

/** linkedom's document type (no DOM lib in this project). */
type Doc = ReturnType<typeof parseHTML>['document'];

export interface Extracted {
  title?: string;
  author?: string;
  date?: string;
  markdown: string;
}

function meta(document: Doc, selectors: string[]): string | undefined {
  for (const sel of selectors) {
    const el = document.querySelector(sel);
    const v = el?.getAttribute('content') ?? el?.textContent ?? undefined;
    if (v && v.trim()) return v.trim();
  }
  return undefined;
}

export function htmlToMarkdown(html: string): Extracted {
  const { document } = parseHTML(html);

  const fallbackTitle = meta(document, [
    'meta[property="og:title"]',
    'meta[name="twitter:title"]',
    'title',
  ]);
  const author = meta(document, [
    'meta[name="author"]',
    'meta[property="article:author"]',
    'meta[name="twitter:creator"]',
  ]);
  const date = meta(document, [
    'meta[property="article:published_time"]',
    'meta[name="date"]',
    'time[datetime]',
  ]);

  let contentHtml = html;
  let title = fallbackTitle;
  let byline = author;
  try {
    // Readability mutates the document, so parse a throwaway copy.
    const { document: doc2 } = parseHTML(html);
    // Readability's types want a DOM Document; linkedom's is duck-compatible.
    const article = new Readability(doc2 as never).parse();
    if (article?.content) {
      contentHtml = article.content;
      title = article.title?.trim() || title;
      byline = article.byline?.trim() || byline;
    }
  } catch {
    /* keep the full document */
  }

  let markdown = '';
  try {
    markdown = turndown.turndown(contentHtml).trim();
  } catch {
    markdown = (parseHTML(contentHtml).document.body?.textContent ?? '').trim();
  }

  return { title, author: byline, date, markdown };
}
