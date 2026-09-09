/**
 * iMessage capture path.
 *
 * `~/Library/Messages/chat.db` is Jawaun's biggest single volume of
 * pre-existing personal context — thousands of messages of his own thinking,
 * already on disk. Closure's job is the same as for Superwhisper: notice it,
 * don't make him paste it.
 *
 * Schema notes (macOS Messages, current as of Sonoma/Sequoia):
 *   - `message.text` is the legacy plain-text column. Post-macOS-11, most rows
 *     leave it NULL and instead store an NSKeyedArchiver-serialized
 *     NSAttributedString in `message.attributedBody` (a "typedstream" blob,
 *     not a plist). We extract the plain string payload with a best-effort
 *     byte scan for the `NSString` class marker; when that fails (or there's
 *     no attributedBody at all) we fall back to `message.text`.
 *   - `message.date` is Apple-epoch **nanoseconds** since 2001-01-01T00:00:00Z
 *     (older schema versions used seconds — out of scope here; this targets
 *     the current column format).
 *   - A message reaches its thread via `chat_message_join`; `chat.guid` is the
 *     stable thread id, `handle.id` is the other party's phone/email.
 *
 * Privacy: this is intimate, personal content. Records land in
 * `~/.closure/store`, local machine only. Cloud sync (when it ships) must
 * never sync raw iMessage records without envelope encryption.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import type { CaptureInput, Provenance } from '@closure/core';
import { titleFor } from './superwhisper.js';
import { closureHome } from './license.js';

// `node:sqlite` is one of the mandatory-scheme-only builtins (like `node:test`)
// that some bundlers/transform pipelines (Vite/Vitest included) don't yet
// special-case for a plain `import`. Load it via `require` instead so it
// resolves through Node's own CJS loader — this file still only ever runs
// under Node, never bundled for a browser.
const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
export type Database = InstanceType<typeof DatabaseSync>;

/** Apple's reference epoch is 2001-01-01T00:00:00Z. Offset from Unix, in seconds. */
export const APPLE_EPOCH_OFFSET_SECONDS = 978307200;

export const PRIVACY_NOTICE =
  'iMessage capture reads intimate/personal conversations from chat.db. ' +
  'Records stay in ~/.closure/store on this machine only — cloud sync (when it ships) ' +
  'will never sync raw iMessage records without envelope encryption.';

/** Convert `message.date` (Apple-epoch nanoseconds) to an ISO 8601 UTC string. */
export function appleNsToIso(dateNs: number): string {
  const appleSeconds = dateNs / 1e9;
  const unixMs = (appleSeconds + APPLE_EPOCH_OFFSET_SECONDS) * 1000;
  return new Date(unixMs).toISOString();
}

/** Convert a Unix epoch-ms timestamp to Apple-epoch nanoseconds, for `--since` filters. */
export function unixMsToAppleNs(unixMs: number): number {
  const appleSeconds = unixMs / 1000 - APPLE_EPOCH_OFFSET_SECONDS;
  return appleSeconds * 1e9;
}

/** Resolve the chat.db location: `$IMESSAGE_DB`, else `~/Library/Messages/chat.db`. */
export function defaultDbPath(env: NodeJS.ProcessEnv): string {
  const fromEnv = env.IMESSAGE_DB?.trim();
  if (fromEnv) return path.resolve(fromEnv);
  const home = env.HOME || homedir();
  return path.join(home, 'Library', 'Messages', 'chat.db');
}

/**
 * Open chat.db read-only. Throws a clean, actionable error (missing file, or
 * no Full Disk Access) rather than letting a raw SQLite error bubble up.
 */
export function openReadOnly(dbPath: string): Database {
  if (!existsSync(dbPath)) {
    throw new Error(
      `no iMessage database found at ${dbPath}. Grant Full Disk Access to this terminal ` +
        `(System Settings → Privacy & Security → Full Disk Access), or pass --db <path> / set $IMESSAGE_DB.`,
    );
  }
  try {
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch (e) {
    throw new Error(
      `could not open iMessage database at ${dbPath}: ${(e as Error).message}. ` +
        `This usually means the terminal lacks Full Disk Access.`,
    );
  }
}

export interface RawMessageRow {
  text: string | null;
  attributedBody: Uint8Array | Buffer | null;
}

const NS_STRING_MARKER = Buffer.from('NSString', 'utf8');
/** Bytes typically separating the `NSString` class marker from its length byte
 *  in the typedstream encoding (class metadata: version + class-ref bytes). */
const NS_STRING_HEADER_SKIP = 5;
/** Marker byte indicating a 2-byte little-endian length follows, rather than
 *  the length being encoded directly in a single byte. */
const LONG_LENGTH_MARKER = 0x81;

/** Best-effort extraction of the plain-text payload from an NSKeyedArchiver
 *  `attributedBody` blob: scan for the `NSString` class marker, skip its
 *  fixed metadata header, then read a length-prefixed UTF-8 string. Returns
 *  null on anything that doesn't look like the expected shape. */
function parseAttributedBody(blob: Uint8Array | Buffer): string | null {
  try {
    const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
    const markerAt = buf.indexOf(NS_STRING_MARKER);
    if (markerAt === -1) return null;
    let cursor = markerAt + NS_STRING_MARKER.length + NS_STRING_HEADER_SKIP;
    if (cursor >= buf.length) return null;
    let length: number;
    if (buf[cursor] === LONG_LENGTH_MARKER) {
      if (cursor + 3 > buf.length) return null;
      length = buf.readUInt16LE(cursor + 1);
      cursor += 3;
    } else {
      length = buf[cursor] ?? 0;
      cursor += 1;
    }
    if (length <= 0 || cursor + length > buf.length) return null;
    const text = buf.subarray(cursor, cursor + length).toString('utf8');
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

/** Preferred body: parse `attributedBody`; fall back to plain `text`; else null. */
export function extractBody(row: RawMessageRow): string | null {
  if (row.attributedBody) {
    const parsed = parseAttributedBody(row.attributedBody);
    if (parsed) return parsed;
  }
  if (typeof row.text === 'string' && row.text.trim()) return row.text;
  return null;
}

export interface IMessageRow {
  rowid: number;
  guid: string;
  /** Apple-epoch nanoseconds, straight from message.date. */
  date: number;
  isFromMe: boolean;
  /** The other party's phone/email, when known. */
  handle: string | null;
  chatGuid: string;
  chatDisplayName: string | null;
  /** Resolved body text; '' when neither attributedBody nor text yielded text. */
  body: string;
}

/** Enumerate messages joined to their thread + handle, oldest first. Text-only —
 *  attachments/reactions are out of scope. Rows with no extractable body are
 *  still yielded (with `body: ''`) so callers can count/report skips. */
export function* iterateMessages(
  db: Database,
  opts: { sinceEpochMs?: number; limit?: number } = {},
): Generator<IMessageRow> {
  const clauses: string[] = [];
  const params: number[] = [];
  if (opts.sinceEpochMs !== undefined) {
    clauses.push('m.date >= ?');
    params.push(unixMsToAppleNs(opts.sinceEpochMs));
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const limitClause =
    opts.limit !== undefined ? `LIMIT ${Math.max(0, Math.trunc(opts.limit))}` : '';

  const sql = `
    SELECT
      m.ROWID AS rowid,
      m.guid AS guid,
      m.date AS date,
      m.is_from_me AS is_from_me,
      m.text AS text,
      m.attributedBody AS attributedBody,
      h.id AS handle,
      c.guid AS chat_guid,
      c.display_name AS chat_display_name
    FROM message m
    JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
    JOIN chat c ON c.ROWID = cmj.chat_id
    LEFT JOIN handle h ON h.ROWID = m.handle_id
    ${where}
    ORDER BY m.date ASC
    ${limitClause}
  `;
  const stmt = db.prepare(sql);
  // `message.date` is Apple-epoch nanoseconds — routinely beyond
  // Number.MAX_SAFE_INTEGER, which node:sqlite otherwise refuses to hand back
  // as a plain number. Read as BigInt and downcast; the precision lost is
  // sub-microsecond and irrelevant once we convert to a millisecond ISO date.
  stmt.setReadBigInts(true);
  const rows = (params.length ? stmt.iterate(...params) : stmt.iterate()) as Iterable<
    Record<string, unknown>
  >;
  for (const raw of rows) {
    const body =
      extractBody({
        text: (raw.text as string | null | undefined) ?? null,
        attributedBody: (raw.attributedBody as Uint8Array | null | undefined) ?? null,
      }) ?? '';
    yield {
      rowid: Number(raw.rowid),
      guid: String(raw.guid),
      date: Number(raw.date),
      isFromMe: Boolean(raw.is_from_me),
      handle: raw.handle != null ? String(raw.handle) : null,
      chatGuid: String(raw.chat_guid),
      chatDisplayName: raw.chat_display_name != null ? String(raw.chat_display_name) : null,
      body,
    };
  }
}

/** Build a CaptureInput from a resolved message row. Body is the message text,
 *  provenance carries harness=imessage, session=thread guid, path under a
 *  namespaced `imessage/<chat_guid>` prefix, and sender/direction/guid so
 *  nothing about who-said-what-when is silently lost. No `voiceFile` — text
 *  only in this pass. Returns null when there's no extractable body. */
export function messageToCaptureInput(row: IMessageRow): CaptureInput | null {
  if (!row.body) return null;
  const capturedAt = appleNsToIso(row.date);
  const direction: 'in' | 'out' = row.isFromMe ? 'out' : 'in';
  const provenance: Partial<Provenance> & {
    sender?: string;
    direction?: 'in' | 'out';
    guid?: string;
  } = {
    harness: 'imessage',
    session: row.chatGuid,
    path: `imessage/${row.chatGuid}`,
    capturedAt,
    sender: row.handle ?? undefined,
    direction,
    guid: row.guid,
  };
  const title = titleFor(row.body);
  return {
    kind: 'source',
    source: {
      medium: 'text',
      title: title || undefined,
      date: capturedAt,
    },
    body: row.body,
    provenance,
    created: capturedAt,
  };
}

// --- first-run privacy notice ------------------------------------------------

function noticeMarkerPath(env: NodeJS.ProcessEnv): string {
  return path.join(closureHome(env), 'imessage-notice-shown');
}

/** True until `markPrivacyNoticeShown` has been called once for this $CLOSURE_HOME. */
export function shouldShowPrivacyNotice(env: NodeJS.ProcessEnv): boolean {
  return !existsSync(noticeMarkerPath(env));
}

export function markPrivacyNoticeShown(env: NodeJS.ProcessEnv): void {
  const home = closureHome(env);
  mkdirSync(home, { recursive: true });
  writeFileSync(noticeMarkerPath(env), new Date().toISOString() + '\n', { mode: 0o600 });
}
