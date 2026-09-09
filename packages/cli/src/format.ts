/**
 * Presentation helpers — pure functions that turn records and results into the
 * strings the CLI and daemon show. Dependency-free and side-effect-free so the
 * terminal formatter and the HTTP layer share one notion of "title", "source
 * label" and "snippet".
 */
import type { Record, SearchResult } from '@closure/core';

/** First non-empty line of a body, trimmed to a sensible length. */
export function firstLine(s: string, max = 100): string {
  const line = (s.split('\n').find((l) => l.trim()) ?? '').trim();
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

/** A human title for a record: explicit source title, else the first line. */
export function titleOf(record: Record): string {
  return record.source?.title?.trim() || firstLine(record.body) || '(untitled)';
}

/** A compact one-line label for where a record came from. */
export function sourceLabel(record: Record): string {
  const s = record.source;
  const p = record.provenance;
  const bits: string[] = [];
  if (s?.url) bits.push(s.url);
  else if (s?.author) bits.push(s.author);
  else if (s?.medium) bits.push(s.medium);
  if (p.harness) bits.push(`via ${p.harness}`);
  if (p.path) bits.push(p.path);
  return bits.join(' · ') || record.kind;
}

/** First ~n characters of the body, whitespace-collapsed, for previews. */
export function snippetOf(record: Record, n = 160): string {
  const flat = (record.body || record.why || titleOf(record)).replace(/\s+/g, ' ').trim();
  return flat.length > n ? flat.slice(0, n).trimEnd() + '…' : flat;
}

/** Pretty block for one capture result line (capture command). */
export function formatCaptured(
  id: string,
  deduped: boolean,
  whyUpdated: boolean,
  tier: string,
  warnings: string[],
): string {
  const status = deduped ? (whyUpdated ? 'deduped (why updated)' : 'deduped') : 'captured';
  const lines: string[] = [`${status}  ${id}  [${tier}]`];
  for (const w of warnings) lines.push(`  warning: ${w}`);
  return lines.join('\n');
}

/** Pretty block for one search hit. */
export function formatSearchHit(hit: SearchResult): string {
  const r = hit.record;
  const lines: string[] = [];
  lines.push(`${hit.score.toString().padStart(3)}  ${titleOf(r)}  [${r.tier}] ${r.id}`);
  lines.push(`     ${r.kind} · ${sourceLabel(r)}`);
  if (r.why) lines.push(`     why: ${r.why}`);
  if (hit.snippet) lines.push(`     ${hit.snippet}`);
  return lines.join('\n');
}

/** Compact one-liner for list/recent. */
export function formatListLine(r: Record): string {
  const why = r.why ? `  — ${r.why}` : '';
  return `${r.id}  [${r.tier}]  ${r.kind}  ${titleOf(r)}${why}`;
}

/** Full record view for `get` — provenance header then body. */
export function formatRecord(r: Record): string {
  const head: string[] = [];
  head.push(`id:          ${r.id}`);
  head.push(`kind:        ${r.kind}`);
  head.push(`tier:        ${r.tier}`);
  head.push(`captured_at: ${r.provenance.capturedAt}`);
  if (r.source?.medium) head.push(`medium:      ${r.source.medium}`);
  if (r.source?.title) head.push(`title:       ${r.source.title}`);
  if (r.source?.url) head.push(`url:         ${r.source.url}`);
  if (r.source?.author) head.push(`author:      ${r.source.author}`);
  if (r.source?.date) head.push(`date:        ${r.source.date}`);
  for (const key of ['human', 'harness', 'model', 'session', 'device', 'os', 'path'] as const) {
    const v = r.provenance[key];
    if (v) head.push(`${(key + ':').padEnd(13)}${v}`);
  }
  if (r.why) head.push(`why:         ${r.why}`);
  return `${head.join('\n')}\n\n${r.body}`;
}
