/**
 * Superwhisper capture path.
 *
 * The context exists. Every Superwhisper dictation is already a folder of
 * `{output.wav, meta.json}` on disk. Closure's job is not to make the user
 * paste it — it's to notice it and put it in the store.
 *
 * We handle both on-disk schemas:
 *   - macOS app: datetime is an ISO string, no `id` field (folder name is the id),
 *     result/rawResult/llmResult populated.
 *   - iOS app (iCloud): datetime is Apple-epoch float (seconds since 2001-01-01),
 *     has an `id` UUID, result may be empty while still processing.
 *
 * Missing-fields policy: lenient. Any parseable JSON with a duration and one
 * of {result, rawResult, llmResult} non-empty is a valid capture. Empty-body
 * folders (still processing on iOS) are skipped, not errored.
 */
import { existsSync, readFileSync, readdirSync, statSync, watch, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { CaptureInput, Provenance } from '@closure/core';

export interface SuperwhisperMeta {
  /** Present on iOS; on macOS use the folder name. */
  id?: string;
  folderName?: string;
  /** ISO 8601 on macOS, Apple-epoch float (s since 2001-01-01) on iOS. */
  datetime?: string | number;
  /** Duration in ms. */
  duration?: number;
  /** Final delivered text — populated on macOS, may be "" on iOS. */
  result?: string;
  /** Raw transcript before any LLM post-processing. */
  rawResult?: string;
  /** LLM-post-processed text, when a mode uses one. */
  llmResult?: string;
  modeName?: string;
  modelName?: string;
  voiceModelName?: string;
  languageModelName?: string;
  recordingDevice?: string;
  appVersion?: string;
  languageSelected?: string;
  /** Everything else — we keep it for future use, don't validate. */
  [k: string]: unknown;
}

/** Apple's reference epoch is 2001-01-01T00:00:00Z. Offset from Unix. */
export const APPLE_EPOCH_OFFSET_SECONDS = 978307200;

/**
 * Locate the Superwhisper recordings directory. Preference order:
 *   1. Explicit override (--dir).
 *   2. $SUPERWHISPER_DIR env var.
 *   3. iCloud Drive path (where the iOS app syncs to on macOS).
 *   4. Local Documents path (where the macOS standalone app writes).
 * Returns null if none exists.
 */
export function findRecordingsDir(
  env: NodeJS.ProcessEnv,
  override?: string,
): string | null {
  if (override) return existsSync(override) ? path.resolve(override) : null;
  const fromEnv = env.SUPERWHISPER_DIR;
  if (fromEnv) return existsSync(fromEnv) ? path.resolve(fromEnv) : null;
  const home = env.HOME || homedir();
  const candidates = [
    path.join(
      home,
      'Library',
      'Mobile Documents',
      'iCloud~com~superwhisper~superwhisper',
      'Documents',
      'recordings',
    ),
    path.join(home, 'Documents', 'superwhisper', 'recordings'),
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  return null;
}

/** Parse a meta.json body. Returns null if the JSON is malformed. */
export function parseMeta(json: string): SuperwhisperMeta | null {
  try {
    const obj = JSON.parse(json) as unknown;
    if (!obj || typeof obj !== 'object') return null;
    return obj as SuperwhisperMeta;
  } catch {
    return null;
  }
}

/** Preferred transcript: result, then rawResult, then llmResult. */
export function resolveTranscript(meta: SuperwhisperMeta): string {
  const pick = (v: unknown): string | null =>
    typeof v === 'string' && v.trim().length > 0 ? v : null;
  return pick(meta.result) ?? pick(meta.rawResult) ?? pick(meta.llmResult) ?? '';
}

/** Normalize datetime (Apple epoch OR ISO OR folder-name-Unix-epoch) → ISO 8601 UTC. */
export function resolveCapturedAt(meta: SuperwhisperMeta, folderName?: string): string {
  const dt = meta.datetime;
  if (typeof dt === 'string' && dt) {
    const d = new Date(dt);
    if (!Number.isNaN(d.getTime())) return d.toISOString();
  }
  if (typeof dt === 'number' && Number.isFinite(dt)) {
    // Apple epoch: seconds since 2001-01-01. Convert to ms since Unix epoch.
    const unixMs = (dt + APPLE_EPOCH_OFFSET_SECONDS) * 1000;
    return new Date(unixMs).toISOString();
  }
  // Fall back to the folder name — Superwhisper names folders with Unix-second timestamps.
  if (folderName && /^\d{9,11}$/.test(folderName)) {
    return new Date(parseInt(folderName, 10) * 1000).toISOString();
  }
  return new Date().toISOString();
}

/** Session id — iOS UUID when present, else the folder name (which is stable per recording). */
export function resolveSession(meta: SuperwhisperMeta, folderName: string): string {
  return typeof meta.id === 'string' && meta.id ? meta.id : folderName;
}

/** Title = first ~80 chars of the transcript, single-line. */
export function titleFor(transcript: string): string {
  const t = transcript.replace(/\s+/g, ' ').trim();
  if (t.length <= 80) return t;
  return t.slice(0, 77).trimEnd() + '…';
}

export interface DiscoveredRecording {
  folderPath: string;
  folderName: string;
  meta: SuperwhisperMeta;
  transcript: string;
  audioPath: string | null;
}

/** Enumerate every valid `{folder}/meta.json` pair under `dir`. Folders with an
 *  unparseable meta.json or empty transcript are yielded with `transcript: ""`
 *  so callers can decide (skip / retry / report). */
export function* scanRecordings(dir: string): Generator<DiscoveredRecording> {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir);
  for (const name of entries) {
    const folderPath = path.join(dir, name);
    let st;
    try {
      st = statSync(folderPath);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    const metaPath = path.join(folderPath, 'meta.json');
    if (!existsSync(metaPath)) continue;
    let meta: SuperwhisperMeta | null = null;
    try {
      meta = parseMeta(readFileSync(metaPath, 'utf8'));
    } catch {
      // Not readable — skip silently, treat as still-being-written.
      continue;
    }
    if (!meta) continue;
    const transcript = resolveTranscript(meta);
    const audioCandidates = ['output.wav', 'output.m4a'].map((f) => path.join(folderPath, f));
    const audioPath = audioCandidates.find((p) => existsSync(p)) ?? null;
    yield { folderPath, folderName: name, meta, transcript, audioPath };
  }
}

/** Build a CaptureInput from a discovered recording. Body is the transcript,
 *  provenance carries harness=superwhisper, session=id, path=~-relative, and
 *  the audio file location under a namespaced `voiceFile` key so nothing is
 *  silently lost when we don't copy the audio into the store. */
export function metaToCaptureInput(
  rec: DiscoveredRecording,
  env: NodeJS.ProcessEnv,
): CaptureInput | null {
  if (!rec.transcript) return null;
  const home = env.HOME || homedir();
  const relPath = rec.folderPath.startsWith(home + path.sep)
    ? path.join('~', rec.folderPath.slice(home.length + 1))
    : rec.folderPath;
  const capturedAt = resolveCapturedAt(rec.meta, rec.folderName);
  const session = resolveSession(rec.meta, rec.folderName);
  const provenance: Partial<Provenance> & { voiceFile?: string } = {
    harness: 'superwhisper',
    session,
    path: relPath,
    model:
      (typeof rec.meta.modeName === 'string' && rec.meta.modeName) ||
      (typeof rec.meta.modelName === 'string' && rec.meta.modelName) ||
      undefined,
    device: typeof rec.meta.recordingDevice === 'string' ? rec.meta.recordingDevice : undefined,
    os: 'macos',
    capturedAt,
  };
  if (rec.audioPath) {
    const relAudio = rec.audioPath.startsWith(home + path.sep)
      ? path.join('~', rec.audioPath.slice(home.length + 1))
      : rec.audioPath;
    provenance.voiceFile = relAudio;
  }
  const title = titleFor(rec.transcript);
  return {
    kind: 'source',
    source: {
      medium: 'text',
      title: title || undefined,
      date: capturedAt,
    },
    body: rec.transcript,
    provenance,
    created: capturedAt,
  };
}

// ---- watch mode -------------------------------------------------------------

export interface WatchHandle {
  close(): void;
}

/** Watch a Superwhisper recordings dir. On each meta.json creation/update with a
 *  non-empty transcript, invoke onRecording. Debounces per-folder so we don't
 *  re-emit while a file is still being written. */
export function watchRecordings(
  dir: string,
  onRecording: (rec: DiscoveredRecording) => void,
  opts: { debounceMs?: number } = {},
): WatchHandle {
  const debounceMs = opts.debounceMs ?? 750;
  const timers = new Map<string, NodeJS.Timeout>();
  const watchers: FSWatcher[] = [];

  const scanOne = (folderName: string): void => {
    const folderPath = path.join(dir, folderName);
    if (!existsSync(folderPath)) return;
    const metaPath = path.join(folderPath, 'meta.json');
    if (!existsSync(metaPath)) return;
    let meta: SuperwhisperMeta | null;
    try {
      meta = parseMeta(readFileSync(metaPath, 'utf8'));
    } catch {
      return;
    }
    if (!meta) return;
    const transcript = resolveTranscript(meta);
    if (!transcript) return;
    const audioCandidates = ['output.wav', 'output.m4a'].map((f) => path.join(folderPath, f));
    const audioPath = audioCandidates.find((p) => existsSync(p)) ?? null;
    onRecording({ folderPath, folderName, meta, transcript, audioPath });
  };

  const schedule = (folderName: string): void => {
    const existing = timers.get(folderName);
    if (existing) clearTimeout(existing);
    timers.set(
      folderName,
      setTimeout(() => {
        timers.delete(folderName);
        scanOne(folderName);
      }, debounceMs),
    );
  };

  // Watch the parent for new/removed folders.
  try {
    const rootWatcher = watch(dir, (_evt, name) => {
      if (!name) return;
      // The event may be for a nested file (some platforms). Normalize to the
      // top-level folder name.
      const top = name.split(path.sep)[0];
      if (top) schedule(top);
    });
    watchers.push(rootWatcher);
  } catch {
    // fs.watch failure is non-fatal — polling caller can handle it. Continue.
  }

  return {
    close(): void {
      for (const w of watchers) {
        try {
          w.close();
        } catch {
          // best-effort
        }
      }
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}
