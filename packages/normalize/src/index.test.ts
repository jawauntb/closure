import { describe, expect, it } from 'vitest';
import { contentHash } from '@closure/core';
import { normalize, parseTweet } from './index.js';

/** A fetch that answers from a fixture map, so tests are offline + deterministic. */
function fakeFetch(map: Record<string, { status?: number; body: string }>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    for (const [key, val] of Object.entries(map)) {
      if (url.includes(key)) {
        return new Response(val.body, { status: val.status ?? 200 });
      }
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

describe('normalize: html → markdown record', () => {
  it('extracts title and body from HTML', async () => {
    const html = `<html><head><title>Hello</title>
      <meta name="author" content="Ada"></head>
      <body><article><h1>Hello</h1><p>This is the main content of the page.</p>
      <script>tracking()</script></article></body></html>`;
    const { input } = await normalize({ url: 'https://example.com/post', html });
    expect(input.source.kind).toBe('url');
    expect(input.source.title).toContain('Hello');
    expect(input.body).toContain('main content');
    expect(input.body).not.toContain('tracking()');
  });
});

describe('normalize: text + note', () => {
  it('keeps the note as the valuable byte and trims the body', async () => {
    const { input } = await normalize({ text: '  a selection  ', note: 'why it matters' });
    expect(input.source.kind).toBe('text');
    expect(input.body).toBe('a selection');
    expect(input.note).toBe('why it matters');
  });
});

describe('normalize: tweet resolution', () => {
  const oembed = JSON.stringify({
    html: '<blockquote><p>the full untruncated tweet text</p>— Person (@person)</blockquote>',
    author_name: 'Person',
  });

  it('resolves an x.com link to the full post via oEmbed', async () => {
    const { input } = await normalize(
      { url: 'https://x.com/person/status/123' },
      { fetchImpl: fakeFetch({ 'publish.twitter.com/oembed': { body: oembed } }) },
    );
    expect(input.source.kind).toBe('tweet');
    expect(input.body).toContain('full untruncated tweet text');
    expect(input.source.author).toBe('Person');
  });

  it('twitter.com and x.com produce the same content hash', async () => {
    const f = fakeFetch({ 'publish.twitter.com/oembed': { body: oembed } });
    const a = await normalize({ url: 'https://twitter.com/person/status/123?s=20' }, { fetchImpl: f });
    const b = await normalize({ url: 'https://x.com/person/status/123' }, { fetchImpl: f });
    expect(contentHash(a.input)).toBe(contentHash(b.input));
  });
});

describe('normalize: screenshot degrades to a caption', () => {
  it('warns and keeps an image reference when no OCR is supplied', async () => {
    const { input, warnings } = await normalize({ imagePath: '/tmp/chart.png', note: 'advance-party chart' });
    expect(input.source.kind).toBe('screenshot');
    expect(input.body).toContain('chart.png');
    expect(warnings.join(' ')).toMatch(/caption/i);
  });
});

describe('parseTweet', () => {
  it('pulls handle + id from status URLs', () => {
    expect(parseTweet('https://x.com/foo/status/999')).toEqual({ handle: 'foo', id: '999' });
    expect(parseTweet('https://example.com')).toBeNull();
  });
});
