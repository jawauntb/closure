/**
 * @closure/normalize — strip any source to one markdown record with stable
 * provenance, ready to hand to the store. This is the "same input, same hash"
 * step: it produces a deterministic body so the store's content id is stable.
 *
 * Network and OCR are best-effort and injectable, so the pipeline is testable
 * offline and degrades to a caption rather than losing the capture.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import type { CaptureInput, Source, SourceKind } from '@closure/core';
import { htmlToMarkdown } from './html.js';
import { parseTweet, resolveTweet } from './twitter.js';

export type { Extracted } from './html.js';
export { parseTweet, resolveTweet } from './twitter.js';
export { htmlToMarkdown } from './html.js';

/** Anything the capture layer can hand over. Exactly one content field is used. */
export interface RawInput {
  /** Optional explicit kind. Otherwise inferred from which fields are set. */
  kind?: SourceKind;
  /** A link to fetch/resolve. */
  url?: string;
  /** Raw HTML (e.g. from the browser extension's content script). */
  html?: string;
  /** Raw text or a selection. */
  text?: string;
  /** Path to a screenshot/photo for OCR. */
  imagePath?: string;
  /** Path to a PDF. */
  pdfPath?: string;
  /** Originating app (e.g. "Safari", "X", "Files"). */
  app?: string;
  /** The one-line why. The most valuable byte. */
  note?: string;
  /** Caller-supplied provenance hints (win over inferred, lose to resolved). */
  meta?: Partial<Source>;
  /** Capture time override (ISO 8601). */
  created?: string;
}

export interface NormalizeOptions {
  /** Injectable fetch, for testing/offline. Defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /**
   * OCR hook for screenshots. Charts come out as noise, so by default there is
   * no OCR: screenshots keep a caption (the note) and stay images. Provide this
   * only for text-screenshot workflows where OCR is worth it.
   */
  ocr?: (imagePath: string) => Promise<string>;
}

export interface NormalizeResult {
  /** Ready to hand to Store.capture(). */
  input: CaptureInput;
  /** Non-fatal degradations (network failed, OCR skipped, etc.). */
  warnings: string[];
}

function inferKind(raw: RawInput): SourceKind {
  if (raw.kind) return raw.kind;
  if (raw.imagePath) return 'screenshot';
  if (raw.pdfPath) return 'pdf';
  if (raw.url && parseTweet(raw.url)) return 'tweet';
  if (raw.url) return 'url';
  if (raw.html) return 'url';
  return 'text';
}

/** Best-effort PDF text via the `pdftotext` binary, if installed. */
function pdfToText(path: string): string | null {
  try {
    const res = spawnSync('pdftotext', ['-q', '-nopgbrk', path, '-'], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
    if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  } catch {
    /* binary missing */
  }
  return null;
}

export async function normalize(raw: RawInput, opts: NormalizeOptions = {}): Promise<NormalizeResult> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const warnings: string[] = [];
  const kind = inferKind(raw);
  const meta = raw.meta ?? {};

  let body = '';
  const source: Source = {
    kind,
    url: raw.url ?? meta.url,
    author: meta.author,
    date: meta.date,
    app: raw.app ?? meta.app,
    title: meta.title,
  };

  switch (kind) {
    case 'tweet': {
      const resolved = raw.url ? await resolveTweet(raw.url, fetchImpl) : null;
      if (resolved) {
        body = resolved.text;
        source.author = source.author ?? resolved.author;
      } else {
        warnings.push('Could not resolve tweet; using provided text/HTML.');
        body = raw.text?.trim() ?? (raw.html ? htmlToMarkdown(raw.html).markdown : '');
      }
      const parsed = parseTweet(raw.url);
      source.author = source.author ?? (parsed ? `@${parsed.handle}` : undefined);
      source.title = source.title ?? (body ? firstLine(body) : undefined);
      break;
    }
    case 'url': {
      let html = raw.html;
      if (!html && raw.url) {
        try {
          const res = await fetchImpl(raw.url, { headers: { 'user-agent': 'closure/0.1 (+capture)' } });
          if (res.ok) html = await res.text();
          else warnings.push(`Fetch ${raw.url} returned ${res.status}.`);
        } catch (err) {
          warnings.push(`Fetch failed for ${raw.url}: ${(err as Error).message}`);
        }
      }
      if (html) {
        const ex = htmlToMarkdown(html);
        body = ex.markdown;
        source.title = source.title ?? ex.title;
        source.author = source.author ?? ex.author;
        source.date = source.date ?? ex.date;
      } else if (raw.text) {
        body = raw.text.trim();
      }
      if (!body) {
        warnings.push('No content extracted from URL; storing the link only.');
        body = raw.url ? `<${raw.url}>` : '';
      }
      break;
    }
    case 'screenshot': {
      if (opts.ocr && raw.imagePath && existsSync(raw.imagePath)) {
        try {
          body = (await opts.ocr(raw.imagePath)).trim();
        } catch (err) {
          warnings.push(`OCR failed: ${(err as Error).message}`);
        }
      }
      if (!body) {
        warnings.push('Screenshot kept as an image; add a caption in the note.');
        const name = raw.imagePath ? basename(raw.imagePath) : 'screenshot';
        body = `![${name}](${raw.imagePath ?? name})\n\n${raw.note ? `> ${raw.note}` : '> (caption me)'}`;
      }
      source.title = source.title ?? (raw.imagePath ? basename(raw.imagePath) : 'screenshot');
      break;
    }
    case 'pdf': {
      const text = raw.pdfPath && existsSync(raw.pdfPath) ? pdfToText(raw.pdfPath) : null;
      if (text) {
        body = text;
      } else {
        warnings.push('PDF text not extracted (install poppler `pdftotext`); storing a reference.');
        const name = raw.pdfPath ? basename(raw.pdfPath) : 'document.pdf';
        body = `[${name}](${raw.pdfPath ?? name})`;
      }
      source.title = source.title ?? (raw.pdfPath ? basename(raw.pdfPath) : undefined);
      break;
    }
    case 'selection':
    case 'text':
    default: {
      body = (raw.text ?? (raw.html ? htmlToMarkdown(raw.html).markdown : '')).trim();
      break;
    }
  }

  // Prune empty provenance keys.
  const cleanSource: Source = { kind };
  for (const key of ['url', 'author', 'date', 'app', 'title'] as const) {
    const v = source[key]?.trim();
    if (v) cleanSource[key] = v;
  }

  const input: CaptureInput = {
    source: cleanSource,
    body: body.trim(),
    note: raw.note?.trim() || undefined,
    created: raw.created,
  };
  return { input, warnings };
}

function firstLine(s: string): string {
  const line = s.split('\n', 1)[0]!.trim();
  return line.length > 100 ? line.slice(0, 97) + '…' : line;
}
