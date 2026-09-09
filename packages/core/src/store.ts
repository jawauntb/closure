/**
 * The store — v2. Two tiers of markdown, one writer.
 *
 *   <root>/inbox/<id>.md   captures + harness outputs land here automatically
 *   <root>/canon/<id>.md   the context doc; only I write here (promotion)
 *
 * Harness hooks call capture() → inbox. Only promote() (a human action) writes
 * canon. That is how "outputs are captures" coexists with the single-writer
 * rule: agents get the pen for inbox, never for canon.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { contentHash, shortId } from './hash.js';
import {
  RECORD_SCHEMA,
  type CaptureInput,
  type CaptureResult,
  type ListOptions,
  type Provenance,
  type Record,
  type RecordKind,
  type RecentOptions,
  type SearchOptions,
  type SearchResult,
  type Source,
  type StoreApi,
  type Tier,
} from './types.js';

export interface StoreOptions {
  readOnly?: boolean;
}

const TIERS: Tier[] = ['inbox', 'canon'];

export class Store implements StoreApi {
  readonly root: string;
  private readonly readOnly: boolean;

  constructor(root: string, opts: StoreOptions = {}) {
    this.root = resolve(root);
    this.readOnly = opts.readOnly ?? false;
    if (!this.readOnly) for (const tier of TIERS) mkdirSync(join(this.root, tier), { recursive: true });
  }

  capture(input: CaptureInput): CaptureResult {
    this.assertWritable('capture');
    const kind: RecordKind = input.kind ?? 'source';
    const hashInput = { kind, source: input.source, body: input.body, provenance: input.provenance };
    const hash = contentHash(hashInput);
    const id = shortId(hash);

    const existing = this.get(id);
    if (existing) {
      const why = input.why?.trim();
      if (why && why !== existing.why) {
        const updated: Record = { ...existing, why };
        this.writeFile(updated);
        return { record: updated, deduped: true, whyUpdated: true };
      }
      return { record: existing, deduped: true, whyUpdated: false };
    }

    const capturedAt = input.created ?? input.provenance?.capturedAt ?? new Date().toISOString();
    const provenance: Provenance = pruneProvenance({ ...input.provenance, capturedAt });
    const record: Record = {
      id,
      hash,
      schema: RECORD_SCHEMA,
      kind,
      tier: 'inbox',
      why: input.why?.trim() || undefined,
      source: input.source ? pruneSource(input.source) : undefined,
      provenance,
      body: input.body,
      path: this.pathFor(id, 'inbox'),
    };
    this.writeFile(record);
    return { record, deduped: false, whyUpdated: false };
  }

  promote(id: string): Record {
    this.assertWritable('promote');
    return this.move(id, 'inbox', 'canon');
  }

  demote(id: string): Record {
    this.assertWritable('demote');
    return this.move(id, 'canon', 'inbox');
  }

  get(id: string): Record | null {
    for (const tier of ['canon', 'inbox'] as Tier[]) {
      const p = this.pathFor(id, tier);
      if (existsSync(p)) return this.readFile(p, tier);
    }
    return null;
  }

  list(opts: ListOptions = {}): Record[] {
    const tiers = this.resolveTiers(opts.tier ?? 'canon');
    const kindFilter = toKindSet(opts.kind);
    const out: Record[] = [];
    for (const tier of tiers) {
      const dir = join(this.root, tier);
      if (!existsSync(dir)) continue;
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.md')) continue;
        const rec = this.readFile(join(dir, name), tier);
        if (!kindFilter || kindFilter.has(rec.kind)) out.push(rec);
      }
    }
    return out.sort(byCapturedDesc);
  }

  recent(n: number, opts: RecentOptions = {}): Record[] {
    return this.list({ tier: opts.tier ?? 'canon', kind: opts.kind }).slice(0, Math.max(0, n));
  }

  search(query: string, opts: SearchOptions = {}): SearchResult[] {
    const limit = opts.limit ?? 10;
    const terms = tokenize(query);
    const records = this.list({ tier: opts.tier ?? 'canon', kind: opts.kind });
    if (terms.length === 0) return [];
    const scored: SearchResult[] = [];
    for (const record of records) {
      const score = scoreRecord(record, terms);
      if (score > 0) scored.push({ record, score, snippet: makeSnippet(record, terms) });
    }
    scored.sort((a, b) => b.score - a.score || byCapturedDesc(a.record, b.record));
    return scored.slice(0, limit);
  }

  private resolveTiers(tier: Tier | 'all'): Tier[] {
    return tier === 'all' ? [...TIERS] : [tier];
  }
  private pathFor(id: string, tier: Tier): string {
    return join(this.root, tier, `${id}.md`);
  }
  private assertWritable(op: string): void {
    if (this.readOnly) throw new Error(`Store is read-only; ${op}() is a writer. The load layer must not mutate the store.`);
  }
  private move(id: string, from: Tier, to: Tier): Record {
    const fromPath = this.pathFor(id, from);
    const toPath = this.pathFor(id, to);
    if (existsSync(toPath) && !existsSync(fromPath)) return this.readFile(toPath, to);
    if (!existsSync(fromPath)) throw new Error(`Cannot ${from}->${to}: no record ${id} in ${from}.`);
    mkdirSync(join(this.root, to), { recursive: true });
    renameSync(fromPath, toPath);
    const record = this.readFile(toPath, to);
    record.tier = to;
    this.writeFile(record);
    return record;
  }
  private writeFile(record: Record): void {
    const path = this.pathFor(record.id, record.tier);
    mkdirSync(join(this.root, record.tier), { recursive: true });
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

const FENCE = '---';

function serialize(record: Record): string {
  const lines: string[] = [FENCE];
  lines.push(`schema: ${enc(record.schema)}`);
  lines.push(`id: ${enc(record.id)}`);
  lines.push(`hash: ${enc(record.hash)}`);
  lines.push(`kind: ${enc(record.kind)}`);
  lines.push(`tier: ${enc(record.tier)}`);
  if (record.why) lines.push(`why: ${enc(record.why)}`);
  if (record.source) {
    lines.push('source:');
    lines.push(`  medium: ${enc(record.source.medium)}`);
    for (const key of ['url', 'author', 'date', 'title'] as const) {
      const v = record.source[key];
      if (v) lines.push(`  ${key}: ${enc(v)}`);
    }
  }
  lines.push('provenance:');
  const p = record.provenance;
  for (const key of ['human', 'harness', 'model', 'session', 'device', 'os', 'path'] as const) {
    const v = p[key];
    if (v) lines.push(`  ${key}: ${enc(v)}`);
  }
  lines.push(`  captured_at: ${enc(p.capturedAt)}`);
  lines.push(FENCE);
  lines.push('');
  lines.push(record.body.replace(/\s+$/g, ''));
  lines.push('');
  return lines.join('\n');
}

function parse(text: string, path: string, tier: Tier): Record {
  const normalized = text.replace(/\r\n?/g, '\n');
  if (!normalized.startsWith(FENCE + '\n')) throw new Error(`Record ${path} is missing frontmatter.`);
  const end = normalized.indexOf('\n' + FENCE, FENCE.length);
  if (end === -1) throw new Error(`Record ${path} has an unterminated frontmatter block.`);
  const head = normalized.slice(FENCE.length + 1, end + 1);
  const body = normalized.slice(end + 1 + FENCE.length + 1).replace(/^\n+/, '').replace(/\s+$/, '');

  const top: { [k: string]: string } = {};
  const maps: { [k: string]: { [k: string]: string } } = { source: {}, provenance: {} };
  let current: string | null = null;
  for (const raw of head.split('\n')) {
    if (!raw.trim()) continue;
    const blockStart = raw.match(/^([A-Za-z][\w-]*):\s*$/);
    if (blockStart && !/^\s/.test(raw)) {
      current = blockStart[1]!;
      if (!maps[current]) maps[current] = {};
      continue;
    }
    const indented = /^\s{2,}\S/.test(raw);
    const m = raw.match(/^\s*([A-Za-z][\w-]*):\s*(.*)$/);
    if (!m) continue;
    const key = m[1]!;
    const value = dec(m[2]!);
    if (current && indented) maps[current]![key] = value;
    else {
      current = null;
      top[key] = value;
    }
  }

  const srcMap = maps.source ?? {};
  const provMap = maps.provenance ?? {};

  // v1 back-compat: note→why, created→captured_at, source.kind→source.medium.
  const why = top.why || top.note || undefined;
  const medium = srcMap.medium || srcMap.kind;
  const source: Source | undefined = medium
    ? { medium: medium as Source['medium'] }
    : undefined;
  if (source) {
    for (const key of ['url', 'author', 'date', 'title'] as const) {
      if (srcMap[key]) source[key] = srcMap[key];
    }
  }

  const provenance: Provenance = {
    capturedAt: provMap.captured_at || provMap.capturedAt || top.created || new Date(0).toISOString(),
  };
  for (const key of ['human', 'harness', 'model', 'session', 'device', 'os', 'path'] as const) {
    if (provMap[key]) provenance[key] = provMap[key];
  }

  return {
    id: top.id ?? shortId(top.hash ?? ''),
    hash: top.hash ?? '',
    schema: RECORD_SCHEMA,
    kind: (top.kind as RecordKind) || 'source',
    tier: (top.tier as Tier) ?? tier,
    why,
    source,
    provenance,
    body,
    path,
  };
}

function enc(v: string): string {
  return JSON.stringify(v);
}
function dec(v: string): string {
  const t = v.trim();
  if (!t) return '';
  if (t.startsWith('"') || t.startsWith('[') || t.startsWith('{')) {
    try {
      const parsed = JSON.parse(t);
      return typeof parsed === 'string' ? parsed : String(parsed);
    } catch { /* raw */ }
  }
  if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) return t.slice(1, -1);
  return t;
}

function pruneSource(source: Source): Source {
  const out: Source = { medium: source.medium };
  for (const key of ['url', 'author', 'date', 'title'] as const) {
    const v = source[key]?.trim();
    if (v) out[key] = v;
  }
  return out;
}
function pruneProvenance(p: Partial<Provenance> & { capturedAt: string }): Provenance {
  const out: Provenance = { capturedAt: p.capturedAt };
  for (const key of ['human', 'harness', 'model', 'session', 'device', 'os', 'path'] as const) {
    const v = p[key];
    if (typeof v === 'string' && v.trim()) out[key] = v.trim();
  }
  return out;
}

function toKindSet(kind: RecordKind | RecordKind[] | undefined): Set<RecordKind> | null {
  if (!kind) return null;
  return new Set(Array.isArray(kind) ? kind : [kind]);
}

function byCapturedDesc(a: Record, b: Record): number {
  const ax = a.provenance.capturedAt;
  const bx = b.provenance.capturedAt;
  if (ax > bx) return -1;
  if (ax < bx) return 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function tokenize(s: string): string[] {
  return (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => t.length > 1);
}
function scoreRecord(record: Record, terms: string[]): number {
  const why = (record.why ?? '').toLowerCase();
  const title = (record.source?.title ?? '').toLowerCase();
  const meta = [record.source?.author, record.source?.url, record.provenance.harness, record.provenance.path]
    .filter(Boolean).join(' ').toLowerCase();
  const bodyText = record.body.toLowerCase();
  let score = 0;
  for (const term of terms) {
    score += count(why, term) * 3;
    score += count(title, term) * 3;
    score += count(meta, term) * 2;
    score += count(bodyText, term) * 1;
  }
  return score;
}
function count(haystack: string, needle: string): number {
  if (!haystack) return 0;
  let n = 0;
  let i = haystack.indexOf(needle);
  while (i !== -1) { n++; i = haystack.indexOf(needle, i + needle.length); }
  return n;
}
function makeSnippet(record: Record, terms: string[]): string {
  const hay = record.body || record.why || record.source?.title || '';
  const lower = hay.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const i = lower.indexOf(term);
    if (i !== -1 && (at === -1 || i < at)) at = i;
  }
  if (at === -1) {
    const head = (record.why || record.source?.title || hay).replace(/\s+/g, ' ').trim();
    return head.slice(0, 160);
  }
  const start = Math.max(0, at - 60);
  const end = Math.min(hay.length, at + 100);
  const clip = hay.slice(start, end).replace(/\s+/g, ' ').trim();
  return (start > 0 ? '…' : '') + clip + (end < hay.length ? '…' : '');
}
