/**
 * The store — two tiers of markdown files, one writer.
 *
 *   <root>/
 *     inbox/<id>.md    captures land here automatically
 *     canon/<id>.md    the context doc; only I write here (promotion)
 *
 * The store is a plain folder of markdown so nothing is lost when the tool
 * dies. There is deliberately no database: the files ARE the source of truth,
 * any derived index is rebuildable.
 *
 * Writer discipline (`writer(canon) == {me}`): `capture`, `promote` and
 * `demote` are the only mutators, and they throw when the store was opened
 * read-only. The MCP load layer opens the store read-only, so a model
 * physically cannot write canon — the invariant is enforced by construction,
 * not by politeness.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { contentHash, shortId } from './hash.js';
import {
  RECORD_SCHEMA,
  type CaptureInput,
  type CaptureResult,
  type ListOptions,
  type Record,
  type RecentOptions,
  type SearchOptions,
  type SearchResult,
  type Source,
  type StoreApi,
  type Tier,
} from './types.js';

export interface StoreOptions {
  /** When true, all mutators throw. The load layer uses this. Default false. */
  readOnly?: boolean;
}

const TIERS: Tier[] = ['inbox', 'canon'];

export class Store implements StoreApi {
  readonly root: string;
  private readonly readOnly: boolean;

  constructor(root: string, opts: StoreOptions = {}) {
    this.root = resolve(root);
    this.readOnly = opts.readOnly ?? false;
    if (!this.readOnly) {
      for (const tier of TIERS) mkdirSync(join(this.root, tier), { recursive: true });
    }
  }

  // ---- writers -----------------------------------------------------------

  capture(input: CaptureInput): CaptureResult {
    this.assertWritable('capture');
    const hash = contentHash(input);
    const id = shortId(hash);

    const existing = this.get(id);
    if (existing) {
      // Idempotence fired: same canonical content already stored. Optionally
      // freshen the one-line note (the valuable byte) without duplicating.
      let noteUpdated = false;
      const note = input.note?.trim();
      if (note && note !== existing.note) {
        const updated: Record = { ...existing, note };
        this.writeFile(updated);
        return { record: updated, deduped: true, noteUpdated: true };
      }
      noteUpdated = false;
      return { record: existing, deduped: true, noteUpdated };
    }

    const record: Record = {
      id,
      hash,
      schema: RECORD_SCHEMA,
      tier: 'inbox',
      created: input.created ?? new Date().toISOString(),
      source: pruneSource(input.source),
      note: input.note?.trim() || undefined,
      body: input.body,
      path: this.pathFor(id, 'inbox'),
    };
    this.writeFile(record);
    return { record, deduped: false, noteUpdated: false };
  }

  promote(id: string): Record {
    this.assertWritable('promote');
    return this.move(id, 'inbox', 'canon');
  }

  demote(id: string): Record {
    this.assertWritable('demote');
    return this.move(id, 'canon', 'inbox');
  }

  // ---- readers -----------------------------------------------------------

  get(id: string): Record | null {
    // Prefer canon so a promoted record wins if a stray inbox copy exists.
    for (const tier of ['canon', 'inbox'] as Tier[]) {
      const p = this.pathFor(id, tier);
      if (existsSync(p)) return this.readFile(p, tier);
    }
    return null;
  }

  list(opts: ListOptions = {}): Record[] {
    const tiers = this.resolveTiers(opts.tier ?? 'canon');
    const out: Record[] = [];
    for (const tier of tiers) {
      const dir = join(this.root, tier);
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.md')) continue;
        out.push(this.readFile(join(dir, name), tier));
      }
    }
    return out.sort(byCreatedDesc);
  }

  recent(n: number, opts: RecentOptions = {}): Record[] {
    return this.list({ tier: opts.tier ?? 'canon' }).slice(0, Math.max(0, n));
  }

  search(query: string, opts: SearchOptions = {}): SearchResult[] {
    const limit = opts.limit ?? 10;
    const terms = tokenize(query);
    const records = this.list({ tier: opts.tier ?? 'canon' });
    if (terms.length === 0) return [];

    const scored: SearchResult[] = [];
    for (const record of records) {
      const score = scoreRecord(record, terms);
      if (score > 0) {
        scored.push({ record, score, snippet: makeSnippet(record, terms) });
      }
    }
    scored.sort((a, b) => b.score - a.score || byCreatedDesc(a.record, b.record));
    return scored.slice(0, limit);
  }

  // ---- internals ---------------------------------------------------------

  private resolveTiers(tier: Tier | 'all'): Tier[] {
    return tier === 'all' ? [...TIERS] : [tier];
  }

  private pathFor(id: string, tier: Tier): string {
    return join(this.root, tier, `${id}.md`);
  }

  private assertWritable(op: string): void {
    if (this.readOnly) {
      throw new Error(`Store is read-only; ${op}() is a writer. The load layer must not mutate the store.`);
    }
  }

  private move(id: string, from: Tier, to: Tier): Record {
    const fromPath = this.pathFor(id, from);
    const toPath = this.pathFor(id, to);
    if (existsSync(toPath) && !existsSync(fromPath)) {
      return this.readFile(toPath, to); // already there — no-op
    }
    if (!existsSync(fromPath)) {
      throw new Error(`Cannot ${from}->${to}: no record ${id} in ${from}.`);
    }
    mkdirSync(join(this.root, to), { recursive: true });
    renameSync(fromPath, toPath);
    const record = this.readFile(toPath, to);
    record.tier = to;
    this.writeFile(record); // rewrite so the tier field on disk matches
    return record;
  }

  private writeFile(record: Record): void {
    const path = this.pathFor(record.id, record.tier);
    mkdirSync(join(this.root, record.tier), { recursive: true });
    // If a copy exists in the other tier, remove it — a record lives in one tier.
    const otherTier: Tier = record.tier === 'canon' ? 'inbox' : 'canon';
    const otherPath = this.pathFor(record.id, otherTier);
    if (existsSync(otherPath)) rmSync(otherPath);
    writeFileSync(path, serialize({ ...record, path }), 'utf8');
    record.path = path;
  }

  private readFile(path: string, tier: Tier): Record {
    return parse(readFileSync(path, 'utf8'), path, tier);
  }
}

// ---- serialization (dependency-free, hand-editable frontmatter) ----------

const FENCE = '---';

/**
 * Serialize a record as markdown with a small YAML-compatible frontmatter.
 * Scalars are JSON-encoded so any character (colons, quotes, unicode) round
 * trips; that also keeps the frontmatter valid YAML for anything that reads it.
 */
function serialize(record: Record): string {
  const lines: string[] = [FENCE];
  lines.push(`schema: ${enc(record.schema)}`);
  lines.push(`id: ${enc(record.id)}`);
  lines.push(`hash: ${enc(record.hash)}`);
  lines.push(`tier: ${enc(record.tier)}`);
  lines.push(`created: ${enc(record.created)}`);
  if (record.note) lines.push(`note: ${enc(record.note)}`);
  lines.push('source:');
  lines.push(`  kind: ${enc(record.source.kind)}`);
  for (const key of ['url', 'author', 'date', 'app', 'title'] as const) {
    const v = record.source[key];
    if (v) lines.push(`  ${key}: ${enc(v)}`);
  }
  lines.push(FENCE);
  lines.push('');
  lines.push(record.body.replace(/\s+$/g, ''));
  lines.push('');
  return lines.join('\n');
}

function parse(text: string, path: string, tier: Tier): Record {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!normalized.startsWith(FENCE + '\n')) {
    throw new Error(`Record ${path} is missing frontmatter.`);
  }
  const end = normalized.indexOf('\n' + FENCE, FENCE.length);
  if (end === -1) throw new Error(`Record ${path} has an unterminated frontmatter block.`);
  const head = normalized.slice(FENCE.length + 1, end + 1);
  const body = normalized.slice(end + 1 + FENCE.length + 1).replace(/^\n+/, '').replace(/\s+$/, '');

  const top: { [k: string]: string } = {};
  const source: { [k: string]: string } = {};
  let inSource = false;
  for (const raw of head.split('\n')) {
    if (!raw.trim()) continue;
    if (/^source:\s*$/.test(raw)) {
      inSource = true;
      continue;
    }
    const indented = /^\s{2,}\S/.test(raw);
    const m = raw.match(/^\s*([A-Za-z][\w-]*):\s*(.*)$/);
    if (!m) continue;
    const key = m[1]!;
    const value = dec(m[2]!);
    if (inSource && indented) source[key] = value;
    else {
      inSource = false;
      top[key] = value;
    }
  }

  const src: Source = { kind: (source.kind as Source['kind']) ?? 'text' };
  for (const key of ['url', 'author', 'date', 'app', 'title'] as const) {
    if (source[key]) src[key] = source[key];
  }

  return {
    id: top.id ?? shortId(top.hash ?? ''),
    hash: top.hash ?? '',
    schema: RECORD_SCHEMA,
    tier: (top.tier as Tier) ?? tier,
    created: top.created ?? new Date(0).toISOString(),
    source: src,
    note: top.note || undefined,
    body,
    path,
  };
}

/** JSON-encode a scalar for frontmatter. */
function enc(v: string): string {
  return JSON.stringify(v);
}

/** Decode a frontmatter scalar. Lenient: accepts JSON or a bare string. */
function dec(v: string): string {
  const t = v.trim();
  if (!t) return '';
  if (t.startsWith('"') || t.startsWith('[') || t.startsWith('{')) {
    try {
      const parsed = JSON.parse(t);
      return typeof parsed === 'string' ? parsed : String(parsed);
    } catch {
      /* fall through to raw */
    }
  }
  // Strip surrounding single quotes if present (hand-edited YAML).
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) return t.slice(1, -1);
  return t;
}

// ---- search + sort helpers ----------------------------------------------

function pruneSource(source: Source): Source {
  const out: Source = { kind: source.kind };
  for (const key of ['url', 'author', 'date', 'app', 'title'] as const) {
    const v = source[key]?.trim();
    if (v) out[key] = v;
  }
  return out;
}

function byCreatedDesc(a: Record, b: Record): number {
  if (a.created > b.created) return -1;
  if (a.created < b.created) return 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function tokenize(s: string): string[] {
  return (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length > 1);
}

/** Weighted term-frequency score. Note and title are worth more than body. */
function scoreRecord(record: Record, terms: string[]): number {
  const note = (record.note ?? '').toLowerCase();
  const title = (record.source.title ?? '').toLowerCase();
  const meta = [record.source.author, record.source.url, record.source.app]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  const body = record.body.toLowerCase();

  let score = 0;
  for (const term of terms) {
    score += count(note, term) * 3;
    score += count(title, term) * 3;
    score += count(meta, term) * 2;
    score += count(body, term) * 1;
  }
  return score;
}

function count(haystack: string, needle: string): number {
  if (!haystack) return 0;
  let n = 0;
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    n++;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return n;
}

function makeSnippet(record: Record, terms: string[]): string {
  const hay = record.body || record.note || record.source.title || '';
  const lower = hay.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const i = lower.indexOf(term);
    if (i !== -1 && (at === -1 || i < at)) at = i;
  }
  if (at === -1) {
    const head = (record.note || record.source.title || hay).replace(/\s+/g, ' ').trim();
    return head.slice(0, 160);
  }
  const start = Math.max(0, at - 60);
  const end = Math.min(hay.length, at + 100);
  const clip = hay.slice(start, end).replace(/\s+/g, ' ').trim();
  return (start > 0 ? '…' : '') + clip + (end < hay.length ? '…' : '');
}
