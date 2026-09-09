/**
 * Closure core contract — v2, the "harness dimension" collapse.
 *
 * Ruling: outputs are captures. The n×m×… space (models × harnesses ×
 * sessions × devices × OSes × humans × outputs) is NOT enumerated. Every
 * record carries one schema with provenance, and the store is the fixed point.
 *
 * Invariants (executable in store.test.ts):
 *   hash(normalize(x)) == hash(normalize(x))     -- same thing, same record
 *   canon ⊆ store, writer(canon) == {me}         -- single writer (promotion)
 *   load(canon) available to every model         -- MCP
 *   outputs ⊆ captures                           -- a harness output is a record
 *   ∀ harness h: load_h(canon) ⊇ outputs_of(¬h)  -- fixed point across harnesses
 */

/** What a record IS — its role. The record-level `kind`. */
export type RecordKind = 'source' | 'output' | 'correction' | 'decision';

/** The media type of a `source` capture. (Was v1's SourceKind.) */
export type Medium = 'url' | 'selection' | 'screenshot' | 'pdf' | 'tweet' | 'text';

/** The harness that produced/captured the record. Extensible; unknown → string. */
export type Harness =
  | 'claude-code'
  | 'claude-chat'
  | 'chatgpt'
  | 'codex'
  | 'browser'
  | 'ios-share'
  | 'manual'
  | (string & {});

/** OS provenance. Extensible. */
export type OS = 'ios' | 'ipados' | 'macos' | 'windows' | 'linux' | (string & {});

export type Tier = 'inbox' | 'canon';

export const RECORD_SCHEMA = 'closure/record@2' as const;

/** Media origin of a capture — present mainly for kind:'source'. */
export interface Source {
  medium: Medium;
  url?: string;
  author?: string;
  /** Source publish date (ISO 8601 or free text). */
  date?: string;
  title?: string;
}

/**
 * Provenance — the collapse. Sessions, devices, OSes, humans, harnesses stop
 * being cases and become metadata on one record.
 */
export interface Provenance {
  /** q=1 for now. */
  human?: string;
  harness?: Harness;
  /** Model string if known. */
  model?: string;
  /** Harness session id if available. */
  session?: string;
  /** Hostname or phone name. */
  device?: string;
  os?: OS;
  /** Repo path — for kind:'output' records produced in a repo. */
  path?: string;
  /** ISO 8601 capture time. Always set by the store on write. */
  capturedAt: string;
}

/** What the capture layer hands to the store. `body` is normalized markdown. */
export interface CaptureInput {
  /** Role. Default 'source'. */
  kind?: RecordKind;
  /** Media origin (for sources). */
  source?: Source;
  /** Normalized markdown body — what the model reads. */
  body: string;
  /** The single line saying why this matters. Was v1's `note`. */
  why?: string;
  /** Provenance fields the caller can supply (capturedAt filled if absent). */
  provenance?: Partial<Provenance>;
  /** capturedAt override (ISO 8601); defaults to now. */
  created?: string;
}

export interface Record {
  id: string;
  hash: string;
  schema: typeof RECORD_SCHEMA;
  kind: RecordKind;
  tier: Tier;
  why?: string;
  /** Present for sources; may be absent for outputs/corrections/decisions. */
  source?: Source;
  provenance: Provenance;
  body: string;
  path: string;
}

export interface CaptureResult {
  record: Record;
  deduped: boolean;
  /** True when an existing record's `why` was refreshed by this capture. */
  whyUpdated: boolean;
}

export interface SearchResult {
  record: Record;
  score: number;
  snippet: string;
}

export interface SearchOptions {
  tier?: Tier | 'all';
  limit?: number;
  /** Restrict to one or more record kinds. */
  kind?: RecordKind | RecordKind[];
}

export interface ListOptions {
  tier?: Tier | 'all';
  kind?: RecordKind | RecordKind[];
}

export interface RecentOptions {
  tier?: Tier | 'all';
  kind?: RecordKind | RecordKind[];
}

export interface StoreApi {
  capture(input: CaptureInput): CaptureResult;
  promote(id: string): Record;
  demote(id: string): Record;
  get(id: string): Record | null;
  list(opts?: ListOptions): Record[];
  search(query: string, opts?: SearchOptions): SearchResult[];
  recent(n: number, opts?: RecentOptions): Record[];
}
