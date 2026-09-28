/**
 * The local capture daemon — a tiny HTTP surface the browser/iOS extensions
 * POST to. It is deliberately dumb: take a capture payload, run it through
 * normalize, hand it to the store, report the id. No auth beyond binding to
 * loopback; CORS is wide open because it only ever answers localhost dev tools.
 *
 * The HTTP contract is frozen — the extensions depend on it byte for byte.
 */
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Store } from '@closure/core';
import { normalize } from '@closure/normalize';
import type { RawInput } from '@closure/normalize';
import { createLocalMcpHandler, MCP_PATH } from '@closure/mcp-server';
import { snippetOf, titleOf, sourceLabel } from './format.js';

export const DEFAULT_PORT = 8787;

export interface DaemonOptions {
  /** Bound to normalize; lets tests inject an offline fetch. Optional. */
  fetchImpl?: typeof fetch;
  /**
   * The MCP endpoint (POST /mcp), from @closure/mcp-server. It brings its own
   * loopback/Origin guard and CORS, so the daemon routes to it BEFORE setting
   * its own permissive headers. Absent → /mcp is a 404.
   */
  mcp?: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>;
}

/** Resolve the store root the same way the rest of the CLI does. */
export function resolveStoreRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.CLOSURE_STORE ?? path.join(os.homedir(), '.closure', 'store');
}

function setCors(res: import('node:http').ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJson(res: import('node:http').ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(payload);
}

function readBody(req: import('node:http').IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > 16 * 1024 * 1024) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** Shape the extensions/hooks POST to /capture. */
interface CaptureBody {
  /** Media type hint (extensions send this as `kind`: 'url' | 'selection' | …). */
  kind?: RawInput['medium'];
  /** Explicit media type (preferred over `kind` when both are sent). */
  medium?: RawInput['medium'];
  /** Record role — hooks send 'output' | 'correction' | 'decision'. Default 'source'. */
  recordKind?: RawInput['recordKind'];
  url?: string;
  html?: string;
  text?: string;
  /** The one-line why. `note` is accepted as a legacy alias. */
  why?: string;
  note?: string;
  /** The harness that produced this. Legacy clients send `app` (e.g. 'browser'). */
  harness?: string;
  app?: string;
  title?: string;
  author?: string;
  /** Provenance passthrough. */
  path?: string;
  model?: string;
  session?: string;
  device?: string;
  os?: string;
}

/**
 * Build the HTTP server without listening — the factory tests use to bind an
 * ephemeral port. Every write goes through this one store instance.
 */
export function createDaemon(store: Store, opts: DaemonOptions = {}): Server {
  const server = createServer((req, res) => {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (opts.mcp && url.pathname === MCP_PATH) {
      opts.mcp(req, res).catch((err: unknown) => {
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: (err as Error).message });
        else res.end();
      });
      return;
    }
    setCors(res);

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    void handle(method, url, req, res, store, opts).catch((err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: (err as Error).message });
      } else {
        res.end();
      }
    });
  });
  return server;
}

async function handle(
  method: string,
  url: URL,
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  store: Store,
  opts: DaemonOptions,
): Promise<void> {
  if (method === 'POST' && url.pathname === '/capture') {
    const raw = await readBody(req);
    let body: CaptureBody;
    try {
      body = raw ? (JSON.parse(raw) as CaptureBody) : {};
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
      return;
    }
    try {
      const input: RawInput = {
        recordKind: body.recordKind,
        medium: body.medium ?? body.kind,
        url: body.url,
        html: body.html,
        text: body.text,
        why: body.why ?? body.note,
        harness: body.harness ?? body.app,
        meta: { title: body.title, author: body.author },
        provenance: {
          path: body.path,
          model: body.model,
          session: body.session,
          device: body.device,
          os: body.os,
        },
      };
      const { input: capture, warnings } = await normalize(input, { fetchImpl: opts.fetchImpl });
      const result = store.capture(capture);
      sendJson(res, 200, {
        ok: true,
        id: result.record.id,
        deduped: result.deduped,
        whyUpdated: result.whyUpdated,
        tier: result.record.tier,
        warnings,
      });
    } catch (err) {
      sendJson(res, 500, { ok: false, error: (err as Error).message });
    }
    return;
  }

  if (method === 'GET' && url.pathname === '/health') {
    sendJson(res, 200, {
      ok: true,
      mcp: opts.mcp ? MCP_PATH : null,
      canon: store.list({ tier: 'canon' }).length,
      inbox: store.list({ tier: 'inbox' }).length,
    });
    return;
  }

  if (method === 'GET' && url.pathname === '/recent') {
    const n = Math.max(0, Number.parseInt(url.searchParams.get('n') ?? '10', 10) || 10);
    const tierParam = url.searchParams.get('tier') ?? 'canon';
    const tier = tierParam === 'inbox' || tierParam === 'all' ? tierParam : 'canon';
    const items = store.recent(n, { tier }).map((r) => ({
      id: r.id,
      kind: r.kind,
      title: titleOf(r),
      why: r.why ?? null,
      source: sourceLabel(r),
      captured_at: r.provenance.capturedAt,
      snippet: snippetOf(r),
    }));
    sendJson(res, 200, { ok: true, items });
    return;
  }

  sendJson(res, 404, { ok: false, error: `no route for ${method} ${url.pathname}` });
}

/**
 * Construct a store, build the daemon and start listening. Returns the live
 * server so a caller can close it. The `daemon` command uses this.
 */
export function startDaemon(port: number, storeRoot?: string, opts: DaemonOptions = {}): Server {
  const root = storeRoot ?? resolveStoreRoot();
  const store = new Store(root);
  const mcpOff = ['off', '0', 'false', 'no'].includes((process.env.CLOSURE_MCP ?? '').trim().toLowerCase());
  const mcp = opts.mcp ?? (mcpOff ? undefined : createLocalMcpHandler({ storeRoot: root }));
  const server = createDaemon(store, { ...opts, mcp });
  server.listen(port);
  return server;
}
