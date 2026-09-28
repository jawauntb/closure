/**
 * Closure's MCP server over Streamable HTTP — the load layer for clients that
 * live on this device but cannot spawn a stdio process: a browser page (each
 * lattice animal instance), a desktop app, another local agent.
 *
 * The same tools as the stdio server, the same READ-ONLY store, but reached
 * with `POST http://127.0.0.1:8787/mcp` (the daemon mounts it). Stateless: one
 * JSON-RPC message per POST, one JSON reply; no session, no stream.
 *
 * Because canon is private, this endpoint is stricter than the daemon's
 * capture routes (which are write-only and open to any local dev tool):
 *
 *   1. The peer must be loopback. The daemon may listen on the LAN so an
 *      iPhone can POST captures; reading canon is never offered there.
 *   2. The Host header must be a loopback name (DNS-rebinding guard).
 *   3. A browser's `Origin`, when present, must be allowlisted. Non-browser
 *      clients send none and pass. `Access-Control-Allow-Origin` is echoed for
 *      allowlisted origins only — never `*`.
 *
 * Allowlist: the lattice animal site and its local dev server by default;
 * `CLOSURE_ALLOWED_ORIGINS` (comma-separated) adds more.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

export const MCP_PATH = '/mcp';

export const DEFAULT_ALLOWED_ORIGINS = [
  'https://latticeanimal-production.up.railway.app',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
];

export function resolveAllowedOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const extra = (env.CLOSURE_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return [...DEFAULT_ALLOWED_ORIGINS, ...extra];
}

const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function isLoopbackPeer(address: string | undefined): boolean {
  return !!address && LOOPBACK_PEERS.has(address);
}

export function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.startsWith('[') ? hostHeader.slice(0, hostHeader.indexOf(']') + 1) : hostHeader.split(':')[0]!;
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

export interface McpHttpOptions {
  /** Builds a fresh server per request (stateless transport requirement). */
  createServer: () => McpServer;
  allowedOrigins?: string[];
}

function deny(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message } }));
}

async function readJson(req: IncomingMessage, limit = 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error('payload too large');
    chunks.push(c as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : undefined;
}

/**
 * Handle one request to MCP_PATH. Returns nothing; it always answers. The
 * daemon calls this before its own CORS headers are set, so the `*` those
 * routes use never leaks onto this one.
 */
export function createMcpHttpHandler(opts: McpHttpOptions) {
  const allowed = new Set((opts.allowedOrigins ?? resolveAllowedOrigins()).map((o) => o.replace(/\/+$/, '')));

  return async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopbackPeer(req.socket.remoteAddress)) return deny(res, 403, 'the MCP endpoint answers this device only');
    if (!isLoopbackHost(req.headers.host)) return deny(res, 403, 'the MCP endpoint answers loopback hosts only');

    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!allowed.has(origin)) return deny(res, 403, `origin not allowed: ${origin}`);
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'content-type, accept, mcp-session-id, mcp-protocol-version');
      res.setHeader('Access-Control-Expose-Headers', 'mcp-session-id');
      // Chrome's Private Network Access: a public page reaching loopback.
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
      res.setHeader('Access-Control-Max-Age', '600');
    }

    const method = req.method ?? 'GET';
    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (method !== 'POST') {
      res.setHeader('Allow', 'POST');
      return deny(res, 405, 'POST JSON-RPC to /mcp; this server keeps no stream or session');
    }

    let body: unknown;
    try {
      body = await readJson(req);
    } catch (e) {
      return deny(res, 400, `bad request: ${(e as Error).message}`);
    }

    const server = opts.createServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
      enableJsonResponse: true, // one JSON reply, no event stream
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  };
}
