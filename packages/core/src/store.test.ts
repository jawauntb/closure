/**
 * The invariants from the proposal, as executable checks. If these pass, the
 * spine of the tool works; if they don't, no amount of UI saves it.
 */
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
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

const tweet = (note?: string, urlSuffix = ''): CaptureInput => ({
  source: { kind: 'tweet', url: `https://x.com/user/status/123${urlSuffix}`, author: '@user' },
  body: 'the advance-party chart is bullish',
  note,
});

describe('invariant: hash(normalize(x)) == hash(normalize(x))', () => {
  it('same content produces the same hash', () => {
    expect(contentHash(tweet())).toBe(contentHash(tweet()));
  });

  it('tracking params and x.com/twitter.com do not change identity', () => {
    const a = contentHash({ source: { kind: 'tweet', url: 'https://twitter.com/u/status/1?s=20' }, body: 'x' });
    const b = contentHash({ source: { kind: 'tweet', url: 'https://x.com/u/status/1' }, body: 'x' });
    expect(a).toBe(b);
  });

  it('note and timestamp do NOT change identity', () => {
    const withNote = contentHash({ ...tweet('matters because Q3'), created: '2020-01-01' } as CaptureInput);
    const without = contentHash(tweet());
    expect(withNote).toBe(without);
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
    expect(readdirSync(join(root, 'inbox'))).toHaveLength(1);
  });

  it('re-capture with a new note updates in place, still no duplicate', () => {
    store.capture(tweet('first take'));
    const again = store.capture(tweet('sharper take'));
    expect(again.deduped).toBe(true);
    expect(again.noteUpdated).toBe(true);
    expect(again.record.note).toBe('sharper take');
    expect(store.list({ tier: 'all' })).toHaveLength(1);
  });
});

describe('invariant: canon has a single writer, agents read', () => {
  it('a read-only store cannot capture or promote', () => {
    const loadLayer = new Store(root, { readOnly: true });
    expect(() => loadLayer.capture(tweet())).toThrow(/read-only/);
    expect(() => loadLayer.promote('deadbeef')).toThrow(/read-only/);
  });

  it('promotion moves inbox -> canon and search defaults to canon', () => {
    const { record } = store.capture(tweet('promote me'));
    expect(store.search('advance-party')).toHaveLength(0); // canon empty
    expect(store.search('advance-party', { tier: 'inbox' })).toHaveLength(1);
    store.promote(record.id);
    expect(store.search('advance-party')).toHaveLength(1); // now in canon
    expect(readdirSync(join(root, 'canon'))).toHaveLength(1);
    expect(readdirSync(join(root, 'inbox'))).toHaveLength(0);
  });
});

describe('store is a plain folder of markdown that round-trips', () => {
  it('records survive a reload from disk unchanged', () => {
    const { record } = store.capture(tweet('durable'));
    store.promote(record.id);
    const reopened = new Store(root);
    const got = reopened.get(record.id);
    expect(got?.note).toBe('durable');
    expect(got?.tier).toBe('canon');
    expect(got?.body).toContain('advance-party');
    expect(got?.source.author).toBe('@user');
  });

  it('files are human-readable markdown with frontmatter', () => {
    const { record } = store.capture(tweet('readable'));
    const raw = readFileSync(record.path, 'utf8');
    expect(raw.startsWith('---\n')).toBe(true);
    expect(raw).toContain('the advance-party chart is bullish');
  });
});

describe('recent + search basics', () => {
  it('recent returns newest first', () => {
    store.capture({ source: { kind: 'text' }, body: 'older', created: '2020-01-01T00:00:00Z' });
    store.capture({ source: { kind: 'text' }, body: 'newer', created: '2026-01-01T00:00:00Z' });
    const r = store.recent(5, { tier: 'inbox' });
    expect(r[0]?.body).toBe('newer');
  });

  it('canonicalizeUrl strips tracking + fragments', () => {
    expect(canonicalizeUrl('https://www.Example.com/a/?utm_source=x&b=2#frag')).toBe('https://example.com/a?b=2');
  });
});
