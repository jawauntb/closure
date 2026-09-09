/**
 * Closure core contract — the record schema and store surface.
 *
 * This file is the spec. Every package (normalize, mcp-server, cli, the
 * capture extensions) codes against these types. Do NOT change the shape of
 * the public types without updating docs/ARCHITECTURE.md and every consumer,
 * because the invariants in the proposal depend on them:
 *
 *   hash(normalize(x)) == hash(normalize(x))   -- same thing, same record
 *   canon ⊆ store, writer(canon) == {me}       -- single writer holds
 *   load(canon) available to every model       -- no per-model re-explaining
 */

/** The kind of thing a share sheet / extension handed us. */
export type SourceKind =
  | 'url'
  | 'selection'
  | 'screenshot'
  | 'pdf'
  | 'tweet'
  | 'text';

/** Two tiers. Inbox is where captures land. Canon is the context doc I write. */
export type Tier = 'inbox' | 'canon';

/** Schema tag stamped into every record's frontmatter. Bump on breaking change. */
export const RECORD_SCHEMA = 'closure/record@1' as const;

/**
 * Provenance for a capture. Everything a model would otherwise have to
 * reconstruct or ask me for. `url` is canonicalized before hashing.
 */
export interface Source {
  kind: SourceKind;
  /** Canonical URL of the source, if any. */
  url?: string;
  /** Author / handle, if known. */
  author?: string;
  /** Source publish date (ISO 8601 or free text as given), if known. */
  date?: string;
  /** The app the capture came from (e.g. "Safari", "X", "Files"). */
  app?: string;
  /** Human title of the source. */
  title?: string;
}

/**
 * What the capture layer hands to the store. `body` is ALREADY normalized
 * markdown (the normalize package produces it). The store is dumb about
 * content; normalize owns the "strip to text" step.
 */
export interface CaptureInput {
  source: Source;
  /** Normalized markdown body — the content the model reads. */
  body: string;
  /**
   * The single line from me saying why this matters. The most valuable byte
   * in the system and the only one a model can't reconstruct. Optional.
   */
  note?: string;
  /**
   * Capture timestamp override (ISO 8601). Defaults to now. Present so a
   * replayed / imported capture keeps its original time.
   */
  created?: string;
}

/** A stored record, as materialized from a markdown file on disk. */
export interface Record {
  /** Short content id (16 hex chars of `hash`). Used as the filename. */
  id: string;
  /** Full content hash (sha256 hex). The idempotence key. */
  hash: string;
  /** Schema tag. */
  schema: typeof RECORD_SCHEMA;
  tier: Tier;
  /** ISO 8601 capture time. */
  created: string;
  source: Source;
  note?: string;
  /** Normalized markdown body. */
  body: string;
  /** Absolute path to the markdown file backing this record. */
  path: string;
}

/** Result of a capture. `deduped` is true when the content already existed. */
export interface CaptureResult {
  record: Record;
  /** True when hash already existed — the idempotence invariant fired. */
  deduped: boolean;
  /** True when an existing record's note was updated by this capture. */
  noteUpdated: boolean;
}

/** A single search hit. Higher `score` is more relevant. */
export interface SearchResult {
  record: Record;
  score: number;
  /** Short excerpt around the best match, for display. */
  snippet: string;
}

export interface SearchOptions {
  /** Which tier(s) to search. Default: 'canon' — models read canon by default. */
  tier?: Tier | 'all';
  /** Max results. Default 10. */
  limit?: number;
}

export interface ListOptions {
  tier?: Tier | 'all';
}

export interface RecentOptions {
  tier?: Tier | 'all';
}

/**
 * The store surface. One implementation lives in ./store.ts.
 *
 * Writer discipline: `capture` and `promote` are the ONLY writers. The MCP
 * load layer is constructed read-only and must never call them — that is how
 * `writer(canon) == {me}` is enforced in code, not just convention.
 */
export interface StoreApi {
  /** Idempotent capture. Same normalized content → same record, no duplicate. */
  capture(input: CaptureInput): CaptureResult;
  /** Move a record from inbox to canon. The single-writer promotion. */
  promote(id: string): Record;
  /** Demote a record from canon back to inbox (undo a promotion). */
  demote(id: string): Record;
  /** Fetch one record by id (searches both tiers). */
  get(id: string): Record | null;
  /** List records. Default: canon. */
  list(opts?: ListOptions): Record[];
  /** Full-text-ish search. Default tier: canon. */
  search(query: string, opts?: SearchOptions): SearchResult[];
  /** N most recent records by capture time. Default tier: canon. */
  recent(n: number, opts?: RecentOptions): Record[];
}
