/**
 * The CLI as the user drives it: capture → search → promote → get, idempotence,
 * harness outputs, and the capture daemon. `run()` is exercised directly with an
 * injected store root and captured I/O — no process spawned.
 */
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '@closure/core';
import { run, type Io } from './run.js';
import { createDaemon } from './daemon.js';
import { createLocalMcpHandler } from '@closure/mcp-server';

let root: string;
let home: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'closure-cli-test-'));
  home = mkdtempSync(join(tmpdir(), 'closure-cli-home-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function mkIo(): { io: Io; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    // CLOSURE_HOME points at a temp dir so license/trial state never touches
    // the real ~/.closure. These tests don't exercise the license gate; the
    // built-in 20-capture trial covers everything they do. CLOSURE_MODE=local
    // keeps these on the pre-hosted local-FS store; see the "hosted mode"
    // describe block below for the HTTP-client path.
    env: { CLOSURE_STORE: root, CLOSURE_HOME: home, CLOSURE_MODE: 'local' },
    out: (s) => out.push(s),
    err: (e) => err.push(e),
    stdin: null,
  };
  return { io, out, err };
}

describe('capture → search → promote → get', () => {
  it('captures text to inbox, finds it, promotes it, gets it', async () => {
    const cap = mkIo();
    expect(await run(['capture', '--text', 'hello advance-party world', '--why', 'because', '--json'], cap.io)).toBe(0);
    const captured = JSON.parse(cap.out[0]!);
    expect(captured.deduped).toBe(false);
    expect(captured.tier).toBe('inbox');
    expect(captured.kind).toBe('source');
    expect(readdirSync(join(root, 'inbox'))).toHaveLength(1);

    const search = mkIo();
    await run(['search', 'advance-party', '--tier', 'inbox', '--json'], search.io);
    const hits = JSON.parse(search.out[0]!);
    expect(hits).toHaveLength(1);
    expect(hits[0].why).toBe('because');
    const id = hits[0].id;

    const promote = mkIo();
    await run(['promote', id], promote.io);
    expect(promote.out[0]).toContain(`${id} -> canon`);

    const get = mkIo();
    await run(['get', id, '--json'], get.io);
    const rec = JSON.parse(get.out[0]!);
    expect(rec.tier).toBe('canon');
    expect(rec.body).toContain('advance-party');
  });

  it('is idempotent — capturing the same text twice dedupes', async () => {
    const a = mkIo();
    await run(['capture', '--text', 'same thing', '--json'], a.io);
    const b = mkIo();
    await run(['capture', '--text', 'same thing', '--json'], b.io);
    expect(JSON.parse(b.out[0]!).deduped).toBe(true);
    expect(readdirSync(join(root, 'inbox'))).toHaveLength(1);
  });

  it('captures a harness output with provenance', async () => {
    const cap = mkIo();
    await run(
      ['capture', '--text', '# skill: primer', '--kind', 'output', '--harness', 'claude-code', '--path', 'skills/primer/SKILL.md', '--json'],
      cap.io,
    );
    const id = JSON.parse(cap.out[0]!).id;
    const get = mkIo();
    await run(['get', id, '--json'], get.io);
    const rec = JSON.parse(get.out[0]!);
    expect(rec.kind).toBe('output');
    expect(rec.provenance.harness).toBe('claude-code');
    expect(rec.provenance.path).toBe('skills/primer/SKILL.md');
  });

  it('path prints the resolved store root', async () => {
    const p = mkIo();
    await run(['path'], p.io);
    expect(p.out[0]).toBe(root);
  });
});

describe('hosted mode', () => {
  interface HostedDb {
    rows: Map<string, { hash: string; tier: 'inbox' | 'canon'; kind: string; medium?: string; title?: string; body: string; why?: string; provenance: unknown; created_at: number; promoted_at: number | null }>;
  }

  function contentHash(kind: string, medium: string | undefined, title: string | undefined, body: string, why: string | undefined): string {
    return `hash-${[kind, medium ?? '', title ?? '', body.trim(), why ?? ''].join('|')}`;
  }

  /** A minimal fetch double that emulates the /api/* contract in server/src/app.ts + records.ts. */
  function fakeHostedServer(): { fetchImpl: typeof fetch; db: HostedDb; calls: string[] } {
    const db: HostedDb = { rows: new Map() };
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : (input as URL).toString());
      calls.push(`${init?.method ?? 'GET'} ${url.pathname}${url.search}`);
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
      if (auth !== 'Bearer test-access-token') {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
      }
      if (init?.method === 'POST' && url.pathname === '/api/capture') {
        const body = JSON.parse(String(init.body)) as { kind: string; medium?: string; title?: string; body: string; why?: string; provenance: unknown };
        const hash = contentHash(body.kind, body.medium, body.title, body.body, body.why);
        const existing = db.rows.get(hash);
        if (existing) {
          return new Response(JSON.stringify({ hash, tier: existing.tier, created: false }), { status: 200 });
        }
        db.rows.set(hash, { hash, tier: 'inbox', kind: body.kind, medium: body.medium, title: body.title, body: body.body, why: body.why, provenance: body.provenance, created_at: Date.now(), promoted_at: null });
        return new Response(JSON.stringify({ hash, tier: 'inbox', created: true }), { status: 200 });
      }
      const promoteMatch = url.pathname.match(/^\/api\/(promote|demote)\/(.+)$/);
      if (init?.method === 'POST' && promoteMatch) {
        const [, dir, rawHash] = promoteMatch;
        const hash = decodeURIComponent(rawHash!);
        const row = db.rows.get(hash);
        if (!row) return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
        row.tier = dir === 'promote' ? 'canon' : 'inbox';
        row.promoted_at = dir === 'promote' ? Date.now() : null;
        return new Response(JSON.stringify({ hash: row.hash, tier: row.tier, promoted_at: row.promoted_at }), { status: 200 });
      }
      if ((!init || init.method === undefined || init.method === 'GET') && url.pathname === '/api/recent') {
        const tier = url.searchParams.get('tier') ?? 'canon';
        const rows = [...db.rows.values()].filter((r) => tier === 'all' || r.tier === tier);
        return new Response(JSON.stringify(rows), { status: 200 });
      }
      if (url.pathname === '/api/search') {
        const q = url.searchParams.get('q') ?? '';
        const tier = url.searchParams.get('tier') ?? 'all';
        const rows = [...db.rows.values()].filter((r) => (tier === 'all' || r.tier === tier) && r.body.includes(q));
        return new Response(JSON.stringify(rows.map((r) => ({ ...r, snippet: r.body.slice(0, 40) }))), { status: 200 });
      }
      const getMatch = url.pathname.match(/^\/api\/records\/(.+)$/);
      if (getMatch) {
        const row = db.rows.get(decodeURIComponent(getMatch[1]!));
        if (!row) return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
        return new Response(JSON.stringify(row), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'no route' }), { status: 404 });
    };
    return { fetchImpl, db, calls };
  }

  function mkHostedIo(fetchImpl: typeof fetch): { io: Io; out: string[]; err: string[] } {
    const out: string[] = [];
    const err: string[] = [];
    const io: Io = {
      env: { CLOSURE_HOME: home, CLOSURE_ACCESS_TOKEN: 'test-access-token', CLOSURE_SERVER_URL: 'http://hosted.local' },
      out: (s) => out.push(s),
      err: (e) => err.push(e),
      stdin: null,
      fetchImpl,
    };
    return { io, out, err };
  }

  it('is the default mode (no CLOSURE_MODE set)', async () => {
    const server = fakeHostedServer();
    const cap = mkHostedIo(server.fetchImpl);
    expect(await run(['capture', '--text', 'hello hosted', '--json'], cap.io)).toBe(0);
    expect(server.calls[0]).toBe('POST /api/capture');
    const captured = JSON.parse(cap.out[0]!);
    expect(captured.deduped).toBe(false);
    expect(captured.tier).toBe('inbox');
  });

  it('captures, dedupes, promotes, searches, and gets via HTTP', async () => {
    const server = fakeHostedServer();

    const a = mkHostedIo(server.fetchImpl);
    await run(['capture', '--text', 'the fox jumps', '--why', 'because', '--json'], a.io);
    const first = JSON.parse(a.out[0]!);
    expect(first.deduped).toBe(false);
    const hash = first.id;

    const b = mkHostedIo(server.fetchImpl);
    await run(['capture', '--text', 'the fox jumps', '--why', 'because', '--json'], b.io);
    expect(JSON.parse(b.out[0]!).deduped).toBe(true);

    const promote = mkHostedIo(server.fetchImpl);
    await run(['promote', hash], promote.io);
    expect(promote.out[0]).toBe(`${hash} -> canon`);

    const search = mkHostedIo(server.fetchImpl);
    await run(['search', 'fox', '--json'], search.io);
    const hits = JSON.parse(search.out[0]!);
    expect(hits).toHaveLength(1);
    expect(hits[0].id).toBe(hash);

    const get = mkHostedIo(server.fetchImpl);
    await run(['get', hash, '--json'], get.io);
    const rec = JSON.parse(get.out[0]!);
    expect(rec.body).toContain('fox');
    expect(rec.tier).toBe('canon');
  });

  it('surfaces a 401 as a clean error, not a crash', async () => {
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
    const io = mkHostedIo(fetchImpl);
    io.io.env = { ...io.io.env, CLOSURE_ACCESS_TOKEN: 'wrong' };
    const code = await run(['capture', '--text', 'nope', '--json'], io.io);
    expect(code).toBe(1);
    expect(io.err.join('\n')).toMatch(/hosted capture failed \(401\)/);
  });

  it('login writes the access token to ~/.closure/access-token', async () => {
    const io = mkHostedIo(async () => new Response('{}'));
    const code = await run(['login', 'my-new-token'], io.io);
    expect(code).toBe(0);
    const { readFileSync } = await import('node:fs');
    const { join: pathJoin } = await import('node:path');
    expect(readFileSync(pathJoin(home, 'access-token'), 'utf8').trim()).toBe('my-new-token');
  });
});

describe('capture daemon', () => {
  it('accepts a POST /capture and stores it; /health reports counts', async () => {
    const store = new Store(root);
    const server = createDaemon(store);
    await new Promise<void>((r) => server.listen(0, r));
    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const res = await fetch(`http://127.0.0.1:${port}/capture`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'daemon-captured note', why: 'via daemon', harness: 'browser' }),
      });
      const body = (await res.json()) as { ok: boolean; tier: string };
      expect(body.ok).toBe(true);
      expect(body.tier).toBe('inbox');

      const health = (await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as { inbox: number };
      expect(health.inbox).toBe(1);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe('the daemon is this device\'s Closure: capture + MCP on one port', () => {
  it('mounts /mcp beside /capture; capture keeps its open CORS, /mcp never gets it', async () => {
    const store = new Store(root);
    const canon = store.capture({ body: 'canon note about lattice animals', source: { medium: 'text' } });
    store.promote(canon.record.id);
    const mcp = createLocalMcpHandler({ storeRoot: root, env: { CLOSURE_LATTICE: 'off' } });
    const server = createDaemon(store, { mcp });
    await new Promise<void>((r) => server.listen(0, r));
    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const base = `http://127.0.0.1:${port}`;

      const list = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      const tools = ((await list.json()) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name).sort();
      expect(tools).toEqual(['get', 'recent', 'search', 'send_to_chat']); // lattice off → no lattice_*
      expect(list.headers.get('access-control-allow-origin')).toBeNull();

      const health = (await (await fetch(`${base}/health`)).json()) as { mcp: string | null; canon: number };
      expect(health.mcp).toBe('/mcp');
      expect(health.canon).toBe(1);

      const cap = await fetch(`${base}/capture`, { method: 'OPTIONS' });
      expect(cap.headers.get('access-control-allow-origin')).toBe('*');

      const evil = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example' }, body: '{}' });
      expect(evil.status).toBe(403);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('without an mcp handler, /mcp is a 404 and health says so', async () => {
    const server = createDaemon(new Store(root));
    await new Promise<void>((r) => server.listen(0, r));
    try {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      expect((await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body: '{}' })).status).toBe(404);
      expect(((await (await fetch(`http://127.0.0.1:${port}/health`)).json()) as { mcp: unknown }).mcp).toBeNull();
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
