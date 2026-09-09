/**
 * The load layer's contract, as executable checks:
 *   - search finds a canon record
 *   - recent lists it
 *   - get returns the full body with a provenance header
 *   - send_to_chat returns normalized text and stores NOTHING
 *
 * The pure `run*` functions are tested directly — no transport needed. A fake
 * normalizeFn keeps send_to_chat offline.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '@closure/core';
import type { NormalizeResult, RawInput } from '@closure/normalize';
import { runGet, runRecent, runSearch, runSendToChat } from './server.js';

let root: string;
let store: Store;
let canonId: string;

/** Count the markdown files actually on disk, across both tiers. */
function storeFileCount(dir: string): number {
  let n = 0;
  for (const tier of ['inbox', 'canon']) {
    try {
      n += readdirSync(join(dir, tier)).filter((f) => f.endsWith('.md')).length;
    } catch {
      /* tier dir may not exist */
    }
  }
  return n;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'closure-mcp-test-'));
  const writable = new Store(root);

  const promoted = writable.capture({
    source: { kind: 'url', url: 'https://example.com/semis', title: 'The semiconductor cycle' },
    body: 'Advance-party inventories are turning. The cycle is bottoming.',
    note: 'why I care: leading indicator for the group',
  });
  canonId = promoted.record.id;
  writable.promote(canonId);

  // A second record left in inbox, so tier filtering is exercised.
  writable.capture({
    source: { kind: 'text', title: 'A stray inbox thought' },
    body: 'Random unrelated note about coffee.',
  });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('runSearch', () => {
  it('finds the canon record and shows id, source, and note', () => {
    const readOnly = new Store(root, { readOnly: true });
    const out = runSearch(readOnly, { query: 'semiconductor cycle' });
    expect(out).toContain('The semiconductor cycle');
    expect(out).toContain(canonId);
    expect(out).toContain('why I care');
    expect(out).toContain('https://example.com/semis');
  });

  it('does not return inbox records when searching canon (the default)', () => {
    const readOnly = new Store(root, { readOnly: true });
    const out = runSearch(readOnly, { query: 'coffee' });
    expect(out).toContain('No canon records match');
  });

  it('finds the inbox record when tier is all', () => {
    const readOnly = new Store(root, { readOnly: true });
    const out = runSearch(readOnly, { query: 'coffee', tier: 'all' });
    expect(out).toContain('A stray inbox thought');
  });
});

describe('runRecent', () => {
  it('lists the canon record', () => {
    const readOnly = new Store(root, { readOnly: true });
    const out = runRecent(readOnly, {});
    expect(out).toContain('The semiconductor cycle');
    expect(out).toContain(canonId);
  });

  it('reports emptiness for an empty tier selection sensibly', () => {
    const empty = mkdtempSync(join(tmpdir(), 'closure-mcp-empty-'));
    try {
      const readOnly = new Store(empty, { readOnly: true });
      expect(runRecent(readOnly, {})).toContain('No canon records');
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('runGet', () => {
  it('returns a provenance header and the full body', () => {
    const readOnly = new Store(root, { readOnly: true });
    const out = runGet(readOnly, { id: canonId });
    expect(out).toContain(`id: ${canonId}`);
    expect(out).toContain('tier: canon');
    expect(out).toContain('The cycle is bottoming.');
  });

  it('says so when the id is unknown', () => {
    const readOnly = new Store(root, { readOnly: true });
    expect(runGet(readOnly, { id: 'deadbeefdeadbeef' })).toContain('No record with id');
  });
});

describe('runSendToChat', () => {
  it('returns normalized text and stores NOTHING', async () => {
    const before = storeFileCount(root);

    const fakeNormalize = async (raw: RawInput): Promise<NormalizeResult> => ({
      input: {
        source: { kind: 'text', title: 'ephemeral' },
        body: `normalized: ${raw.text ?? raw.url ?? ''}`,
        note: raw.note?.trim() || undefined,
      },
      warnings: ['fetch skipped (offline test)'],
    });

    const out = await runSendToChat(
      { text: 'discuss this but do not remember it', note: 'transient' },
      fakeNormalize,
    );

    expect(out).toContain('normalized: discuss this but do not remember it');
    expect(out).toContain('note: transient');
    expect(out).toContain('fetch skipped');

    // The invariant that gives the tool its name: nothing was written.
    expect(storeFileCount(root)).toBe(before);
  });

  it('requires at least one of url/text', async () => {
    const fakeNormalize = async (): Promise<NormalizeResult> => {
      throw new Error('normalize should not be called with no input');
    };
    const out = await runSendToChat({}, fakeNormalize);
    expect(out).toContain('needs a url or text');
  });
});
