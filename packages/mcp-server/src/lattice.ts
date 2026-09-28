/**
 * Closure → lattice animal: Closure as an MCP *client* of a lattice-animal
 * server (https://github.com/jawauntb/lattice-animal, `POST /mcp`).
 *
 * The lattice animals are already an MCP server: `ask_the_minds`,
 * `list_fields`, `field_look|talk|press|watch`. This file is the other half of
 * the pairing — the Closure MCP server calls them, so any model connected to
 * Closure can talk to the minds without a second connector.
 *
 * Invariants kept:
 *   - The store the load layer reads stays read-only. A reply is remembered
 *     only when the caller passes `save: true`, and only through an
 *     `InboxSink`: a function that can `capture` (→ inbox) and nothing else.
 *     Nothing here can promote, so `writer(canon) == {me}` still holds.
 *   - A saved reply is a first-class record (`kind: output`, harness
 *     `lattice-animal`), so it is visible to every other harness once promoted
 *     (outputs ⊆ captures).
 *
 * Transport: Streamable HTTP, stateless-friendly. Replies may be JSON or an
 * event stream; the first JSON-RPC response with our id is taken.
 */
import type { CaptureInput, CaptureResult } from '@closure/core';

export const DEFAULT_LATTICE_URL = 'https://latticeanimal-production.up.railway.app/mcp';
export const LATTICE_PROTOCOL_VERSION = '2025-06-18';
const TEXT_MAX = 12_000;

/** What a save may do: capture into the inbox. No promote, no read. */
export type InboxSink = (input: CaptureInput) => CaptureResult;

export interface LatticeCall {
  ok: boolean;
  text: string;
}

export interface LatticeClient {
  readonly url: string;
  call(tool: string, args?: Record<string, unknown>): Promise<LatticeCall>;
}

export interface LatticeClientOptions {
  url: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface LatticeBinding {
  client: LatticeClient;
  /** Present only when saving replies is allowed; inbox only. */
  capture?: InboxSink;
}

/**
 * The lattice URL from the environment. `CLOSURE_LATTICE=off|0|false|no`
 * disables the tools; `CLOSURE_LATTICE_URL` points at another deployment (or a
 * local `npm start` at http://127.0.0.1:3000/mcp). Only https, or http to a
 * loopback host, is accepted.
 */
export function resolveLatticeUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const flag = (env.CLOSURE_LATTICE ?? '').trim().toLowerCase();
  if (['off', '0', 'false', 'no'].includes(flag)) return null;
  const raw = (env.CLOSURE_LATTICE_URL ?? DEFAULT_LATTICE_URL).trim();
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) return null;
  return u.href;
}

function jsonRpcFrom(contentType: string, text: string, id: number): unknown | null {
  const pick = (m: unknown): unknown | null => {
    const o = m as { jsonrpc?: string; id?: number; result?: unknown; error?: unknown } | null;
    return o && o.jsonrpc === '2.0' && o.id === id && ('result' in o || 'error' in o) ? o : null;
  };
  if (contentType.includes('text/event-stream')) {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n');
      if (!data) continue;
      try {
        const m = pick(JSON.parse(data));
        if (m) return m;
      } catch {
        /* not JSON; next block */
      }
    }
    return null;
  }
  try {
    const j = JSON.parse(text || 'null');
    if (Array.isArray(j)) {
      for (const m of j) {
        const x = pick(m);
        if (x) return x;
      }
      return null;
    }
    return pick(j);
  } catch {
    return null;
  }
}

/** A tool result as plain text: text parts joined, anything else named. */
export function resultText(result: unknown): string {
  const r = result as { content?: Array<{ type?: string; text?: string }>; structuredContent?: unknown; isError?: boolean } | null;
  if (!r || typeof r !== 'object') return '';
  const parts = Array.isArray(r.content) ? r.content : [];
  const joined = parts
    .map((p) => (p && p.type === 'text' ? String(p.text ?? '') : p && p.type ? `[${p.type}]` : ''))
    .filter(Boolean)
    .join('\n');
  const body = joined || (r.structuredContent ? JSON.stringify(r.structuredContent) : '');
  return body.slice(0, TEXT_MAX);
}

export function createLatticeClient(opts: LatticeClientOptions): LatticeClient {
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  let seq = 0;

  async function post(
    body: unknown,
    session: string | null,
  ): Promise<{ status: number; type: string; text: string; session: string | null }> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': LATTICE_PROTOCOL_VERSION,
    };
    if (session) headers['mcp-session-id'] = session;
    const res = await doFetch(opts.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return {
      status: res.status,
      type: (res.headers.get('content-type') ?? '').toLowerCase(),
      text: await res.text(),
      session: res.headers.get('mcp-session-id') ?? session,
    };
  }

  async function rpc(method: string, params: unknown, session: string | null) {
    const id = ++seq;
    const r = await post({ jsonrpc: '2.0', id, method, params }, session);
    if (r.status >= 400) throw new Error(`lattice answered http ${r.status}`);
    const m = jsonRpcFrom(r.type, r.text, id) as { result?: unknown; error?: { message?: string } } | null;
    if (!m) throw new Error('lattice sent no JSON-RPC reply');
    if (m.error) throw new Error(String(m.error.message ?? 'lattice error').slice(0, 200));
    return { result: m.result, session: r.session };
  }

  return {
    url: opts.url,
    async call(tool, args = {}) {
      try {
        const init = await rpc(
          'initialize',
          { protocolVersion: LATTICE_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'closure', version: '0.1.0' } },
          null,
        );
        try {
          await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, init.session);
        } catch {
          /* a notification; the server may not care */
        }
        const out = await rpc('tools/call', { name: tool, arguments: args }, init.session);
        const isError = !!(out.result as { isError?: boolean } | null)?.isError;
        return { ok: !isError, text: resultText(out.result) };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return { ok: false, text: `could not reach the lattice animals: ${msg}` };
      }
    },
  };
}

// ---- tool bodies (pure-ish: (client, args) -> text) ------------------------

export async function runLatticeFields(client: LatticeClient): Promise<string> {
  const r = await client.call('list_fields', {});
  return r.text || '(the lattice returned nothing)';
}

export interface LatticeAskArgs {
  question: string;
  to?: 'field' | 'app' | 'connectome';
  save?: boolean;
  why?: string;
}

function savedLine(saved: CaptureResult): string {
  return `saved to inbox: ${saved.record.id}${saved.deduped ? ' (already there)' : ''} — promote it to make it canon`;
}

function remember(
  binding: LatticeBinding,
  wanted: boolean | undefined,
  answered: LatticeCall,
  path: string,
  body: string,
  why: string | undefined,
): string {
  if (!wanted || !answered.ok) return '';
  if (!binding.capture) return '\n\n(not saved: this Closure server has no inbox to write to)';
  const saved = binding.capture({
    kind: 'output',
    body,
    why: why?.trim() || 'a conversation with the lattice animals',
    provenance: { harness: 'lattice-animal', path },
  });
  return `\n\n${savedLine(saved)}`;
}

export async function runLatticeAsk(binding: LatticeBinding, args: LatticeAskArgs): Promise<string> {
  const question = args.question.trim();
  if (!question) return 'lattice_ask needs a question.';
  const to = args.to ?? 'field';
  const r = await binding.client.call('ask_the_minds', { question, to });
  const body = `# lattice animals — ${to}\n\n**Asked:** ${question}\n\n${r.text}`;
  return r.text + remember(binding, args.save, r, `lattice-animal/ask/${to}`, body, args.why);
}

export interface LatticeFieldArgs {
  field: string;
  action: 'look' | 'talk' | 'watch' | 'press';
  /** talk: what to say. */
  text?: string;
  /** talk/press: who answers (field, app, connectome, body:<species>, mind:<n>). */
  to?: string;
  /** press: the control to press (pause, resume, morph, …). */
  control?: string;
  /** press: the control's argument (a shape for morph). */
  arg?: string;
  save?: boolean;
  why?: string;
}

const FIELD_TOOL = {
  look: 'field_look',
  talk: 'field_talk',
  watch: 'field_watch',
  press: 'field_press',
} as const;

export async function runLatticeField(binding: LatticeBinding, args: LatticeFieldArgs): Promise<string> {
  const field = args.field.trim().toLowerCase();
  if (!/^[a-z0-9]{6,12}$/.test(field)) return 'lattice_field needs a field code (from lattice_fields).';
  const tool = FIELD_TOOL[args.action];
  const payload: Record<string, unknown> = { field, from: 'closure' };
  if (args.action === 'talk') {
    if (!args.text?.trim()) return 'talk needs text (1 to 600 characters).';
    payload.text = args.text.trim().slice(0, 600);
  }
  if (args.action === 'press') {
    if (!args.control?.trim()) return 'press needs a control (e.g. pause, resume, reseed, morph).';
    payload.action = args.control.trim();
    if (args.arg) payload.arg = args.arg;
  }
  if (args.to && (args.action === 'talk' || args.action === 'press')) payload.to = args.to;
  const r = await binding.client.call(tool, payload);
  const body = `# lattice animal ${field} — ${args.action}\n\n${args.action === 'talk' ? `**Said:** ${payload.text}\n\n` : ''}${r.text}`;
  return r.text + remember(binding, args.save, r, `lattice-animal/field/${field}/${args.action}`, body, args.why);
}
