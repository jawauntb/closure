/**
 * @closure/normalize — strip any source to one markdown record with stable
 * provenance, ready to hand to the store. Produces a v2 CaptureInput:
 * a record `kind` (default 'source'), a `source.medium`, the `why`, and a
 * `provenance` block. Network and OCR are best-effort and injectable.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import type { CaptureInput, Harness, Medium, Provenance, RecordKind, Source } from '@closure/core';
import { htmlToMarkdown } from './html.js';
import { parseTweet, resolveTweet } from './twitter.js';

export type { Extracted } from './html.js';
export { parseTweet, resolveTweet } from './twitter.js';
export { htmlToMarkdown } from './html.js';

/** Anything the capture layer can hand over. Exactly one content field is used. */
export interface RawInput {
  /** Record role. Default 'source'. Harness hooks pass 'output'/'correction'/'decision'. */
  recordKind?: RecordKind;
  /** Media type hint; otherwise inferred from which fields are set. */
  medium?: Medium;
  url?: string;
  html?: string;
  text?: string;
  imagePath?: string;
  pdfPath?: string;
  /** The one-line why. Accepts `note` as a legacy alias. */
  why?: string;
  /** @deprecated use `why`. */
  note?: string;
  /** Source provenance hints (url/author/date/title). */
  meta?: Partial<Source>;
  /** Provenance passthrough (harness/model/session/device/os/path). */
  provenance?: Partial<Provenance>;
  /** Convenience: the harness that produced this (folded into provenance). */
  harness?: Harness;
  /** Capture time override (ISO 8601). */
  created?: string;
}

export interface NormalizeOptions {
  fetchImpl?: typeof fetch;
  /**
   * OCR hook for screenshots. Charts come out as noise, so by default there is
   * no OCR: screenshots keep a caption (the why) and stay images.
   */
  ocr?: (imagePath: string) => Promise<string>;
}

export interface NormalizeResult {
  input: CaptureInput;
  warnings: string[];
}

function inferMedium(raw: RawInput): Medium {
  if (raw.medium) return raw.medium;
  if (raw.imagePath) return 'screenshot';
  if (raw.pdfPath) return 'pdf';
  if (raw.url && parseTweet(raw.url)) return 'tweet';
  if (raw.url) return 'url';
  if (raw.html) return 'url';
  return 'text';
}

function pdfToText(path: string): string | null {
  try {
    const res = spawnSync('pdftotext', ['-q', '-nopgbrk', path, '-'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  } catch {
    /* binary missing */
  }
  return null;
}

export async function normalize(raw: RawInput, opts: NormalizeOptions = {}): Promise<NormalizeResult> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const warnings: string[] = [];
  const recordKind: RecordKind = raw.recordKind ?? 'source';
  const medium = inferMedium(raw);
  const meta = raw.meta ?? {};
  const why = (raw.why ?? raw.note)?.trim() || undefined;

  let body = '';
  const source: Source = {
    medium,
    url: raw.url ?? meta.url,
    author: meta.author,
    date: meta.date,
    title: meta.title,
  };

  switch (medium) {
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
        warnings.push('Screenshot kept as an image; add a caption in the why.');
        const name = raw.imagePath ? basename(raw.imagePath) : 'screenshot';
        body = `![${name}](${raw.imagePath ?? name})\n\n${why ? `> ${why}` : '> (caption me)'}`;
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

  const cleanSource: Source = { medium };
  for (const key of ['url', 'author', 'date', 'title'] as const) {
    const v = source[key]?.trim();
    if (v) cleanSource[key] = v;
  }

  const provenance: Partial<Provenance> = { ...raw.provenance };
  if (raw.harness && !provenance.harness) provenance.harness = raw.harness;

  const input: CaptureInput = {
    kind: recordKind,
    // Outputs/corrections/decisions may have no media source; keep it only for real captures.
    source: recordKind === 'source' || cleanSource.url || medium !== 'text' ? cleanSource : undefined,
    body: body.trim(),
    why,
    provenance: Object.keys(provenance).length ? provenance : undefined,
    created: raw.created,
  };
  return { input, warnings };
}

function firstLine(s: string): string {
  const line = s.split('\n', 1)[0]!.trim();
  return line.length > 100 ? line.slice(0, 97) + '…' : line;
}
