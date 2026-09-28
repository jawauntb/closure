/**
 * Closure → lattice animal, as executable checks:
 *   - the client speaks Streamable HTTP MCP (JSON and event-stream replies)
 *   - the tools call the right lattice tools with the right arguments
 *   - `save` files a reply in the INBOX as a kind:output record, never canon,
 *     and only when asked (discuss, don't remember)
 *   - an unreachable lattice is a readable message, not a crash
 *   - the lattice tools exist on the server only when a binding is passed
 */
import { createServer as createHttp, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Store } from '@closure/core';
import { createServer } from './server.js';
import {
  createLatticeClient,
  resolveLatticeUrl,
  runLatticeAsk,
  runLatticeField,
  runLatticeFields,
  type LatticeBinding,
} from './lattice.js';

interface Seen {
  method: string;
  name?: string;
  args?: Record<string, unknown>;
}

let http: Server;
let url: string;
let seen: Seen[];
let sse = false;

beforeEach(async () => {
  seen = [];
  sse = false;
  http = createHttp((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const m = JSON.parse(raw) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
      seen.push({ method: m.method, name: m.params?.name, args: m.params?.arguments });
      if (m.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      let result: unknown = {};
      if (m.method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'fake-lattice' } };
      if (m.method === 'tools/call') {
        const n = m.params?.name;
        const text =
          n === 'ask_the_minds' ? `the field: yes, ${String(m.params?.arguments?.question)}` :
          n === 'list_fields' ? '[{"field":"abcd1234"}]' :
          `${n} ok ${JSON.stringify(m.params?.arguments)}`;
        result = { content: [{ type: 'text', text }] };
      }
      const payload = JSON.stringify({ jsonrpc: '2.0', id: m.id, result });
      if (sse) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(`event: message\ndata: ${payload}\n\n`);
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(payload);
      }
    });
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
});

afterEach(async () => {
  await new Promise((r) => http.close(r));
});

function fileCount(root: string, tier: 'inbox' | 'canon'): number {
  try {
    return readdirSync(join(root, tier)).filter((f) => f.endsWith('.md')).length;
  } catch {
    return 0;
  }
}

describe('resolveLatticeUrl', () => {
  it('defaults to the live site, can be pointed elsewhere, and can be turned off', () => {
    expect(resolveLatticeUrl({})).toBe('https://latticeanimal-production.up.railway.app/mcp');
    expect(resolveLatticeUrl({ CLOSURE_LATTICE_URL: 'http://127.0.0.1:3000/mcp' })).toBe('http://127.0.0.1:3000/mcp');
    expect(resolveLatticeUrl({ CLOSURE_LATTICE: 'off' })).toBeNull();
  });
  it('refuses plain http to a non-loopback host and junk', () => {
    expect(resolveLatticeUrl({ CLOSURE_LATTICE_URL: 'http://example.com/mcp' })).toBeNull();
    expect(resolveLatticeUrl({ CLOSURE_LATTICE_URL: 'not a url' })).toBeNull();
  });
});

describe('the client', () => {
  it('initializes, then calls the tool, over a JSON reply', async () => {
    const client = createLatticeClient({ url });
    const r = await client.call('ask_the_minds', { question: 'hello' });
    expect(r).toEqual({ ok: true, text: 'the field: yes, hello' });
    expect(seen.map((s) => s.method)).toEqual(['initialize', 'notifications/initialized', 'tools/call']);
  });
  it('reads an event-stream reply', async () => {
    sse = true;
    const r = await createLatticeClient({ url }).call('list_fields', {});
    expect(r.text).toContain('abcd1234');
  });
  it('turns an unreachable lattice into a message', async () => {
    const r = await createLatticeClient({ url: 'http://127.0.0.1:9/mcp', timeoutMs: 2000 }).call('list_fields', {});
    expect(r.ok).toBe(false);
    expect(r.text).toMatch(/could not reach the lattice animals/);
  });
});

describe('the tools', () => {
  let root: string;
  let binding: LatticeBinding;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'closure-lattice-'));
    const writer = new Store(root);
    binding = { client: createLatticeClient({ url }), capture: (i) => writer.capture(i) };
  });

  it('lattice_fields lists the live fields', async () => {
    expect(await runLatticeFields(binding.client)).toContain('abcd1234');
  });

  it('lattice_ask does not remember unless asked', async () => {
    const text = await runLatticeAsk(binding, { question: 'are you a lattice animal?' });
    expect(text).toContain('the field: yes');
    expect(text).not.toContain('saved to inbox');
    expect(fileCount(root, 'inbox')).toBe(0);
  });

  it('lattice_ask with save files an output record in the inbox, never canon', async () => {
    const text = await runLatticeAsk(binding, { question: 'what are you', to: 'app', save: true, why: 'the minds on their own deploys' });
    expect(text).toMatch(/saved to inbox: [0-9a-f]{16}/);
    expect(fileCount(root, 'inbox')).toBe(1);
    expect(fileCount(root, 'canon')).toBe(0);
    const [rec] = new Store(root, { readOnly: true }).list({ tier: 'inbox' });
    expect(rec!.kind).toBe('output');
    expect(rec!.tier).toBe('inbox');
    expect(rec!.provenance.harness).toBe('lattice-animal');
    expect(rec!.provenance.path).toBe('lattice-animal/ask/app');
    expect(rec!.why).toBe('the minds on their own deploys');
    expect(rec!.body).toContain('**Asked:** what are you');
  });

  it('saving the same reply twice is one record (idempotent)', async () => {
    await runLatticeAsk(binding, { question: 'same', save: true });
    const again = await runLatticeAsk(binding, { question: 'same', save: true });
    expect(again).toContain('(already there)');
    expect(fileCount(root, 'inbox')).toBe(1);
  });

  it('save without an inbox says so and stores nothing', async () => {
    const text = await runLatticeAsk({ client: binding.client }, { question: 'q', save: true });
    expect(text).toContain('not saved');
    expect(fileCount(root, 'inbox')).toBe(0);
  });

  it('a failed call is never saved', async () => {
    const dead: LatticeBinding = { client: createLatticeClient({ url: 'http://127.0.0.1:9/mcp', timeoutMs: 2000 }), capture: binding.capture };
    const text = await runLatticeAsk(dead, { question: 'q', save: true });
    expect(text).toContain('could not reach');
    expect(fileCount(root, 'inbox')).toBe(0);
  });

  it('lattice_field maps actions to the lattice tools and validates the code', async () => {
    expect(await runLatticeField(binding, { field: 'nope', action: 'look' })).toContain('needs a field code');
    await runLatticeField(binding, { field: 'ABCD1234', action: 'look' });
    await runLatticeField(binding, { field: 'abcd1234', action: 'talk', text: 'hi', to: 'app' });
    await runLatticeField(binding, { field: 'abcd1234', action: 'press', control: 'pause' });
    const calls = seen.filter((s) => s.method === 'tools/call');
    expect(calls.map((c) => c.name)).toEqual(['field_look', 'field_talk', 'field_press']);
    expect(calls[1]!.args).toMatchObject({ field: 'abcd1234', text: 'hi', to: 'app', from: 'closure' });
    expect(calls[2]!.args).toMatchObject({ field: 'abcd1234', action: 'pause' });
    expect(await runLatticeField(binding, { field: 'abcd1234', action: 'talk' })).toContain('needs text');
    expect(await runLatticeField(binding, { field: 'abcd1234', action: 'press' })).toContain('needs a control');
  });
});

describe('the server registers the lattice tools only when bound', () => {
  async function toolNames(lattice?: LatticeBinding): Promise<string[]> {
    const root = mkdtempSync(join(tmpdir(), 'closure-lattice-srv-'));
    new Store(root); // creates the tiers
    const server = createServer({ store: new Store(root, { readOnly: true }), lattice });
    const client = new Client({ name: 't', version: '0' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const { tools } = await client.listTools();
    await client.close();
    return tools.map((t) => t.name).sort();
  }
  it('without a binding: the four store tools', async () => {
    expect(await toolNames()).toEqual(['get', 'recent', 'search', 'send_to_chat']);
  });
  it('with one: plus lattice_ask, lattice_field, lattice_fields', async () => {
    expect(await toolNames({ client: createLatticeClient({ url }) })).toEqual([
      'get', 'lattice_ask', 'lattice_field', 'lattice_fields', 'recent', 'search', 'send_to_chat',
    ]);
  });
});
