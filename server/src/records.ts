// src/records.ts
//
// The hosted store (SPEC.md: "The store is hosted, not local."). SQLite via
// node's built-in `node:sqlite` — no new dependency. One table, one FTS5
// index for search, two tiers (inbox/canon) exactly like the local-FS store
// in packages/core/src/store.ts, just persisted server-side instead of as a
// folder of markdown.
//
// `node:sqlite` is loaded via `require` (not a static `import`) for the same
// reason packages/cli/src/imessage.ts does it: some bundlers/transform
// pipelines don't yet special-case this builtin for a plain ESM import.

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
type Database = InstanceType<typeof DatabaseSync>;

export type Tier = "inbox" | "canon";

export interface CaptureBody {
  kind: string;
  medium?: string;
  title?: string;
  body: string;
  why?: string;
}

export interface InsertInput extends CaptureBody {
  hash: string;
  provenance: unknown;
}

/** List/search shape — no body, no provenance (keeps list responses light). */
export interface RecordSummary {
  hash: string;
  tier: Tier;
  kind: string;
  medium: string | null;
  title: string | null;
  why: string | null;
  created_at: number;
  promoted_at: number | null;
}

/** Full record shape — includes body + parsed provenance. */
export interface RecordFull extends RecordSummary {
  body: string;
  provenance: unknown;
}

// --- content identity ---------------------------------------------------
//
// Mirrors packages/core/src/hash.ts's canonicalizeBody + sha256 approach
// (same invariant: hash(normalize(x)) == hash(normalize(x))), adapted to the
// hosted capture shape (kind, medium, title, body, why) since that's flatter
// than the CaptureInput/Source shape the local store uses. Provenance is
// excluded from the hash on purpose — the same content captured from two
// devices must dedupe to one row.

function canonicalizeBody(body: string): string {
  return body
    .normalize("NFC")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function contentHash(input: CaptureBody): string {
  const canonical = [
    input.kind,
    (input.medium ?? "").trim(),
    (input.title ?? "").trim(),
    canonicalizeBody(input.body),
    (input.why ?? "").trim(),
  ].join(" ");
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

// --- db bootstrap ---------------------------------------------------------

function resolveDbPath(): string {
  const dir = process.env.LICENSE_DB_DIR || "./data";
  return join(dir, "records.db");
}

let db: Database | null = null;
let dbPath: string | null = null;

function getDb(): Database {
  const path = resolveDbPath();
  if (db && dbPath === path) return db;
  if (db) db.close();
  mkdirSync(dirname(path), { recursive: true });
  db = new DatabaseSync(path);
  dbPath = path;
  bootstrap(db);
  return db;
}

function bootstrap(database: Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS records (
      hash        TEXT PRIMARY KEY,
      tier        TEXT NOT NULL,
      kind        TEXT NOT NULL,
      medium      TEXT,
      title       TEXT,
      body        TEXT NOT NULL,
      why         TEXT,
      provenance  TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      promoted_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_records_tier_created ON records(tier, created_at DESC);
    CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5(
      title, body, why, content='records', content_rowid='rowid'
    );
    CREATE TRIGGER IF NOT EXISTS records_ai AFTER INSERT ON records BEGIN
      INSERT INTO records_fts(rowid, title, body, why) VALUES (new.rowid, new.title, new.body, new.why);
    END;
    CREATE TRIGGER IF NOT EXISTS records_ad AFTER DELETE ON records BEGIN
      INSERT INTO records_fts(records_fts, rowid, title, body, why) VALUES('delete', old.rowid, old.title, old.body, old.why);
    END;
    CREATE TRIGGER IF NOT EXISTS records_au AFTER UPDATE ON records BEGIN
      INSERT INTO records_fts(records_fts, rowid, title, body, why) VALUES('delete', old.rowid, old.title, old.body, old.why);
      INSERT INTO records_fts(rowid, title, body, why) VALUES (new.rowid, new.title, new.body, new.why);
    END;
  `);
}

/** Test-only: drop the cached connection so a new LICENSE_DB_DIR takes effect. */
export function _resetForTests(): void {
  if (db) db.close();
  db = null;
  dbPath = null;
}

// --- row shaping -----------------------------------------------------------

interface Row {
  hash: string;
  tier: string;
  kind: string;
  medium: string | null;
  title: string | null;
  body: string;
  why: string | null;
  provenance: string;
  created_at: number | bigint;
  promoted_at: number | bigint | null;
}

function toSummary(row: Row): RecordSummary {
  return {
    hash: row.hash,
    tier: row.tier as Tier,
    kind: row.kind,
    medium: row.medium,
    title: row.title,
    why: row.why,
    created_at: Number(row.created_at),
    promoted_at: row.promoted_at === null ? null : Number(row.promoted_at),
  };
}

function toFull(row: Row): RecordFull {
  let provenance: unknown = {};
  try {
    provenance = JSON.parse(row.provenance);
  } catch {
    provenance = {};
  }
  return { ...toSummary(row), body: row.body, provenance };
}

// --- api ---------------------------------------------------------------

/** Insert a new record if `hash` isn't already present. No-op on conflict. */
export function insertRecord(input: InsertInput): { hash: string; tier: Tier; created: boolean; created_at: number } {
  const database = getDb();
  const created_at = Date.now();
  const stmt = database.prepare(`
    INSERT INTO records (hash, tier, kind, medium, title, body, why, provenance, created_at)
    VALUES (?, 'inbox', ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(hash) DO NOTHING
  `);
  const result = stmt.run(
    input.hash,
    input.kind,
    input.medium ?? null,
    input.title ?? null,
    input.body,
    input.why ?? null,
    JSON.stringify(input.provenance ?? {}),
    created_at,
  );
  const created = Number(result.changes) > 0;
  const existing = getByHash(input.hash);
  return { hash: input.hash, tier: existing?.tier ?? "inbox", created, created_at: existing?.created_at ?? created_at };
}

export function getByHash(hash: string): RecordFull | null {
  const database = getDb();
  const row = database.prepare(`SELECT * FROM records WHERE hash = ?`).get(hash) as Row | undefined;
  return row ? toFull(row) : null;
}

export function promote(hash: string): RecordSummary | null {
  const database = getDb();
  const promoted_at = Date.now();
  database.prepare(`UPDATE records SET tier = 'canon', promoted_at = ? WHERE hash = ?`).run(promoted_at, hash);
  const row = database.prepare(`SELECT * FROM records WHERE hash = ?`).get(hash) as Row | undefined;
  return row ? toSummary(row) : null;
}

export function demote(hash: string): RecordSummary | null {
  const database = getDb();
  database.prepare(`UPDATE records SET tier = 'inbox', promoted_at = NULL WHERE hash = ?`).run(hash);
  const row = database.prepare(`SELECT * FROM records WHERE hash = ?`).get(hash) as Row | undefined;
  return row ? toSummary(row) : null;
}

export function recentByTier(tier: Tier | "all", limit: number): RecordSummary[] {
  const database = getDb();
  const sql =
    tier === "all"
      ? `SELECT * FROM records ORDER BY created_at DESC LIMIT ?`
      : `SELECT * FROM records WHERE tier = ? ORDER BY created_at DESC LIMIT ?`;
  const rows =
    tier === "all"
      ? (database.prepare(sql).all(limit) as unknown as Row[])
      : (database.prepare(sql).all(tier, limit) as unknown as Row[]);
  return rows.map(toSummary);
}

/** Build a safe FTS5 MATCH expression: AND of quoted terms, so arbitrary
 *  user input (hyphens, punctuation) can't produce an FTS5 syntax error. */
function ftsQuery(q: string): string {
  const terms = q.trim().split(/\s+/).filter(Boolean);
  return terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(" ");
}

export function search(query: string, tier: Tier | "all", limit: number): (RecordSummary & { snippet: string })[] {
  const q = ftsQuery(query);
  if (!q) return [];
  const database = getDb();
  const sql =
    tier === "all"
      ? `SELECT r.* FROM records_fts JOIN records r ON r.rowid = records_fts.rowid WHERE records_fts MATCH ? ORDER BY bm25(records_fts) LIMIT ?`
      : `SELECT r.* FROM records_fts JOIN records r ON r.rowid = records_fts.rowid WHERE records_fts MATCH ? AND r.tier = ? ORDER BY bm25(records_fts) LIMIT ?`;
  const rows =
    tier === "all"
      ? (database.prepare(sql).all(q, limit) as unknown as Row[])
      : (database.prepare(sql).all(q, tier, limit) as unknown as Row[]);
  return rows.map((row) => ({ ...toSummary(row), snippet: snippetOf(row) }));
}

function snippetOf(row: Row): string {
  const flat = (row.body || row.why || row.title || "").replace(/\s+/g, " ").trim();
  return flat.length > 160 ? flat.slice(0, 160).trimEnd() + "…" : flat;
}
