/**
 * Resolve an X/Twitter link to the full post, not the truncated card.
 *
 * Uses the public oEmbed endpoint (no auth), which returns the full tweet
 * text and author. Best-effort: any failure returns null and the caller
 * falls back to whatever the share sheet handed over.
 */
import { parseHTML } from 'linkedom';

const STATUS_RE = /(?:x\.com|twitter\.com|nitter\.net)\/([^/]+)\/status(?:es)?\/(\d+)/i;

export function parseTweet(url: string | undefined): { handle: string; id: string } | null {
  if (!url) return null;
  const m = url.match(STATUS_RE);
  if (!m) return null;
  return { handle: m[1]!, id: m[2]! };
}

export interface ResolvedTweet {
  text: string;
  author?: string;
  authorUrl?: string;
}

export async function resolveTweet(
  url: string,
  fetchImpl: typeof fetch,
): Promise<ResolvedTweet | null> {
  try {
    const endpoint = new URL('https://publish.twitter.com/oembed');
    endpoint.searchParams.set('url', url);
    endpoint.searchParams.set('omit_script', '1');
    endpoint.searchParams.set('dnt', 'true');
    const res = await fetchImpl(endpoint.toString());
    if (!res.ok) return null;
    const data = (await res.json()) as { html?: string; author_name?: string; author_url?: string };
    if (!data.html) return null;
    const { document } = parseHTML(data.html);
    const blockquote = document.querySelector('blockquote');
    const paragraph = blockquote?.querySelector('p');
    const text = (paragraph?.textContent ?? blockquote?.textContent ?? '')
      .replace(/\s*—\s*.*$/s, '') // drop the trailing "— Author (@handle) date" line
      .trim();
    if (!text) return null;
    return { text, author: data.author_name, authorUrl: data.author_url };
  } catch {
    return null;
  }
}
