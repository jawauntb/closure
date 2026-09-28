/**
 * The CLI spine. `run()` is a pure-ish function: argv in, exit code out, all
 * I/O funnelled through an injectable `io` so it can be unit-tested without
 * spawning a process. `index.ts` is the only place that touches the real
 * process; everything interesting lives here.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { hostname, platform } from 'node:os';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import type { ParseArgsConfig } from 'node:util';
import { Store } from '@closure/core';
import type { CaptureInput, Tier } from '@closure/core';
import { normalize } from '@closure/normalize';
import type { RawInput } from '@closure/normalize';
import {
  formatCaptured,
  formatListLine,
  formatRecord,
  formatSearchHit,
  snippetOf,
  titleOf,
  sourceLabel,
} from './format.js';
import { DEFAULT_PORT, startDaemon, resolveStoreRoot } from './daemon.js';
import {
  buyUrl,
  bumpTrialState,
  checkCaptureAllowed,
  installLicenseKey,
  installAccessToken,
  loadAccessToken,
  verifyLicense,
  DEFAULT_SERVER_URL,
} from './license.js';
import {
  findRecordingsDir,
  metaToCaptureInput,
  scanRecordings,
  watchRecordings,
  type DiscoveredRecording,
} from './superwhisper.js';
import {
  defaultDbPath,
  iterateMessages,
  markPrivacyNoticeShown,
  messageToCaptureInput,
  openReadOnly,
  PRIVACY_NOTICE,
  shouldShowPrivacyNotice,
} from './imessage.js';

export interface Io {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  out?: (s: string) => void;
  err?: (s: string) => void;
  /** stdin text, if piped. Injectable for tests; defaults to reading fd 0. */
  stdin?: string | null;
  /** Injectable for license-check tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Injectable clock for license-check tests; defaults to Date.now. */
  now?: () => number;
}

interface Ctx {
  env: NodeJS.ProcessEnv;
  out: (s: string) => void;
  err: (s: string) => void;
  stdin: () => string | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const USAGE = `closure — one-click context, any source, any model.

Usage: closure <command> [options]

Mode: $CLOSURE_MODE=hosted (default) makes every command an HTTP client of
$CLOSURE_SERVER_URL (default ${DEFAULT_SERVER_URL}), authenticated with the
token from \`closure login\`. $CLOSURE_MODE=local keeps the pre-hosted
behavior — writes to ~/.closure/store — as the git-export escape hatch.

Commands:
  capture [url]           Capture a source or output into the inbox.
      --text <s>          Raw text/selection (also read from stdin if piped).
      --html-file <path>  Capture raw HTML from a file.
      --image <path>      Capture a screenshot/photo.
      --pdf <path>        Capture a PDF.
      --why <s>           The one-line why (the valuable byte).
      --kind <k>          Record kind: source|output|correction|decision (default source).
      --medium <m>        Media hint: url|selection|screenshot|pdf|tweet|text.
      --harness <h>       Producing harness (default $CLOSURE_HARNESS or manual).
      --path <p>          Repo path, for outputs.
      --model/--session <s>  Provenance passthrough.
      --json              Emit JSON.
  promote <id>            Move a record from inbox to canon.
  demote <id>             Move a record from canon back to inbox.
  search <query...>       Search records.
      --tier <t>          canon|inbox|all (default canon).
      --limit <n>         Max results (default 10).
      --json              Emit JSON.
  recent [n]              Show the n most recent records (default 10).
      --tier <t>          canon|inbox|all (default canon).
      --json              Emit JSON.
  list                    List records.
      --tier <t>          canon|inbox|all (default canon).
  get <id>                Show a record's provenance and body.
      --json              Emit JSON.
  path                    Print the resolved store root.
  daemon                  Start the local capture + MCP HTTP server (this device's Closure).
      --port <n>          Port (default $CLOSURE_PORT or ${DEFAULT_PORT}).
                          POST /mcp is Closure as an MCP server for this device only
                          (loopback peer, allowlisted browser origins; read-only).
                          $CLOSURE_MCP=off turns it off. $CLOSURE_ALLOWED_ORIGINS adds origins.
  serve | mcp             Start the MCP server on stdio.
                          It also calls the lattice animals (lattice_ask, lattice_fields,
                          lattice_field); $CLOSURE_LATTICE=off disables, $CLOSURE_LATTICE_URL
                          points at another deployment.
  superwhisper-import     Ingest every Superwhisper dictation folder into the store.
      --dir <path>        Recordings dir override (default: iCloud → local).
      --watch             Run a watcher and ingest new dictations as they land.
      --dry-run           Print what would be captured; don't write.
      --limit <n>         Cap for first-time backfills.
      --json              Emit JSON.
  imessage-import         Ingest iMessage history (~/Library/Messages/chat.db) into the store.
      --db <path>         chat.db override (default: $IMESSAGE_DB or ~/Library/Messages/chat.db).
      --since <date>      ISO date; default: since the last captured iMessage, else all.
      --limit <n>         Cap for first-time backfills (default 1000).
      --dry-run           Print what would be captured; don't write.
      --json              Emit JSON.
  license <key>           Install a license key (writes ~/.closure/license).
  license status          Show the current license state / trial remaining.
  login <token>           Install a hosted-store access token (writes ~/.closure/access-token).
  backfill                One-time migration: POST every local record to the hosted store.
      --dry-run           Print what would be sent; don't POST.
      --json              Emit JSON.
  help                    Show this help.
`;

function toTier(v: string | undefined, fallback: Tier | 'all' = 'canon'): Tier | 'all' {
  if (v === 'canon' || v === 'inbox' || v === 'all') return v;
  return fallback;
}

function parse(args: string[], options: ParseArgsConfig['options']): {
  values: Record<string, string | boolean | undefined>;
  positionals: string[];
} {
  const { values, positionals } = parseArgs({
    args,
    options,
    allowPositionals: true,
    strict: true,
  });
  return { values: values as Record<string, string | boolean | undefined>, positionals };
}

export async function run(argv: string[], io: Io = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? ((s: string) => process.stdout.write(s + '\n'));
  const err = io.err ?? ((s: string) => process.stderr.write(s + '\n'));
  const stdin = () => {
    if (io.stdin !== undefined) return io.stdin;
    if (process.stdin.isTTY) return null;
    try {
      return readFileSync(0, 'utf8');
    } catch {
      return null;
    }
  };
  const ctx: Ctx = { env, out, err, stdin, fetchImpl: io.fetchImpl, now: io.now };

  const command = argv[0];
  const rest = argv.slice(1);

  try {
    switch (command) {
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        out(USAGE.trimEnd());
        return 0;
      case 'capture':
        return await cmdCapture(rest, ctx);
      case 'promote':
        return cmdMove(rest, ctx, 'promote');
      case 'demote':
        return cmdMove(rest, ctx, 'demote');
      case 'search':
        return cmdSearch(rest, ctx);
      case 'recent':
        return cmdRecent(rest, ctx);
      case 'list':
        return cmdList(rest, ctx);
      case 'get':
        return cmdGet(rest, ctx);
      case 'path':
        out(resolveStoreRoot(env));
        return 0;
      case 'daemon':
        return cmdDaemon(rest, ctx);
      case 'serve':
      case 'mcp':
        return cmdServe(ctx);
      case 'superwhisper-import':
        return await cmdSuperwhisperImport(rest, ctx);
      case 'imessage-import':
        return await cmdImessageImport(rest, ctx);
      case 'license':
        return await cmdLicense(rest, ctx);
      case 'login':
        return cmdLogin(rest, ctx);
      case 'backfill':
        return await cmdBackfill(rest, ctx);
      default:
        err(`Unknown command: ${command}`);
        err(USAGE.trimEnd());
        return 2;
    }
  } catch (e) {
    err(`error: ${(e as Error).message}`);
    return 1;
  }
}

function openStore(ctx: Ctx): Store {
  return new Store(resolveStoreRoot(ctx.env));
}

/** Map Node's platform id to the record's OS provenance vocabulary. */
function osName(): string {
  switch (platform()) {
    case 'darwin':
      return 'macos';
    case 'win32':
      return 'windows';
    case 'linux':
      return 'linux';
    default:
      return platform();
  }
}

// --- hosted mode ------------------------------------------------------------
//
// SPEC.md: "The store is hosted, not local." $CLOSURE_MODE=local keeps the
// pre-hosted behavior (the local markdown store) as the git-export escape
// hatch; hosted (the default) makes the CLI an HTTP client of the server's
// /api/* endpoints.

function hostedMode(env: NodeJS.ProcessEnv): boolean {
  return env.CLOSURE_MODE !== 'local';
}

function hostedServerUrl(env: NodeJS.ProcessEnv): string {
  return (env.CLOSURE_SERVER_URL || DEFAULT_SERVER_URL).replace(/\/+$/, '');
}

interface HostedResponse {
  ok: boolean;
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any;
}

async function hostedFetch(ctx: Ctx, method: string, path: string, body?: unknown): Promise<HostedResponse> {
  const fetchImpl = ctx.fetchImpl ?? (globalThis.fetch as typeof fetch);
  const token = loadAccessToken(ctx.env);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetchImpl(`${hostedServerUrl(ctx.env)}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let json: any = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { ok: res.ok, status: res.status, json };
}

/** Build the flat hosted /api/capture body from a normalized CaptureInput.
 *  The hosted schema (server/src/records.ts) has no dedicated url/author/date
 *  columns, so those ride along inside provenance rather than getting
 *  silently dropped — see POST /api/capture in docs/SPEC.md's shim table. */
function hostedCaptureBody(input: CaptureInput): {
  kind: string;
  medium?: string;
  title?: string;
  body: string;
  why?: string;
  provenance: Record<string, unknown>;
} {
  const capturedAt = input.created ?? input.provenance?.capturedAt ?? new Date().toISOString();
  const provenance: Record<string, unknown> = { ...input.provenance, capturedAt };
  if (input.source?.url) provenance.sourceUrl = input.source.url;
  if (input.source?.author) provenance.sourceAuthor = input.source.author;
  if (input.source?.date) provenance.sourceDate = input.source.date;
  return {
    kind: input.kind ?? 'source',
    medium: input.source?.medium,
    title: input.source?.title,
    body: input.body,
    why: input.why?.trim() || undefined,
    provenance,
  };
}

interface HostedSummary {
  hash: string;
  tier: Tier;
  kind: string;
  medium: string | null;
  title: string | null;
  why: string | null;
  created_at: number;
  promoted_at: number | null;
  snippet?: string;
}

/** One line of `recent`/`search` output in hosted mode. */
function hostedListLine(r: HostedSummary): string {
  const when = new Date(r.created_at).toISOString();
  const bits = [`[${r.tier}]`, r.kind];
  if (r.medium) bits.push(r.medium);
  const title = r.title?.trim() || '(untitled)';
  const why = r.why ? `  why: ${r.why}` : '';
  return `${when}  ${bits.join(' ')}  ${title}  ${r.hash}${why}`;
}

/** Capture one CaptureInput through whichever backend is active. Used by
 *  cmdCapture and by the superwhisper/imessage importers so both modes share
 *  one dedupe/error path. */
async function performCapture(
  ctx: Ctx,
  store: Store | null,
  input: CaptureInput,
): Promise<{ id: string; deduped: boolean; whyUpdated: boolean; tier: string; kind: string }> {
  if (hostedMode(ctx.env)) {
    const body = hostedCaptureBody(input);
    const resp = await hostedFetch(ctx, 'POST', '/api/capture', body);
    if (!resp.ok) {
      throw new Error(`hosted capture failed (${resp.status}): ${resp.json?.error ?? 'unknown error'}`);
    }
    return {
      id: resp.json.hash as string,
      deduped: resp.json.created === false,
      whyUpdated: false,
      tier: resp.json.tier as string,
      kind: body.kind,
    };
  }
  if (!store) throw new Error('local store not available');
  const result = store.capture(input);
  return {
    id: result.record.id,
    deduped: result.deduped,
    whyUpdated: result.whyUpdated,
    tier: result.record.tier,
    kind: result.record.kind,
  };
}

async function cmdCapture(args: string[], ctx: Ctx): Promise<number> {
  const { values, positionals } = parse(args, {
    text: { type: 'string' },
    'html-file': { type: 'string' },
    image: { type: 'string' },
    pdf: { type: 'string' },
    why: { type: 'string' },
    note: { type: 'string' }, // legacy alias for --why
    kind: { type: 'string' }, // record kind: source|output|correction|decision
    medium: { type: 'string' }, // media hint: url|selection|screenshot|pdf|tweet|text
    harness: { type: 'string' },
    app: { type: 'string' }, // legacy alias for --harness
    path: { type: 'string' }, // repo path, for outputs
    model: { type: 'string' },
    session: { type: 'string' },
    json: { type: 'boolean' },
  });

  // Gate: license or free trial. Refuse outright if the trial is spent or the
  // installed key doesn't verify. On the trial path we bump the counter AFTER
  // a successful capture below, so a failed capture doesn't burn a slot.
  const gate = await checkCaptureAllowed({ env: ctx.env, fetchImpl: ctx.fetchImpl, now: ctx.now });
  if (!gate.allowed) {
    if (values.json) {
      ctx.out(JSON.stringify({ error: gate.reason, message: gate.message }));
    } else {
      ctx.err(gate.message);
    }
    return 1;
  }

  const url = positionals[0] as string | undefined;
  let text = values.text as string | undefined;
  const htmlFile = values['html-file'] as string | undefined;
  const image = values.image as string | undefined;
  const pdf = values.pdf as string | undefined;

  const html = htmlFile ? readFileSync(path.resolve(htmlFile), 'utf8') : undefined;

  // If no content source was given and stdin is piped, treat stdin as --text.
  if (!url && !text && !html && !image && !pdf) {
    const piped = ctx.stdin();
    if (piped && piped.trim()) text = piped;
  }

  const harness = (values.harness ?? values.app ?? ctx.env.CLOSURE_HARNESS ?? 'manual') as string;
  const raw: RawInput = {
    recordKind: values.kind as RawInput['recordKind'] | undefined,
    medium: values.medium as RawInput['medium'] | undefined,
    url,
    html,
    text,
    imagePath: image,
    pdfPath: pdf,
    why: (values.why ?? values.note) as string | undefined,
    harness,
    provenance: {
      path: values.path as string | undefined,
      model: values.model as string | undefined,
      session: values.session as string | undefined,
      device: hostname(),
      os: osName(),
    },
  };

  const { input, warnings } = await normalize(raw);
  const store = hostedMode(ctx.env) ? null : openStore(ctx);
  const result = await performCapture(ctx, store, input);

  // Spend a trial slot only on the trial path, and only after the capture
  // actually landed. A licensed user never touches the trial counter.
  let trialRemaining: number | undefined;
  if (gate.reason === 'trial') {
    const bumped = bumpTrialState(ctx.env, ctx.now);
    const limit = Number.parseInt(ctx.env.CLOSURE_TRIAL_LIMIT ?? '', 10) || 20;
    trialRemaining = Math.max(0, limit - bumped.count);
  }

  if (values.json) {
    ctx.out(
      JSON.stringify({
        id: result.id,
        deduped: result.deduped,
        whyUpdated: result.whyUpdated,
        tier: result.tier,
        kind: result.kind,
        warnings,
        license: gate.reason === 'license' ? { tier: gate.tier } : undefined,
        trial: trialRemaining !== undefined ? { remaining: trialRemaining } : undefined,
      }),
    );
    return 0;
  }

  ctx.out(formatCaptured(result.id, result.deduped, result.whyUpdated, result.tier, warnings));
  if (trialRemaining !== undefined) {
    if (trialRemaining === 0) {
      ctx.err(`(trial exhausted — buy a license at ${buyUrl(ctx.env)})`);
    } else if (trialRemaining <= 5) {
      ctx.err(`(${trialRemaining} trial captures left — ${buyUrl(ctx.env)})`);
    }
  }
  return 0;
}

async function cmdLicense(args: string[], ctx: Ctx): Promise<number> {
  const sub = args[0];
  if (!sub || sub === '-h' || sub === '--help') {
    ctx.err('usage: closure license <key> | closure license status');
    return sub ? 0 : 2;
  }
  if (sub === 'status') {
    const { loadLicenseKey, readTrialState, closureHome } = await import('./license.js');
    const key = loadLicenseKey(ctx.env);
    if (!key) {
      const state = readTrialState(ctx.env, ctx.now);
      const limit = Number.parseInt(ctx.env.CLOSURE_TRIAL_LIMIT ?? '', 10) || 20;
      ctx.out(`no license installed. trial: ${state.count}/${limit} captures used.`);
      ctx.out(`buy: ${buyUrl(ctx.env)}`);
      return 0;
    }
    const result = await verifyLicense(key, { env: ctx.env, fetchImpl: ctx.fetchImpl, now: ctx.now });
    ctx.out(
      `license: ${result.valid ? 'valid' : 'INVALID'}${result.tier ? ` (tier=${result.tier})` : ''} — via ${result.source}`,
    );
    ctx.out(`home: ${closureHome(ctx.env)}`);
    return result.valid ? 0 : 1;
  }
  // Anything else is treated as a key to install.
  const key = sub;
  if (!/^CLO-[a-z2-7]+-[a-z2-7]+$/i.test(key)) {
    ctx.err(`does not look like a Closure license key (expected CLO-<payload>-<sig>): ${key}`);
    return 2;
  }
  const file = installLicenseKey(ctx.env, key);
  const result = await verifyLicense(key, { env: ctx.env, fetchImpl: ctx.fetchImpl, now: ctx.now });
  if (result.valid) {
    ctx.out(`License installed, tier=${result.tier ?? 'unknown'}. (${file})`);
    return 0;
  }
  if (result.source === 'none') {
    // Server unreachable — key was still installed, verification happens on next capture.
    ctx.out(`License installed (${file}). Server unreachable; will verify on next capture.`);
    return 0;
  }
  ctx.err(`License installed at ${file} but the server rejected it. Double-check the key.`);
  return 1;
}

async function cmdMove(args: string[], ctx: Ctx, dir: 'promote' | 'demote'): Promise<number> {
  const { positionals } = parse(args, {});
  const id = positionals[0];
  if (!id) {
    ctx.err(`usage: closure ${dir} <id>`);
    return 2;
  }
  if (hostedMode(ctx.env)) {
    const resp = await hostedFetch(ctx, 'POST', `/api/${dir}/${encodeURIComponent(id)}`);
    if (resp.status === 404) {
      ctx.err(`no record ${id}`);
      return 1;
    }
    if (!resp.ok) {
      ctx.err(`hosted ${dir} failed (${resp.status}): ${resp.json?.error ?? 'unknown error'}`);
      return 1;
    }
    ctx.out(`${resp.json.hash} -> ${resp.json.tier}`);
    return 0;
  }
  const store = openStore(ctx);
  const record = dir === 'promote' ? store.promote(id) : store.demote(id);
  ctx.out(`${record.id} -> ${record.tier}`);
  return 0;
}

async function cmdSearch(args: string[], ctx: Ctx): Promise<number> {
  const { values, positionals } = parse(args, {
    tier: { type: 'string' },
    limit: { type: 'string' },
    json: { type: 'boolean' },
  });
  const query = positionals.join(' ').trim();
  if (!query) {
    ctx.err('usage: closure search <query...>');
    return 2;
  }
  const tier = toTier(values.tier as string | undefined);
  const limit = values.limit ? Number.parseInt(values.limit as string, 10) : 10;

  if (hostedMode(ctx.env)) {
    const qs = new URLSearchParams({ q: query, tier, limit: String(limit) });
    const resp = await hostedFetch(ctx, 'GET', `/api/search?${qs.toString()}`);
    if (!resp.ok) {
      ctx.err(`hosted search failed (${resp.status}): ${resp.json?.error ?? 'unknown error'}`);
      return 1;
    }
    const hits: HostedSummary[] = resp.json ?? [];
    if (values.json) {
      ctx.out(
        JSON.stringify(
          hits.map((h) => ({
            id: h.hash,
            tier: h.tier,
            kind: h.kind,
            title: h.title,
            source: h.medium ?? null,
            why: h.why,
            snippet: h.snippet ?? '',
          })),
        ),
      );
      return 0;
    }
    if (hits.length === 0) {
      ctx.out(`no matches for "${query}" in ${tier}`);
      return 0;
    }
    ctx.out(hits.map(hostedListLine).join('\n'));
    return 0;
  }

  const store = openStore(ctx);
  const hits = store.search(query, { tier, limit });

  if (values.json) {
    ctx.out(
      JSON.stringify(
        hits.map((h) => ({
          id: h.record.id,
          score: h.score,
          tier: h.record.tier,
          kind: h.record.kind,
          title: titleOf(h.record),
          source: sourceLabel(h.record),
          why: h.record.why ?? null,
          snippet: h.snippet,
        })),
      ),
    );
    return 0;
  }

  if (hits.length === 0) {
    ctx.out(`no matches for "${query}" in ${tier}`);
    return 0;
  }
  ctx.out(hits.map(formatSearchHit).join('\n'));
  return 0;
}

async function cmdRecent(args: string[], ctx: Ctx): Promise<number> {
  const { values, positionals } = parse(args, {
    tier: { type: 'string' },
    json: { type: 'boolean' },
  });
  const n = positionals[0] ? Number.parseInt(positionals[0], 10) || 10 : 10;
  const tier = toTier(values.tier as string | undefined);

  if (hostedMode(ctx.env)) {
    const qs = new URLSearchParams({ tier, limit: String(n) });
    const resp = await hostedFetch(ctx, 'GET', `/api/recent?${qs.toString()}`);
    if (!resp.ok) {
      ctx.err(`hosted recent failed (${resp.status}): ${resp.json?.error ?? 'unknown error'}`);
      return 1;
    }
    const items: HostedSummary[] = resp.json ?? [];
    if (values.json) {
      ctx.out(
        JSON.stringify(
          items.map((r) => ({
            id: r.hash,
            tier: r.tier,
            kind: r.kind,
            title: r.title,
            source: r.medium ?? null,
            why: r.why,
            captured_at: new Date(r.created_at).toISOString(),
          })),
        ),
      );
      return 0;
    }
    if (items.length === 0) {
      ctx.out(`nothing in ${tier} yet`);
      return 0;
    }
    ctx.out(items.map(hostedListLine).join('\n'));
    return 0;
  }

  const store = openStore(ctx);
  const records = store.recent(n, { tier });

  if (values.json) {
    ctx.out(
      JSON.stringify(
        records.map((r) => ({
          id: r.id,
          tier: r.tier,
          kind: r.kind,
          title: titleOf(r),
          source: sourceLabel(r),
          why: r.why ?? null,
          captured_at: r.provenance.capturedAt,
          snippet: snippetOf(r),
        })),
      ),
    );
    return 0;
  }

  if (records.length === 0) {
    ctx.out(`nothing in ${tier} yet`);
    return 0;
  }
  ctx.out(records.map(formatListLine).join('\n'));
  return 0;
}

function cmdList(args: string[], ctx: Ctx): number {
  const { values } = parse(args, { tier: { type: 'string' } });
  const tier = toTier(values.tier as string | undefined);
  const store = openStore(ctx);
  const records = store.list({ tier });
  if (records.length === 0) {
    ctx.out(`nothing in ${tier} yet`);
    return 0;
  }
  ctx.out(records.map(formatListLine).join('\n'));
  return 0;
}

async function cmdGet(args: string[], ctx: Ctx): Promise<number> {
  const { values, positionals } = parse(args, { json: { type: 'boolean' } });
  const id = positionals[0];
  if (!id) {
    ctx.err('usage: closure get <id>');
    return 2;
  }

  if (hostedMode(ctx.env)) {
    const resp = await hostedFetch(ctx, 'GET', `/api/records/${encodeURIComponent(id)}`);
    if (resp.status === 404) {
      ctx.err(`no record ${id}`);
      return 1;
    }
    if (!resp.ok) {
      ctx.err(`hosted get failed (${resp.status}): ${resp.json?.error ?? 'unknown error'}`);
      return 1;
    }
    if (values.json) {
      ctx.out(JSON.stringify(resp.json));
      return 0;
    }
    const r = resp.json;
    const lines = [
      `${r.hash}  [${r.tier}] ${r.kind}${r.medium ? ` · ${r.medium}` : ''}`,
      r.title ? `title: ${r.title}` : undefined,
      r.why ? `why: ${r.why}` : undefined,
      `provenance: ${JSON.stringify(r.provenance)}`,
      '',
      r.body,
    ].filter((l): l is string => l !== undefined);
    ctx.out(lines.join('\n'));
    return 0;
  }

  const store = openStore(ctx);
  const record = store.get(id);
  if (!record) {
    ctx.err(`no record ${id}`);
    return 1;
  }
  if (values.json) {
    ctx.out(JSON.stringify(record));
    return 0;
  }
  ctx.out(formatRecord(record));
  return 0;
}

async function cmdDaemon(args: string[], ctx: Ctx): Promise<number> {
  const { values } = parse(args, { port: { type: 'string' } });
  const port =
    (values.port ? Number.parseInt(values.port as string, 10) : undefined) ??
    (ctx.env.CLOSURE_PORT ? Number.parseInt(ctx.env.CLOSURE_PORT, 10) : undefined) ??
    DEFAULT_PORT;
  const root = resolveStoreRoot(ctx.env);
  const server = startDaemon(port, root);
  server.on('listening', () => {
    ctx.err(`closure daemon listening on http://127.0.0.1:${port}  (store: ${root})`);
    if (!['off', '0', 'false', 'no'].includes((ctx.env.CLOSURE_MCP ?? '').trim().toLowerCase())) {
      ctx.err(`  MCP (this device only, read-only): http://127.0.0.1:${port}/mcp`);
    }
  });
  // Keep the process alive until the server closes (Ctrl-C).
  return await new Promise<number>((resolve) => {
    server.on('error', (e) => {
      ctx.err(`daemon error: ${(e as Error).message}`);
      resolve(1);
    });
    server.on('close', () => resolve(0));
  });
}

async function cmdServe(ctx: Ctx): Promise<number> {
  const require = createRequire(import.meta.url);
  let binPath: string;
  try {
    binPath = require.resolve('@closure/mcp-server/dist/bin.js');
  } catch {
    try {
      const main = require.resolve('@closure/mcp-server');
      binPath = path.join(path.dirname(main), 'bin.js');
    } catch {
      ctx.err(
        'Could not resolve @closure/mcp-server. Build the workspace first (npm run build), then retry `closure serve`.',
      );
      return 1;
    }
  }
  const child = spawn(process.execPath, [binPath], { stdio: 'inherit', env: ctx.env as NodeJS.ProcessEnv });
  // Stay alive until the MCP server child exits.
  return await new Promise<number>((resolve) => {
    child.on('error', (e) => {
      ctx.err(`failed to start MCP server: ${(e as Error).message}`);
      resolve(1);
    });
    child.on('exit', (code) => resolve(code ?? 0));
  });
}

async function cmdSuperwhisperImport(args: string[], ctx: Ctx): Promise<number> {
  const { values } = parse(args, {
    dir: { type: 'string' },
    watch: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    limit: { type: 'string' },
    json: { type: 'boolean' },
  });

  const dir = findRecordingsDir(ctx.env, values.dir as string | undefined);
  if (!dir) {
    ctx.err(
      "no Superwhisper recordings dir found. Tried iCloud + ~/Documents/superwhisper/recordings; pass --dir <path> or set $SUPERWHISPER_DIR.",
    );
    return 1;
  }

  // Gate once for the whole batch. A batch import spends at most one trial slot,
  // so backfilling 50 dictations doesn't nuke a 20-capture trial.
  const gate = await checkCaptureAllowed({ env: ctx.env, fetchImpl: ctx.fetchImpl, now: ctx.now });
  if (!gate.allowed) {
    if (values.json) {
      ctx.out(JSON.stringify({ error: gate.reason, message: gate.message }));
    } else {
      ctx.err(gate.message);
    }
    return 1;
  }

  const limit = values.limit ? Number.parseInt(values.limit as string, 10) : undefined;
  const dryRun = Boolean(values['dry-run']);
  const asJson = Boolean(values.json);
  const hosted = hostedMode(ctx.env);
  const store = dryRun || hosted ? null : openStore(ctx);

  const ingested: Array<{
    id?: string;
    folderName: string;
    deduped: boolean;
    title: string;
    session?: string;
  }> = [];
  const skipped: Array<{ folderName: string; reason: string }> = [];

  let count = 0;
  for (const rec of scanRecordings(dir)) {
    if (limit !== undefined && count >= limit) break;
    if (!rec.transcript) {
      skipped.push({ folderName: rec.folderName, reason: 'empty-transcript' });
      continue;
    }
    const input = metaToCaptureInput(rec, ctx.env);
    if (!input) {
      skipped.push({ folderName: rec.folderName, reason: 'no-input' });
      continue;
    }
    count += 1;
    const title = (input.source?.title ?? '').slice(0, 80);
    if (dryRun) {
      ingested.push({
        folderName: rec.folderName,
        deduped: false,
        title,
        session: input.provenance?.session,
      });
      continue;
    }
    const result = await performCapture(ctx, store, input);
    ingested.push({
      id: result.id,
      folderName: rec.folderName,
      deduped: result.deduped,
      title,
      session: input.provenance?.session,
    });
  }

  // Bump trial once for a real (non-dry-run) batch that actually captured
  // something.
  let trialRemaining: number | undefined;
  if (!dryRun && ingested.some((i) => !i.deduped) && gate.reason === 'trial') {
    const bumped = bumpTrialState(ctx.env, ctx.now);
    const trialLimit = Number.parseInt(ctx.env.CLOSURE_TRIAL_LIMIT ?? '', 10) || 20;
    trialRemaining = Math.max(0, trialLimit - bumped.count);
  }

  if (asJson) {
    ctx.out(
      JSON.stringify({
        dir,
        dryRun,
        ingested,
        skipped,
        trial: trialRemaining !== undefined ? { remaining: trialRemaining } : undefined,
      }),
    );
  } else {
    const newCount = ingested.filter((i) => !i.deduped).length;
    const dedupCount = ingested.length - newCount;
    ctx.out(
      `${dryRun ? '[dry-run] ' : ''}superwhisper: ${newCount} new, ${dedupCount} already in store, ${skipped.length} skipped  (dir: ${dir})`,
    );
    for (const i of ingested.slice(0, 20)) {
      const flag = i.deduped ? 'dup   ' : 'ingest';
      ctx.out(`  ${flag}  ${i.folderName}  ${i.title || '(no title)'}`);
    }
    if (ingested.length > 20) ctx.out(`  … ${ingested.length - 20} more`);
    if (trialRemaining !== undefined && trialRemaining <= 5) {
      ctx.err(`(${trialRemaining} trial captures left — ${buyUrl(ctx.env)})`);
    }
  }

  if (!values.watch) return 0;

  if (dryRun) {
    ctx.err('--watch is ignored with --dry-run');
    return 0;
  }
  if (!hosted && !store) return 1;

  ctx.err(`superwhisper-import watching ${dir}  (Ctrl-C to stop)`);
  const watcher = watchRecordings(dir, (rec: DiscoveredRecording) => {
    const input = metaToCaptureInput(rec, ctx.env);
    if (!input) return;
    void performCapture(ctx, store, input)
      .then((result) => {
        const title = (input.source?.title ?? '').slice(0, 80);
        ctx.out(`${result.deduped ? 'dup   ' : 'ingest'}  ${rec.folderName}  ${title || '(no title)'}`);
      })
      .catch((e: Error) => {
        ctx.err(`error capturing ${rec.folderName}: ${e.message}`);
      });
  });

  // Stay alive until SIGINT/SIGTERM.
  return await new Promise<number>((resolve) => {
    const stop = (): void => {
      watcher.close();
      resolve(0);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

/** The capturedAt of the most recently captured iMessage record already in the
 *  store (any tier), or undefined if none. Used to compute the default
 *  `--since` cursor for a backfill. */
function mostRecentImessageCapturedAt(store: Store): string | undefined {
  let latest: string | undefined;
  for (const record of store.list({ tier: 'all' })) {
    if (record.provenance.harness !== 'imessage') continue;
    const at = record.provenance.capturedAt;
    if (!latest || at > latest) latest = at;
  }
  return latest;
}

async function cmdImessageImport(args: string[], ctx: Ctx): Promise<number> {
  const { values } = parse(args, {
    db: { type: 'string' },
    since: { type: 'string' },
    limit: { type: 'string' },
    'dry-run': { type: 'boolean' },
    json: { type: 'boolean' },
  });

  const dbPath = (values.db as string | undefined) ?? defaultDbPath(ctx.env);
  let db: ReturnType<typeof openReadOnly>;
  try {
    db = openReadOnly(dbPath);
  } catch (e) {
    ctx.err((e as Error).message);
    return 1;
  }

  // Gate once for the whole batch. A batch import spends at most one trial slot,
  // so backfilling thousands of messages doesn't nuke a 20-capture trial.
  const gate = await checkCaptureAllowed({ env: ctx.env, fetchImpl: ctx.fetchImpl, now: ctx.now });
  if (!gate.allowed) {
    db.close();
    if (values.json) {
      ctx.out(JSON.stringify({ error: gate.reason, message: gate.message }));
    } else {
      ctx.err(gate.message);
    }
    return 1;
  }

  if (values.since && Number.isNaN(Date.parse(values.since as string))) {
    db.close();
    ctx.err(`invalid --since date: ${values.since as string}`);
    return 2;
  }

  const dryRun = Boolean(values['dry-run']);
  const asJson = Boolean(values.json);
  const limit = values.limit ? Number.parseInt(values.limit as string, 10) : 1000;

  // Read-only peek at the store to find the default `--since` cursor. Never
  // mutates the store (readOnly:true skips the inbox/canon mkdir too).
  const readStore = new Store(resolveStoreRoot(ctx.env), { readOnly: true });
  const sinceEpochMs = values.since
    ? Date.parse(values.since as string)
    : (() => {
        const latest = mostRecentImessageCapturedAt(readStore);
        return latest ? Date.parse(latest) : undefined;
      })();

  // NOTE: the `--since` cursor above is always read from the local store even
  // in hosted mode — hosted mode keeps no local mirror to scan. Without an
  // explicit --since, a hosted-mode rerun re-scans from the beginning each
  // time; the hosted /api/capture dedupe (same content hash) makes that safe,
  // just not as cheap as the local-mode cursor.
  const store = dryRun || hostedMode(ctx.env) ? null : openStore(ctx);

  const ingested: Array<{ guid: string; deduped: boolean; title: string; session?: string }> = [];
  const skipped: Array<{ guid: string; reason: string }> = [];

  let scanned = 0;
  for (const row of iterateMessages(db, { sinceEpochMs, limit })) {
    scanned += 1;
    const input = messageToCaptureInput(row);
    if (!input) {
      skipped.push({ guid: row.guid, reason: 'no-body' });
      continue;
    }
    const title = (input.source?.title ?? '').slice(0, 80);
    if (dryRun) {
      ingested.push({ guid: row.guid, deduped: false, title, session: input.provenance?.session });
      continue;
    }
    const result = await performCapture(ctx, store, input);
    ingested.push({
      guid: row.guid,
      deduped: result.deduped,
      title,
      session: input.provenance?.session,
    });
  }
  db.close();

  // Bump trial once for a real (non-dry-run) batch that actually captured
  // something.
  let trialRemaining: number | undefined;
  if (!dryRun && ingested.some((i) => !i.deduped) && gate.reason === 'trial') {
    const bumped = bumpTrialState(ctx.env, ctx.now);
    const trialLimit = Number.parseInt(ctx.env.CLOSURE_TRIAL_LIMIT ?? '', 10) || 20;
    trialRemaining = Math.max(0, trialLimit - bumped.count);
  }

  // Privacy: iMessage content is intimate/personal. Warn once per $CLOSURE_HOME.
  if (!dryRun && shouldShowPrivacyNotice(ctx.env)) {
    ctx.err(PRIVACY_NOTICE);
    markPrivacyNoticeShown(ctx.env);
  }

  if (asJson) {
    ctx.out(
      JSON.stringify({
        db: dbPath,
        dryRun,
        scanned,
        ingested,
        skipped,
        trial: trialRemaining !== undefined ? { remaining: trialRemaining } : undefined,
      }),
    );
  } else {
    const newCount = ingested.filter((i) => !i.deduped).length;
    const dedupCount = ingested.length - newCount;
    ctx.out(
      `${dryRun ? '[dry-run] ' : ''}imessage: ${newCount} new, ${dedupCount} already in store, ${skipped.length} skipped  (db: ${dbPath})`,
    );
    for (const i of ingested.slice(0, 20)) {
      const flag = i.deduped ? 'dup   ' : 'ingest';
      ctx.out(`  ${flag}  ${i.guid}  ${i.title || '(no text)'}`);
    }
    if (ingested.length > 20) ctx.out(`  … ${ingested.length - 20} more`);
    if (trialRemaining !== undefined && trialRemaining <= 5) {
      ctx.err(`(${trialRemaining} trial captures left — ${buyUrl(ctx.env)})`);
    }
  }

  return 0;
}

function cmdLogin(args: string[], ctx: Ctx): number {
  const token = args[0];
  if (!token) {
    ctx.err('usage: closure login <access-token>');
    return 2;
  }
  const file = installAccessToken(ctx.env, token);
  ctx.out(`Access token installed. (${file})`);
  return 0;
}

/**
 * One-time (but idempotent — safe to rerun) migration: read every markdown
 * record under ~/.closure/store/{inbox,canon} and POST it to the hosted
 * store's /api/capture, promoting anything that was in canon locally. The
 * hosted /api/capture dedupe (same content hash) makes reruns a no-op.
 */
async function cmdBackfill(args: string[], ctx: Ctx): Promise<number> {
  const { values } = parse(args, { 'dry-run': { type: 'boolean' }, json: { type: 'boolean' } });
  const dryRun = Boolean(values['dry-run']);
  const root = resolveStoreRoot(ctx.env);
  const readStore = new Store(root, { readOnly: true });
  const items = readStore.list({ tier: 'all' });

  let captured = 0;
  let deduped = 0;
  let promoted = 0;
  let errors = 0;
  const details: Array<{ id: string; tier: string; hash?: string; deduped?: boolean; promoted?: boolean; error?: string }> = [];

  for (const record of items) {
    if (dryRun) {
      details.push({ id: record.id, tier: record.tier });
      continue;
    }
    try {
      const body = hostedCaptureBody(record);
      const resp = await hostedFetch(ctx, 'POST', '/api/capture', body);
      if (!resp.ok) {
        throw new Error(`capture failed (${resp.status}): ${resp.json?.error ?? 'unknown error'}`);
      }
      const hash = resp.json.hash as string;
      if (resp.json.created) captured += 1;
      else deduped += 1;

      let didPromote = false;
      if (record.tier === 'canon' && resp.json.tier !== 'canon') {
        const promoteResp = await hostedFetch(ctx, 'POST', `/api/promote/${encodeURIComponent(hash)}`);
        if (!promoteResp.ok) {
          throw new Error(`promote failed (${promoteResp.status}): ${promoteResp.json?.error ?? 'unknown error'}`);
        }
        didPromote = true;
        promoted += 1;
      }
      details.push({ id: record.id, tier: record.tier, hash, deduped: !resp.json.created, promoted: didPromote });
    } catch (e) {
      errors += 1;
      details.push({ id: record.id, tier: record.tier, error: (e as Error).message });
    }
  }

  if (values.json) {
    ctx.out(JSON.stringify({ dryRun, total: items.length, captured, deduped, promoted, errors, details }));
    return errors > 0 ? 1 : 0;
  }
  if (dryRun) {
    ctx.out(`[dry-run] backfill would read ${items.length} local record(s) from ${root}`);
    return 0;
  }
  ctx.out(
    `backfill: ${items.length} read, ${captured} captured, ${deduped} already on server, ${promoted} promoted, ${errors} errors  (from ${root})`,
  );
  if (errors > 0) {
    for (const d of details) if (d.error) ctx.err(`  ${d.id}: ${d.error}`);
  }
  return errors > 0 ? 1 : 0;
}
