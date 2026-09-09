import { describe, expect, it } from 'vitest';
import { contentHash } from '@closure/core';
import { normalize, parseTweet } from './index.js';

/** A fetch that answers from a fixture map, so tests are offline + deterministic. */
function fakeFetch(map: Record<string, { status?: number; body: string }>): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    for (const [key, val] of Object.entries(map)) {
      if (url.includes(key)) return new Response(val.body, { status: val.status ?? 200 });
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
    expect(input.kind).toBe('source');
    expect(input.source?.medium).toBe('url');
    expect(input.source?.title).toContain('Hello');
    expect(input.body).toContain('main content');
    expect(input.body).not.toContain('tracking()');
  });
});

describe('normalize: text + why (note alias)', () => {
  it('keeps the why as the valuable byte and trims the body', async () => {
    const { input } = await normalize({ text: '  a selection  ', note: 'why it matters' });
    expect(input.source?.medium).toBe('text');
    expect(input.body).toBe('a selection');
    expect(input.why).toBe('why it matters');
  });
});

describe('normalize: provenance passthrough', () => {
  it('folds harness + provenance into the record', async () => {
    const { input } = await normalize({
      text: 'a note',
      harness: 'browser',
      provenance: { device: 'laptop', os: 'macos' },
    });
    expect(input.provenance?.harness).toBe('browser');
    expect(input.provenance?.device).toBe('laptop');
    expect(input.provenance?.os).toBe('macos');
  });
});

describe('normalize: harness output', () => {
  it('passes recordKind through for outputs (no media source required)', async () => {
    const { input } = await normalize({
      recordKind: 'output',
      text: '# skill body',
      harness: 'claude-code',
      provenance: { path: 'skills/foo/SKILL.md' },
    });
    expect(input.kind).toBe('output');
    expect(input.provenance?.path).toBe('skills/foo/SKILL.md');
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
    expect(input.source?.medium).toBe('tweet');
    expect(input.body).toContain('full untruncated tweet text');
    expect(input.source?.author).toBe('Person');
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
    expect(input.source?.medium).toBe('screenshot');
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
