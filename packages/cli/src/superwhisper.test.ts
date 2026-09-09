/**
 * Superwhisper capture path: schema handling for both iOS (Apple-epoch datetime,
 * possibly-empty result) and macOS (ISO datetime, populated result) shapes,
 * end-to-end through `run(['superwhisper-import'])` into a temp store.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '@closure/core';
import {
  APPLE_EPOCH_OFFSET_SECONDS,
  findRecordingsDir,
  metaToCaptureInput,
  parseMeta,
  resolveCapturedAt,
  resolveTranscript,
  scanRecordings,
  titleFor,
} from './superwhisper.js';
import { run, type Io } from './run.js';

let recordings: string;
let store: string;
let home: string;

beforeEach(() => {
  recordings = mkdtempSync(join(tmpdir(), 'closure-sw-src-'));
  store = mkdtempSync(join(tmpdir(), 'closure-sw-store-'));
  home = mkdtempSync(join(tmpdir(), 'closure-sw-home-'));
});
afterEach(() => {
  rmSync(recordings, { recursive: true, force: true });
  rmSync(store, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

/** Drop one Superwhisper-shaped folder under `recordings/`. */
function mkRecording(
  folderName: string,
  meta: Record<string, unknown>,
  audio: { name: string; bytes: number } | null = { name: 'output.wav', bytes: 8 },
): string {
  const dir = join(recordings, folderName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta), 'utf8');
  if (audio) writeFileSync(join(dir, audio.name), Buffer.alloc(audio.bytes));
  return dir;
}

function mkIo(): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    env: {
      CLOSURE_STORE: store,
      CLOSURE_HOME: home,
      HOME: home,
      SUPERWHISPER_DIR: recordings,
      CLOSURE_MODE: 'local',
    },
    out: (s) => out.push(s),
    err: (e) => err.push(e),
    stdin: null,
  };
  return { io, out, err };
}

describe('parseMeta / resolveTranscript / resolveCapturedAt / titleFor', () => {
  it('parseMeta returns null on malformed JSON', () => {
    expect(parseMeta('{not json')).toBeNull();
  });

  it('resolveTranscript prefers result over rawResult over llmResult', () => {
    expect(resolveTranscript({ result: 'a', rawResult: 'b', llmResult: 'c' })).toBe('a');
    expect(resolveTranscript({ result: '', rawResult: 'b', llmResult: 'c' })).toBe('b');
    expect(resolveTranscript({ result: '', rawResult: '', llmResult: 'c' })).toBe('c');
    expect(resolveTranscript({ result: '', rawResult: '', llmResult: '' })).toBe('');
  });

  it('resolveCapturedAt handles ISO strings (macOS)', () => {
    expect(resolveCapturedAt({ datetime: '2026-09-09T15:59:48' })).toContain('2026-09-09');
  });

  it('resolveCapturedAt converts Apple-epoch float (iOS) to ISO', () => {
    // Apple epoch 0 = 2001-01-01T00:00:00Z.
    const iso = resolveCapturedAt({ datetime: 0 });
    expect(iso).toBe('2001-01-01T00:00:00.000Z');
    // Known offset: Apple → Unix is +978307200 s.
    expect(APPLE_EPOCH_OFFSET_SECONDS).toBe(978307200);
    // A recent value: iOS 2026-09-09 recording had 810662283.873664.
    const iso2 = resolveCapturedAt({ datetime: 810662283.873664 });
    expect(new Date(iso2).getUTCFullYear()).toBe(2026);
  });

  it('resolveCapturedAt falls back to folder-name Unix epoch when datetime is missing', () => {
    const iso = resolveCapturedAt({}, '1788969483');
    expect(iso).toBe('2026-09-09T15:58:03.000Z');
  });

  it('titleFor collapses whitespace and truncates at 80 chars', () => {
    expect(titleFor('  hello\n world  ')).toBe('hello world');
    const long = 'x'.repeat(200);
    const t = titleFor(long);
    expect(t.length).toBeLessThanOrEqual(80);
    expect(t.endsWith('…')).toBe(true);
  });
});

describe('findRecordingsDir', () => {
  it('prefers an explicit override when it exists', () => {
    expect(findRecordingsDir({}, recordings)).toBe(recordings);
  });
  it('returns null when override does not exist', () => {
    expect(findRecordingsDir({}, join(recordings, 'nope'))).toBeNull();
  });
  it('honors SUPERWHISPER_DIR when set', () => {
    expect(findRecordingsDir({ SUPERWHISPER_DIR: recordings })).toBe(recordings);
  });
  it('returns null when nothing exists', () => {
    // Use an isolated HOME so we don't accidentally hit a real Superwhisper dir.
    expect(findRecordingsDir({ HOME: home })).toBeNull();
  });
});

describe('scanRecordings + metaToCaptureInput', () => {
  it('yields discovered folders and skips ones without meta.json', () => {
    mkRecording('1788969483', {
      datetime: '2026-09-09T15:59:48',
      duration: 4000,
      result: 'hello world',
      modeName: 'Note',
      recordingDevice: 'BuiltInMicrophoneDevice',
    });
    // A stray directory with no meta.json — should be skipped, not throw.
    mkdirSync(join(recordings, 'not-a-recording'));

    const found = Array.from(scanRecordings(recordings));
    expect(found.length).toBe(1);
    expect(found[0]!.folderName).toBe('1788969483');
    expect(found[0]!.transcript).toBe('hello world');
    expect(found[0]!.audioPath).toContain('output.wav');
  });

  it('metaToCaptureInput builds a source record with superwhisper provenance', () => {
    mkRecording('1788969483', {
      datetime: '2026-09-09T15:59:48',
      duration: 4000,
      result: 'the alternative is to make it really easy',
      modeName: 'Note',
      recordingDevice: 'BuiltInMicrophoneDevice',
    });
    const [rec] = Array.from(scanRecordings(recordings));
    const input = metaToCaptureInput(rec!, { HOME: home });
    expect(input).not.toBeNull();
    expect(input!.kind).toBe('source');
    expect(input!.body).toBe('the alternative is to make it really easy');
    expect(input!.source?.title).toBe('the alternative is to make it really easy');
    expect(input!.provenance?.harness).toBe('superwhisper');
    expect(input!.provenance?.session).toBe('1788969483');
    expect((input!.provenance as { voiceFile?: string }).voiceFile).toContain('output.wav');
  });

  it('uses iOS meta.id as session when present, falling back to folder name', () => {
    mkRecording('1788969483', {
      id: '04B07DB6-1653-4424-B18F-FF85C84BF239',
      datetime: 810662283.873664,
      duration: 1002,
      rawResult: 'iphone transcript',
      modeName: 'Note',
    });
    const [rec] = Array.from(scanRecordings(recordings));
    const input = metaToCaptureInput(rec!, { HOME: home });
    expect(input!.provenance?.session).toBe('04B07DB6-1653-4424-B18F-FF85C84BF239');
    expect(input!.body).toBe('iphone transcript');
  });

  it('returns null for a still-processing folder (all transcript fields empty)', () => {
    mkRecording('1788969483', {
      id: '04B07DB6-1653-4424-B18F-FF85C84BF239',
      datetime: 810662283.873664,
      duration: 1002,
      result: '',
      rawResult: '',
      llmResult: '',
    });
    const [rec] = Array.from(scanRecordings(recordings));
    const input = metaToCaptureInput(rec!, { HOME: home });
    expect(input).toBeNull();
  });
});

describe('run(["superwhisper-import"]) end-to-end', () => {
  it('ingests every ready recording into inbox, skips empty ones, is idempotent', async () => {
    mkRecording('1000000001', {
      datetime: '2026-09-09T10:00:00',
      duration: 1000,
      result: 'first dictation',
      modeName: 'Note',
    });
    mkRecording('1000000002', {
      datetime: '2026-09-09T10:01:00',
      duration: 1500,
      result: 'second dictation',
      modeName: 'Local',
    });
    mkRecording('1000000003', {
      datetime: '2026-09-09T10:02:00',
      duration: 800,
      result: '',
      rawResult: '',
      llmResult: '',
    });

    const first = mkIo();
    expect(await run(['superwhisper-import', '--json'], first.io)).toBe(0);
    const summary1 = JSON.parse(first.out[0]!);
    expect(summary1.dryRun).toBe(false);
    expect(summary1.ingested).toHaveLength(2);
    expect(summary1.ingested.every((i: { deduped: boolean }) => !i.deduped)).toBe(true);
    expect(summary1.skipped).toHaveLength(1);
    expect(summary1.skipped[0].reason).toBe('empty-transcript');

    // Re-run: same folders now dedupe.
    const second = mkIo();
    expect(await run(['superwhisper-import', '--json'], second.io)).toBe(0);
    const summary2 = JSON.parse(second.out[0]!);
    expect(summary2.ingested.every((i: { deduped: boolean }) => i.deduped)).toBe(true);

    // The store now holds exactly two inbox records.
    const s = new Store(store);
    const recs = s.recent(50, { tier: 'inbox' });
    expect(recs).toHaveLength(2);
    expect(recs.every((r) => r.provenance.harness === 'superwhisper')).toBe(true);
    // Session is the folder name for macOS records.
    expect(recs.map((r) => r.provenance.session).sort()).toEqual([
      '1000000001',
      '1000000002',
    ]);
  });

  it('--dry-run reports without writing', async () => {
    mkRecording('1000000001', {
      datetime: '2026-09-09T10:00:00',
      duration: 1000,
      result: 'do not persist me',
      modeName: 'Note',
    });
    const io = mkIo();
    expect(await run(['superwhisper-import', '--dry-run', '--json'], io.io)).toBe(0);
    const summary = JSON.parse(io.out[0]!);
    expect(summary.dryRun).toBe(true);
    expect(summary.ingested).toHaveLength(1);
    const s = new Store(store);
    expect(s.recent(10, { tier: 'inbox' })).toHaveLength(0);
  });

  it('--limit caps how many folders are ingested per run', async () => {
    for (let i = 0; i < 5; i++) {
      mkRecording(String(1000000000 + i), {
        datetime: '2026-09-09T10:00:00',
        duration: 1000,
        result: `dict ${i}`,
        modeName: 'Note',
      });
    }
    const io = mkIo();
    expect(await run(['superwhisper-import', '--limit', '2', '--json'], io.io)).toBe(0);
    const summary = JSON.parse(io.out[0]!);
    expect(summary.ingested).toHaveLength(2);
  });

  it('returns 1 with a clean message when the recordings dir cannot be found', async () => {
    const io = mkIo();
    io.io.env = { CLOSURE_STORE: store, CLOSURE_HOME: home, HOME: home };
    // No SUPERWHISPER_DIR, no default dirs under this HOME → not found.
    expect(await run(['superwhisper-import'], io.io)).toBe(1);
    expect(io.err.join('\n')).toContain('no Superwhisper recordings dir found');
  });
});
