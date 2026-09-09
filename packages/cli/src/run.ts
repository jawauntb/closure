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
import type { Tier } from '@closure/core';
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
  verifyLicense,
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
  daemon                  Start the local capture HTTP server.
      --port <n>          Port (default $CLOSURE_PORT or ${DEFAULT_PORT}).
  serve | mcp             Start the MCP server on stdio.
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
  const store = openStore(ctx);
  const result = store.capture(input);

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
        id: result.record.id,
        deduped: result.deduped,
        whyUpdated: result.whyUpdated,
        tier: result.record.tier,
        kind: result.record.kind,
        warnings,
        license: gate.reason === 'license' ? { tier: gate.tier } : undefined,
        trial: trialRemaining !== undefined ? { remaining: trialRemaining } : undefined,
      }),
    );
    return 0;
  }

  ctx.out(formatCaptured(result.record.id, result.deduped, result.whyUpdated, result.record.tier, warnings));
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

function cmdMove(args: string[], ctx: Ctx, dir: 'promote' | 'demote'): number {
  const { positionals } = parse(args, {});
  const id = positionals[0];
  if (!id) {
    ctx.err(`usage: closure ${dir} <id>`);
    return 2;
  }
  const store = openStore(ctx);
  const record = dir === 'promote' ? store.promote(id) : store.demote(id);
  ctx.out(`${record.id} -> ${record.tier}`);
  return 0;
}

function cmdSearch(args: string[], ctx: Ctx): number {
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

function cmdRecent(args: string[], ctx: Ctx): number {
  const { values, positionals } = parse(args, {
    tier: { type: 'string' },
    json: { type: 'boolean' },
  });
  const n = positionals[0] ? Number.parseInt(positionals[0], 10) || 10 : 10;
  const tier = toTier(values.tier as string | undefined);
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

function cmdGet(args: string[], ctx: Ctx): number {
  const { values, positionals } = parse(args, { json: { type: 'boolean' } });
  const id = positionals[0];
  if (!id) {
    ctx.err('usage: closure get <id>');
    return 2;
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
    ctx.err(`closure capture daemon listening on http://127.0.0.1:${port}  (store: ${root})`);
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
  const store = dryRun ? null : openStore(ctx);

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
    if (dryRun || !store) {
      ingested.push({
        folderName: rec.folderName,
        deduped: false,
        title,
        session: input.provenance?.session,
      });
      continue;
    }
    const result = store.capture(input);
    ingested.push({
      id: result.record.id,
      folderName: rec.folderName,
      deduped: result.deduped,
      title,
      session: result.record.provenance.session,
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
  if (!store) return 1;

  ctx.err(`superwhisper-import watching ${dir}  (Ctrl-C to stop)`);
  const watcher = watchRecordings(dir, (rec: DiscoveredRecording) => {
    const input = metaToCaptureInput(rec, ctx.env);
    if (!input) return;
    try {
      const result = store.capture(input);
      const title = (input.source?.title ?? '').slice(0, 80);
      ctx.out(
        `${result.deduped ? 'dup   ' : 'ingest'}  ${rec.folderName}  ${title || '(no title)'}`,
      );
    } catch (e) {
      ctx.err(`error capturing ${rec.folderName}: ${(e as Error).message}`);
    }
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

  const store = dryRun ? null : openStore(ctx);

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
    if (dryRun || !store) {
      ingested.push({ guid: row.guid, deduped: false, title, session: input.provenance?.session });
      continue;
    }
    const result = store.capture(input);
    ingested.push({
      guid: row.guid,
      deduped: result.deduped,
      title,
      session: result.record.provenance.session,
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
