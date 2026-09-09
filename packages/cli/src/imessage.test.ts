/**
 * iMessage capture path: attributedBody/text extraction, Apple-epoch dates,
 * the message/chat/handle join, and end-to-end through
 * `run(['imessage-import'])` against a small on-disk chat.db fixture.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// See imessage.ts for why this goes through `require` rather than a static
// `import` — Vitest's Vite-based transform doesn't resolve `node:sqlite`.
const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite');
import { Store } from '@closure/core';
import {
  APPLE_EPOCH_OFFSET_SECONDS,
  appleNsToIso,
  defaultDbPath,
  extractBody,
  iterateMessages,
  messageToCaptureInput,
  openReadOnly,
  unixMsToAppleNs,
} from './imessage.js';
import { run, type Io } from './run.js';

let dbDir: string;
let dbPath: string;
let store: string;
let home: string;

beforeEach(() => {
  dbDir = mkdtempSync(join(tmpdir(), 'closure-imsg-db-'));
  dbPath = join(dbDir, 'chat.db');
  store = mkdtempSync(join(tmpdir(), 'closure-imsg-store-'));
  home = mkdtempSync(join(tmpdir(), 'closure-imsg-home-'));
});
afterEach(() => {
  rmSync(dbDir, { recursive: true, force: true });
  rmSync(store, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

/** Build an NSKeyedArchiver-ish `attributedBody` blob that `extractBody`'s
 *  best-effort scanner can parse: junk … `NSString` … 5 header bytes …
 *  1-byte length … utf8 payload … junk. Mirrors the real on-disk shape closely
 *  enough for this to be a meaningful test, without needing a real archive. */
function mkAttributedBodyBlob(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length >= 0x81) throw new Error('fixture helper only supports short strings');
  return Buffer.concat([
    Buffer.from([0x04, 0x0b]),
    Buffer.from('streamtyped junk NSMutableAttributedString NSObject ', 'utf8'),
    Buffer.from('NSString', 'utf8'),
    Buffer.alloc(5, 0), // fixed class-metadata header this parser skips over
    Buffer.from([payload.length]),
    payload,
    Buffer.from(' trailing junk NSDictionary NSAttributeName', 'utf8'),
  ]);
}

const BASE = Date.parse('2026-01-01T00:00:00.000Z');
const HOUR = 3600_000;

interface FixtureMessage {
  guid: string;
  chatGuid: string;
  handle: string | null;
  isFromMe: 0 | 1;
  text: string | null;
  attributedBody: Buffer | null;
  atMs: number;
}

/** 2 chats, 5 messages: one attributedBody-only, one text-only, one empty,
 *  and two more plain-text messages in the second chat for --since/dedupe
 *  coverage. Returns the fixture rows in date order for assertions. */
function buildFixtureDb(path: string): FixtureMessage[] {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
    CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, display_name TEXT);
    CREATE TABLE message (
      ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB,
      date INTEGER, is_from_me INTEGER, handle_id INTEGER
    );
    CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
  `);
  db.prepare('INSERT INTO handle (ROWID, id) VALUES (?, ?)').run(1, 'jane@example.com');
  db.prepare('INSERT INTO handle (ROWID, id) VALUES (?, ?)').run(2, '+15551234567');
  db.prepare('INSERT INTO chat (ROWID, guid, display_name) VALUES (?, ?, ?)').run(
    1,
    'chatA-guid',
    null,
  );
  db.prepare('INSERT INTO chat (ROWID, guid, display_name) VALUES (?, ?, ?)').run(
    2,
    'chatB-guid',
    null,
  );

  const fixtures: FixtureMessage[] = [
    {
      guid: 'm1-attributed',
      chatGuid: 'chatA-guid',
      handle: 'jane@example.com',
      isFromMe: 0,
      text: null,
      attributedBody: mkAttributedBodyBlob('first message body'),
      atMs: BASE,
    },
    {
      guid: 'm2-plaintext',
      chatGuid: 'chatA-guid',
      handle: 'jane@example.com',
      isFromMe: 1,
      text: 'second message plain text',
      attributedBody: null,
      atMs: BASE + HOUR,
    },
    {
      guid: 'm3-empty',
      chatGuid: 'chatA-guid',
      handle: 'jane@example.com',
      isFromMe: 0,
      text: null,
      attributedBody: null,
      atMs: BASE + 2 * HOUR,
    },
    {
      guid: 'm4-chatb',
      chatGuid: 'chatB-guid',
      handle: '+15551234567',
      isFromMe: 0,
      text: 'third chat message',
      attributedBody: null,
      atMs: BASE + 3 * HOUR,
    },
    {
      guid: 'm5-chatb',
      chatGuid: 'chatB-guid',
      handle: '+15551234567',
      isFromMe: 1,
      text: 'fourth chat message',
      attributedBody: null,
      atMs: BASE + 4 * HOUR,
    },
  ];

  const handleRowidFor = (h: string | null): number | null =>
    h === 'jane@example.com' ? 1 : h === '+15551234567' ? 2 : null;
  const chatRowidFor = (g: string): number => (g === 'chatA-guid' ? 1 : 2);

  const insertMsg = db.prepare(
    'INSERT INTO message (ROWID, guid, text, attributedBody, date, is_from_me, handle_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const insertJoin = db.prepare('INSERT INTO chat_message_join (chat_id, message_id) VALUES (?, ?)');
  fixtures.forEach((f, i) => {
    const rowid = i + 1;
    insertMsg.run(
      rowid,
      f.guid,
      f.text,
      f.attributedBody,
      unixMsToAppleNs(f.atMs),
      f.isFromMe,
      handleRowidFor(f.handle),
    );
    insertJoin.run(chatRowidFor(f.chatGuid), rowid);
  });

  db.close();
  return fixtures;
}

function mkIo(): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    env: { CLOSURE_STORE: store, CLOSURE_HOME: home, HOME: home, IMESSAGE_DB: dbPath, CLOSURE_MODE: 'local' },
    out: (s) => out.push(s),
    err: (e) => err.push(e),
    stdin: null,
  };
  return { io, out, err };
}

describe('extractBody', () => {
  it('parses the plain-text payload out of an attributedBody blob', () => {
    const blob = mkAttributedBodyBlob('hello from attributedBody');
    expect(extractBody({ text: null, attributedBody: blob })).toBe('hello from attributedBody');
  });

  it('prefers attributedBody over text when both are present', () => {
    const blob = mkAttributedBodyBlob('from blob');
    expect(extractBody({ text: 'from text column', attributedBody: blob })).toBe('from blob');
  });

  it('falls back to text when attributedBody is absent', () => {
    expect(extractBody({ text: 'plain text body', attributedBody: null })).toBe('plain text body');
  });

  it('falls back to text when attributedBody does not parse', () => {
    const junk = Buffer.from('not an archive at all', 'utf8');
    expect(extractBody({ text: 'fallback text', attributedBody: junk })).toBe('fallback text');
  });

  it('returns null when neither yields text', () => {
    expect(extractBody({ text: null, attributedBody: null })).toBeNull();
    expect(extractBody({ text: '   ', attributedBody: null })).toBeNull();
  });
});

describe('Apple-epoch conversion', () => {
  it('appleNsToIso(0) is the Apple reference epoch', () => {
    expect(appleNsToIso(0)).toBe('2001-01-01T00:00:00.000Z');
    expect(APPLE_EPOCH_OFFSET_SECONDS).toBe(978307200);
  });

  it('unixMsToAppleNs / appleNsToIso round-trip to millisecond precision', () => {
    const unixMs = Date.parse('2026-09-09T15:59:48.000Z');
    const iso = appleNsToIso(unixMsToAppleNs(unixMs));
    expect(iso).toBe('2026-09-09T15:59:48.000Z');
  });
});

describe('defaultDbPath', () => {
  it('honors $IMESSAGE_DB', () => {
    expect(defaultDbPath({ IMESSAGE_DB: '/tmp/custom/chat.db' })).toBe('/tmp/custom/chat.db');
  });

  it('defaults to ~/Library/Messages/chat.db', () => {
    expect(defaultDbPath({ HOME: '/Users/x' })).toBe('/Users/x/Library/Messages/chat.db');
  });
});

describe('openReadOnly', () => {
  it('throws a clean, actionable error when the db file is missing', () => {
    expect(() => openReadOnly(join(dbDir, 'nope.db'))).toThrow(/no iMessage database found/);
  });

  it('opens an existing db read-only', () => {
    buildFixtureDb(dbPath);
    const db = openReadOnly(dbPath);
    expect(() => db.exec("insert into message (guid) values ('x')")).toThrow();
    db.close();
  });
});

describe('iterateMessages + messageToCaptureInput', () => {
  it('joins message + chat + handle, ordered ascending, and maps to CaptureInput', () => {
    const fixtures = buildFixtureDb(dbPath);
    const db = openReadOnly(dbPath);
    const rows = Array.from(iterateMessages(db));
    db.close();

    expect(rows.map((r) => r.guid)).toEqual(fixtures.map((f) => f.guid));
    expect(rows[0]!.body).toBe('first message body');
    expect(rows[1]!.body).toBe('second message plain text');
    expect(rows[2]!.body).toBe(''); // empty fixture: no extractable body

    const input1 = messageToCaptureInput(rows[0]!);
    expect(input1).not.toBeNull();
    expect(input1!.kind).toBe('source');
    expect(input1!.body).toBe('first message body');
    expect(input1!.source?.medium).toBe('text');
    expect(input1!.provenance?.harness).toBe('imessage');
    expect(input1!.provenance?.session).toBe('chatA-guid');
    expect(input1!.provenance?.path).toBe('imessage/chatA-guid');
    expect((input1!.provenance as { sender?: string }).sender).toBe('jane@example.com');
    expect((input1!.provenance as { direction?: string }).direction).toBe('in');

    const outbound = messageToCaptureInput(rows[1]!);
    expect((outbound!.provenance as { direction?: string }).direction).toBe('out');

    expect(messageToCaptureInput(rows[2]!)).toBeNull(); // empty body -> skip
  });

  it('respects --since via sinceEpochMs and limit', () => {
    buildFixtureDb(dbPath);
    const db = openReadOnly(dbPath);
    const rows = Array.from(iterateMessages(db, { sinceEpochMs: BASE + HOUR, limit: 1 }));
    db.close();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.guid).toBe('m2-plaintext');
  });
});

describe('run(["imessage-import"]) end-to-end', () => {
  it('returns a clean error when the db cannot be found', async () => {
    const io = mkIo();
    io.io.env = { CLOSURE_STORE: store, CLOSURE_HOME: home, HOME: home, IMESSAGE_DB: join(dbDir, 'missing.db') };
    expect(await run(['imessage-import'], io.io)).toBe(1);
    expect(io.err.join('\n')).toContain('no iMessage database found');
  });

  it('--dry-run reports without writing', async () => {
    buildFixtureDb(dbPath);
    const io = mkIo();
    expect(await run(['imessage-import', '--dry-run', '--json'], io.io)).toBe(0);
    const summary = JSON.parse(io.out[0]!);
    expect(summary.dryRun).toBe(true);
    expect(summary.ingested).toHaveLength(4); // 5 messages, 1 empty skipped
    expect(summary.skipped).toHaveLength(1);
    expect(summary.skipped[0].reason).toBe('no-body');
    const s = new Store(store);
    expect(s.recent(10, { tier: 'all' })).toHaveLength(0);
  });

  it('--since filters out everything before the cutoff', async () => {
    buildFixtureDb(dbPath);
    const io = mkIo();
    expect(
      await run(
        ['imessage-import', '--since', new Date(BASE + 2.5 * HOUR).toISOString(), '--json'],
        io.io,
      ),
    ).toBe(0);
    const summary = JSON.parse(io.out[0]!);
    expect(summary.ingested).toHaveLength(2);
    expect(summary.ingested.map((i: { guid: string }) => i.guid).sort()).toEqual([
      'm4-chatb',
      'm5-chatb',
    ]);
    expect(summary.skipped).toHaveLength(0);
  });

  it('is idempotent: rerunning the same window dedupes every message', async () => {
    buildFixtureDb(dbPath);
    const since = new Date(BASE - HOUR).toISOString();

    const first = mkIo();
    expect(await run(['imessage-import', '--since', since, '--json'], first.io)).toBe(0);
    const summary1 = JSON.parse(first.out[0]!);
    expect(summary1.ingested).toHaveLength(4);
    expect(summary1.ingested.every((i: { deduped: boolean }) => !i.deduped)).toBe(true);

    const second = mkIo();
    expect(await run(['imessage-import', '--since', since, '--json'], second.io)).toBe(0);
    const summary2 = JSON.parse(second.out[0]!);
    expect(summary2.ingested).toHaveLength(4);
    expect(summary2.ingested.every((i: { deduped: boolean }) => i.deduped)).toBe(true);

    const s = new Store(store);
    expect(s.recent(50, { tier: 'inbox' })).toHaveLength(4);
  });

  it('defaults --since to the most-recently captured iMessage, so a bare rerun only revisits the tail', async () => {
    buildFixtureDb(dbPath);

    const first = mkIo();
    expect(await run(['imessage-import', '--json'], first.io)).toBe(0);
    expect(JSON.parse(first.out[0]!).ingested).toHaveLength(4);

    const second = mkIo();
    expect(await run(['imessage-import', '--json'], second.io)).toBe(0);
    const summary2 = JSON.parse(second.out[0]!);
    // Only the last-captured message's timestamp is >= the new cursor.
    expect(summary2.ingested).toHaveLength(1);
    expect(summary2.ingested[0].guid).toBe('m5-chatb');
    expect(summary2.ingested[0].deduped).toBe(true);
  });

  it('prints the privacy notice once, on the first non-dry-run import', async () => {
    buildFixtureDb(dbPath);
    const first = mkIo();
    await run(['imessage-import'], first.io);
    expect(first.err.some((l) => l.includes('intimate/personal'))).toBe(true);

    const second = mkIo();
    await run(['imessage-import'], second.io);
    expect(second.err.some((l) => l.includes('intimate/personal'))).toBe(false);
  });
});
