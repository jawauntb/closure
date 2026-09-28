/**
 * Closure's MCP over HTTP, as executable checks:
 *   - the same store tools answer JSON-RPC over POST /mcp, statelessly
 *   - reading canon is guarded: loopback peer + loopback Host + allowlisted
 *     Origin; CORS is echoed for an allowlisted origin only, never `*`
 *   - the store behind it is read-only
 */
import { request, createServer as createHttp, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '@closure/core';
import { createServer } from './server.js';
import { createMcpHttpHandler, isLoopbackHost, isLoopbackPeer, resolveAllowedOrigins } from './http.js';

let http: Server;
let port: number;
let canonId: string;

beforeEach(async () => {
  const root = mkdtempSync(join(tmpdir(), 'closure-http-'));
  const writer = new Store(root);
  canonId = writer.capture({
    kind: 'source',
    source: { medium: 'text' },
    body: 'the semiconductor cycle is bottoming',
    why: 'leading indicator',
  }).record.id;
  writer.promote(canonId);
  writer.capture({ kind: 'source', source: { medium: 'text' }, body: 'an unpromoted inbox secret' });

  const store = new Store(root, { readOnly: true });
  const handle = createMcpHttpHandler({
    createServer: () => createServer({ store }),
    allowedOrigins: ['https://latticeanimal-production.up.railway.app'],
  });
  http = createHttp((req, res) => void handle(req, res));
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  port = (http.address() as AddressInfo).port;
});

afterEach(async () => {
  await new Promise((r) => http.close(r));
});

const rpc = (id: number, method: string, params: unknown = {}) => ({ jsonrpc: '2.0', id, method, params });

function post(body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; json: any }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          let json: unknown = null;
          try {
            json = JSON.parse(raw);
          } catch {
            /* empty */
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
        });
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

describe('tools over HTTP', () => {
  it('lists the store tools', async () => {
    const r = await post(rpc(1, 'tools/list'));
    expect(r.status).toBe(200);
    expect(r.json.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(['get', 'recent', 'search', 'send_to_chat']);
  });

  it('search reads canon and never the inbox', async () => {
    const r = await post(rpc(2, 'tools/call', { name: 'search', arguments: { query: 'semiconductor' } }));
    const text = r.json.result.content[0].text as string;
    expect(text).toContain(canonId);
    const inbox = await post(rpc(3, 'tools/call', { name: 'search', arguments: { query: 'secret' } }));
    expect(inbox.json.result.content[0].text).toMatch(/No canon records match/);
  });
});

describe('the guard', () => {
  it('lets a browser page from an allowlisted origin through, echoing that origin (not *)', async () => {
    const origin = 'https://latticeanimal-production.up.railway.app';
    const r = await post(rpc(1, 'tools/list'), { origin });
    expect(r.status).toBe(200);
    expect(r.headers['access-control-allow-origin']).toBe(origin);
  });

  it('answers the preflight, including Private Network Access', async () => {
    const origin = 'https://latticeanimal-production.up.railway.app';
    const status = await new Promise<{ code: number; h: Record<string, unknown> }>((resolve) => {
      const req = request({ host: '127.0.0.1', port, path: '/mcp', method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-private-network': 'true' } }, (res) => {
        res.resume();
        res.on('end', () => resolve({ code: res.statusCode ?? 0, h: res.headers }));
      });
      req.end();
    });
    expect(status.code).toBe(204);
    expect(status.h['access-control-allow-private-network']).toBe('true');
    expect(String(status.h['access-control-allow-headers'])).toContain('mcp-protocol-version');
  });

  it('refuses any other website, and sets no CORS header for it', async () => {
    const r = await post(rpc(1, 'tools/list'), { origin: 'https://evil.example.com' });
    expect(r.status).toBe(403);
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('refuses a non-loopback Host (DNS rebinding)', async () => {
    const r = await post(rpc(1, 'tools/list'), { host: 'closure.attacker.example:8787' });
    expect(r.status).toBe(403);
  });

  it('is POST only', async () => {
    const status = await new Promise<number>((resolve) => {
      const req = request({ host: '127.0.0.1', port, path: '/mcp', method: 'GET' }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.end();
    });
    expect(status).toBe(405);
  });

  it('knows loopback peers and hosts', () => {
    expect(isLoopbackPeer('127.0.0.1')).toBe(true);
    expect(isLoopbackPeer('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackPeer('192.168.1.24')).toBe(false);
    expect(isLoopbackPeer(undefined)).toBe(false);
    expect(isLoopbackHost('127.0.0.1:8787')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('[::1]:8787')).toBe(true);
    expect(isLoopbackHost('192.168.1.24:8787')).toBe(false);
    expect(isLoopbackHost(undefined)).toBe(false);
  });

  it('adds origins from CLOSURE_ALLOWED_ORIGINS', () => {
    expect(resolveAllowedOrigins({ CLOSURE_ALLOWED_ORIGINS: 'https://a.example, https://b.example/' })).toEqual(
      expect.arrayContaining(['https://a.example', 'https://b.example']),
    );
  });
});
