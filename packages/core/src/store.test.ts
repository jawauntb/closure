/**
 * The invariants from the proposal + the harness-dimension ruling, as
 * executable checks. If these pass, the spine works.
 */
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store } from './store.js';
import { canonicalizeUrl, contentHash } from './hash.js';
import type { CaptureInput } from './types.js';

let root: string;
let store: Store;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'closure-test-'));
  store = new Store(root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const tweet = (why?: string, urlSuffix = ''): CaptureInput => ({
  kind: 'source',
  source: { medium: 'tweet', url: `https://x.com/user/status/123${urlSuffix}`, author: '@user' },
  body: 'the advance-party chart is bullish',
  why,
});

describe('invariant: hash(normalize(x)) == hash(normalize(x))', () => {
  it('same content → same hash', () => {
    expect(contentHash(tweet())).toBe(contentHash(tweet()));
  });

  it('tracking params + x.com/twitter.com do not change identity', () => {
    const a = contentHash({ kind: 'source', source: { medium: 'tweet', url: 'https://twitter.com/u/status/1?s=20' }, body: 'x' });
    const b = contentHash({ kind: 'source', source: { medium: 'tweet', url: 'https://x.com/u/status/1' }, body: 'x' });
    expect(a).toBe(b);
  });

  it('why, timestamp, and provenance do NOT change identity', () => {
    const withCtx = contentHash({
      ...tweet('matters because Q3'),
      created: '2020-01-01',
      provenance: { harness: 'browser', model: 'claude', session: 'abc', device: 'laptop' },
    } as CaptureInput);
    expect(withCtx).toBe(contentHash(tweet()));
  });
});

describe('invariant: capture is idempotent (no duplicates)', () => {
  it('capturing the same tweet twice yields one record', () => {
    const first = store.capture(tweet('why it matters'));
    const second = store.capture(tweet('why it matters'));
    expect(first.deduped).toBe(false);
    expect(second.deduped).toBe(true);
    expect(second.record.id).toBe(first.record.id);
    expect(store.list({ tier: 'all' })).toHaveLength(1);
  });

  it('re-capture with a new why updates in place, still no duplicate', () => {
    store.capture(tweet('first take'));
    const again = store.capture(tweet('sharper take'));
    expect(again.deduped).toBe(true);
    expect(again.whyUpdated).toBe(true);
    expect(again.record.why).toBe('sharper take');
    expect(store.list({ tier: 'all' })).toHaveLength(1);
  });
});

describe('invariant: canon has a single writer, agents read', () => {
  it('a read-only store cannot capture or promote', () => {
    const loadLayer = new Store(root, { readOnly: true });
    expect(() => loadLayer.capture(tweet())).toThrow(/read-only/);
    expect(() => loadLayer.promote('deadbeef')).toThrow(/read-only/);
  });

  it('promotion moves inbox → canon and search defaults to canon', () => {
    const { record } = store.capture(tweet('promote me'));
    expect(store.search('advance-party')).toHaveLength(0);
    expect(store.search('advance-party', { tier: 'inbox' })).toHaveLength(1);
    store.promote(record.id);
    expect(store.search('advance-party')).toHaveLength(1);
    expect(readdirSync(join(root, 'canon'))).toHaveLength(1);
    expect(readdirSync(join(root, 'inbox'))).toHaveLength(0);
  });
});

describe('invariant: outputs ⊆ captures (harness dimension)', () => {
  const skill = (harness: string): CaptureInput => ({
    kind: 'output',
    body: '# skill: thematic-primer\nbuild an investment primer from a dump',
    provenance: { harness, path: 'skills/thematic-primer/SKILL.md', model: 'claude' },
  });

  it('a harness output is a first-class record captured to inbox', () => {
    const { record } = store.capture(skill('claude-code'));
    expect(record.kind).toBe('output');
    expect(record.tier).toBe('inbox'); // hooks write to inbox, never canon
    expect(record.provenance.harness).toBe('claude-code');
    expect(record.provenance.path).toBe('skills/thematic-primer/SKILL.md');
  });

  it('the same output from two harnesses dedupes to one record (fixed point)', () => {
    const a = store.capture(skill('claude-code'));
    const b = store.capture(skill('claude-chat'));
    expect(b.deduped).toBe(true);
    expect(b.record.id).toBe(a.record.id);
    expect(store.list({ tier: 'all', kind: 'output' })).toHaveLength(1);
  });

  it('once promoted, an output built in one harness is visible in canon to all', () => {
    const { record } = store.capture(skill('claude-code'));
    store.promote(record.id);
    // load layer (any harness) reads canon read-only and sees the output
    const load = new Store(root, { readOnly: true });
    const hits = load.search('thematic-primer', { kind: 'output' });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.record.provenance.harness).toBe('claude-code');
  });

  it('corrections are records too and filter by kind', () => {
    store.capture({ kind: 'correction', body: 'before calling anything cheap, force a live 52-week-range check', why: 'sugar miss' });
    expect(store.list({ tier: 'inbox', kind: 'correction' })).toHaveLength(1);
    expect(store.list({ tier: 'inbox', kind: 'source' })).toHaveLength(0);
  });
});

describe('store is a plain folder of markdown that round-trips', () => {
  it('records survive a reload from disk unchanged', () => {
    const { record } = store.capture({
      ...tweet('durable'),
      provenance: { harness: 'browser', device: 'laptop', os: 'macos' },
    } as CaptureInput);
    store.promote(record.id);
    const reopened = new Store(root);
    const got = reopened.get(record.id);
    expect(got?.why).toBe('durable');
    expect(got?.tier).toBe('canon');
    expect(got?.body).toContain('advance-party');
    expect(got?.source?.author).toBe('@user');
    expect(got?.provenance.harness).toBe('browser');
    expect(got?.provenance.os).toBe('macos');
  });

  it('files are human-readable markdown with kind/why/provenance frontmatter', () => {
    const { record } = store.capture(tweet('readable'));
    const raw = readFileSync(record.path, 'utf8');
    expect(raw.startsWith('---\n')).toBe(true);
    expect(raw).toContain('kind: "source"');
    expect(raw).toContain('why: "readable"');
    expect(raw).toContain('captured_at:');
    expect(raw).toContain('the advance-party chart is bullish');
  });
});

describe('back-compat: v1 records still parse', () => {
  it('reads a v1 record (note, source.kind, created) into the v2 shape', () => {
    const v1 = new Store(root); // write a v1-style file by hand
    const p = join(root, 'inbox', 'abc123def456abcd.md');
    const v1body = [
      '---',
      'schema: "closure/record@1"',
      'id: "abc123def456abcd"',
      'hash: "abc123def456abcd0000"',
      'tier: "inbox"',
      'created: "2025-01-01T00:00:00Z"',
      'note: "legacy why"',
      'source:',
      '  kind: "url"',
      '  url: "https://example.com"',
      '  title: "Legacy"',
      '---',
      '',
      'legacy body text',
      '',
    ].join('\n');
    writeFileSync(p, v1body);
    const got = v1.get('abc123def456abcd');
    expect(got?.why).toBe('legacy why');
    expect(got?.source?.medium).toBe('url');
    expect(got?.kind).toBe('source');
    expect(got?.provenance.capturedAt).toBe('2025-01-01T00:00:00Z');
    expect(got?.body).toBe('legacy body text');
  });
});

describe('recent + search basics', () => {
  it('recent returns newest first by capturedAt', () => {
    store.capture({ kind: 'source', source: { medium: 'text' }, body: 'older', created: '2020-01-01T00:00:00Z' });
    store.capture({ kind: 'source', source: { medium: 'text' }, body: 'newer', created: '2026-01-01T00:00:00Z' });
    const r = store.recent(5, { tier: 'inbox' });
    expect(r[0]?.body).toBe('newer');
  });

  it('canonicalizeUrl strips tracking + fragments', () => {
    expect(canonicalizeUrl('https://www.Example.com/a/?utm_source=x&b=2#frag')).toBe('https://example.com/a?b=2');
  });
});
