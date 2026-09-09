/**
 * The load layer's contract, as executable checks:
 *   - search finds a canon record and surfaces its provenance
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
    kind: 'source',
    source: { medium: 'url', url: 'https://example.com/semis', title: 'The semiconductor cycle' },
    body: 'Advance-party inventories are turning. The cycle is bottoming.',
    why: 'why I care: leading indicator for the group',
    provenance: { harness: 'browser' },
  });
  canonId = promoted.record.id;
  writable.promote(canonId);

  // An output built in Claude Code, promoted to canon — the harness-dimension case.
  const skill = writable.capture({
    kind: 'output',
    body: '# skill: thematic-primer\nBuild an investment primer from a dump.',
    provenance: { harness: 'claude-code', path: 'skills/thematic-primer/SKILL.md' },
  });
  writable.promote(skill.record.id);

  // A stray inbox record, so tier filtering is exercised.
  writable.capture({
    kind: 'source',
    source: { medium: 'text', title: 'A stray inbox thought' },
    body: 'Random unrelated note about coffee.',
  });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('runSearch', () => {
  it('finds the canon record and shows id, provenance, and why', () => {
    const readOnly = new Store(root, { readOnly: true });
    const out = runSearch(readOnly, { query: 'semiconductor cycle' });
    expect(out).toContain('The semiconductor cycle');
    expect(out).toContain(canonId);
    expect(out).toContain('why I care');
    expect(out).toContain('https://example.com/semis');
  });

  it('surfaces a harness output built elsewhere (the fixed point)', () => {
    const readOnly = new Store(root, { readOnly: true });
    const out = runSearch(readOnly, { query: 'thematic-primer' });
    expect(out).toContain('thematic-primer');
    expect(out).toContain('via claude-code');
    expect(out).toContain('skills/thematic-primer/SKILL.md');
  });

  it('does not return inbox records when searching canon (the default)', () => {
    const readOnly = new Store(root, { readOnly: true });
    expect(runSearch(readOnly, { query: 'coffee' })).toContain('No canon records match');
  });

  it('finds the inbox record when tier is all', () => {
    const readOnly = new Store(root, { readOnly: true });
    expect(runSearch(readOnly, { query: 'coffee', tier: 'all' })).toContain('A stray inbox thought');
  });
});

describe('runRecent', () => {
  it('lists canon records', () => {
    const readOnly = new Store(root, { readOnly: true });
    const out = runRecent(readOnly, {});
    expect(out).toContain('The semiconductor cycle');
  });

  it('reports emptiness sensibly', () => {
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
    expect(out).toContain('kind: source');
    expect(out).toContain('tier: canon');
    expect(out).toContain('captured_at:');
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
        kind: 'source',
        source: { medium: 'text', title: 'ephemeral' },
        body: `normalized: ${raw.text ?? raw.url ?? ''}`,
        why: (raw.why ?? raw.note)?.trim() || undefined,
      },
      warnings: ['fetch skipped (offline test)'],
    });

    const out = await runSendToChat(
      { text: 'discuss this but do not remember it', note: 'transient' },
      fakeNormalize,
    );

    expect(out).toContain('normalized: discuss this but do not remember it');
    expect(out).toContain('why: transient');
    expect(out).toContain('fetch skipped');
    expect(storeFileCount(root)).toBe(before);
  });

  it('requires at least one of url/text', async () => {
    const fakeNormalize = async (): Promise<NormalizeResult> => {
      throw new Error('normalize should not be called with no input');
    };
    expect(await runSendToChat({}, fakeNormalize)).toContain('needs a url or text');
  });
});
