/**
 * The Closure MCP server — the load layer.
 *
 * This is the "load(canon) available to every model" half of the proposal. It
 * exposes the store to any model that speaks MCP, and it does so over a store
 * opened READ-ONLY: a model physically cannot call a writer, so
 * `writer(canon) == {me}` holds by construction rather than by politeness.
 *
 * The four store tools (plus lattice_* when the lattice animals are enabled):
 *   search        — find records (default tier: canon)
 *   recent        — the N most recent records
 *   get           — one record in full, with a provenance header
 *   send_to_chat  — normalize a URL/text and hand back the markdown WITHOUT
 *                   storing it. The deliberate "discuss, don't remember"
 *                   shortcut. The only tool that touches normalize, and it
 *                   never calls store.capture.
 *
 * Each tool delegates to a small exported pure function (`runSearch`, etc.)
 * that returns the text string, so the formatting is unit-testable without a
 * transport.
 */
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Record, SearchResult, Store, Tier } from '@closure/core';
import { normalize as realNormalize } from '@closure/normalize';
import {
  runLatticeAsk,
  runLatticeField,
  runLatticeFields,
  type LatticeBinding,
} from './lattice.js';

type NormalizeFn = typeof import('@closure/normalize').normalize;

export interface CreateServerOptions {
  store: Store;
  /** Injectable for tests. Defaults to the real @closure/normalize normalize. */
  normalizeFn?: NormalizeFn;
  /**
   * The lattice animals, as an MCP server this one calls (see lattice.ts).
   * Omit to leave the lattice tools out entirely.
   */
  lattice?: LatticeBinding;
}

/** A tier selector as the tools accept it, before mapping to the store's shape. */
type TierArg = 'canon' | 'inbox' | 'all';

/** Map the tool-facing tier arg to the store's `Tier | 'all'`. */
function toStoreTier(tier: TierArg): Tier | 'all' {
  return tier;
}

// ---- formatting helpers (exported so they're unit-testable) ----------------

/** A record's display title: an explicit source title, else its first body line. */
export function recordTitle(record: Record): string {
  const title = record.source?.title?.trim();
  if (title) return title;
  const firstLine = record.body
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return firstLine && firstLine.length > 0 ? clip(firstLine, 100) : '(untitled)';
}

/**
 * A one-line provenance descriptor. Leads with the record kind, then the media
 * origin (medium/author/url) for sources, and the harness/path for outputs —
 * so a model reading canon sees WHERE a record came from without a second call.
 */
export function sourceLine(record: Record): string {
  const parts: string[] = [record.kind];
  if (record.source) {
    parts.push(record.source.medium);
    if (record.source.author) parts.push(record.source.author);
    if (record.source.url) parts.push(record.source.url);
  }
  const p = record.provenance;
  if (p.harness) parts.push(`via ${p.harness}`);
  if (p.path) parts.push(p.path);
  return parts.join(' · ');
}

/** One list entry: title, provenance, optional why, id, and a snippet. */
function formatHit(record: Record, snippet: string): string {
  const lines = [recordTitle(record), `  ${sourceLine(record)}`];
  if (record.why) lines.push(`  why: ${record.why}`);
  lines.push(`  id: ${record.id}`);
  if (snippet) lines.push(`  ${snippet}`);
  return lines.join('\n');
}

function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

// ---- tool bodies (pure: (store/args) -> text) ------------------------------

export interface SearchArgs {
  query: string;
  tier?: TierArg;
  limit?: number;
}

export function runSearch(store: Store, args: SearchArgs): string {
  const tier = args.tier ?? 'canon';
  const limit = args.limit ?? 10;
  const hits: SearchResult[] = store.search(args.query, { tier: toStoreTier(tier), limit });
  if (hits.length === 0) {
    return `No ${tier} records match "${args.query}".`;
  }
  const header = `${hits.length} ${tier} result${hits.length === 1 ? '' : 's'} for "${args.query}":`;
  return [header, '', ...hits.map((h) => formatHit(h.record, h.snippet))].join('\n\n');
}

export interface RecentArgs {
  n?: number;
  tier?: TierArg;
}

export function runRecent(store: Store, args: RecentArgs): string {
  const tier = args.tier ?? 'canon';
  const n = args.n ?? 10;
  const records = store.recent(n, { tier: toStoreTier(tier) });
  if (records.length === 0) {
    return `No ${tier} records yet.`;
  }
  const header = `${records.length} most recent ${tier} record${records.length === 1 ? '' : 's'}:`;
  return [header, '', ...records.map((r) => formatHit(r, ''))].join('\n\n');
}

export interface GetArgs {
  id: string;
}

export function runGet(store: Store, args: GetArgs): string {
  const record = store.get(args.id);
  if (!record) {
    return `No record with id "${args.id}".`;
  }
  const header = [
    `id: ${record.id}`,
    `kind: ${record.kind}`,
    `tier: ${record.tier}`,
    `source: ${sourceLine(record)}`,
    `captured_at: ${record.provenance.capturedAt}`,
  ];
  if (record.why) header.push(`why: ${record.why}`);
  return [header.join('\n'), '', record.body].join('\n');
}

export interface SendToChatArgs {
  url?: string;
  text?: string;
  note?: string;
}

/**
 * Normalize a URL/text into a markdown body and hand it straight back — no
 * capture, nothing stored. "I don't want it remembered, I want it discussed."
 */
export async function runSendToChat(
  args: SendToChatArgs,
  normalizeFn: NormalizeFn,
): Promise<string> {
  if (!args.url && !args.text) {
    return 'send_to_chat needs a url or text.';
  }
  const { input, warnings } = await normalizeFn({
    url: args.url,
    text: args.text,
    why: args.note,
  });

  const medium = input.source?.medium ?? 'text';
  const src = input.source?.url ? `${medium} · ${input.source.url}` : medium;
  const parts = [`source: ${src}`];
  if (input.why) parts.push(`why: ${input.why}`);
  if (warnings.length > 0) parts.push(`warnings: ${warnings.join('; ')}`);
  parts.push('', input.body || '(no content extracted)');
  return parts.join('\n');
}

// ---- server assembly -------------------------------------------------------

const tierSchema = z
  .enum(['canon', 'inbox', 'all'])
  .describe("Which tier(s) to read. 'canon' is what I've promoted; default 'canon'.");

/**
 * Build the MCP server with the four tools registered. The store is expected
 * to have been opened read-only by the caller (see index.ts) — this function
 * does not enforce that, it just never calls a writer.
 */
export function createServer(opts: CreateServerOptions): McpServer {
  const { store } = opts;
  const normalizeFn = opts.normalizeFn ?? realNormalize;

  const server = new McpServer({ name: 'closure', version: '0.1.0' });

  server.registerTool(
    'search',
    {
      description:
        'Search my Closure store (my captured context) for records matching a query. Reads canon by default.',
      inputSchema: {
        query: z.string().describe('What to search for.'),
        tier: tierSchema.optional(),
        limit: z.number().int().positive().optional().describe('Max results (default 10).'),
      },
    },
    async (args) => ({
      content: [{ type: 'text', text: runSearch(store, args) }],
    }),
  );

  server.registerTool(
    'recent',
    {
      description: 'List the most recently captured records from my Closure store. Reads canon by default.',
      inputSchema: {
        n: z.number().int().positive().optional().describe('How many (default 10).'),
        tier: tierSchema.optional(),
      },
    },
    async (args) => ({
      content: [{ type: 'text', text: runRecent(store, args) }],
    }),
  );

  server.registerTool(
    'get',
    {
      description: 'Fetch one record in full by id: provenance header plus the whole markdown body.',
      inputSchema: {
        id: z.string().describe('The record id (as shown by search/recent).'),
      },
    },
    async (args) => ({
      content: [{ type: 'text', text: runGet(store, args) }],
    }),
  );

  server.registerTool(
    'send_to_chat',
    {
      description:
        "Normalize a URL or text to markdown and return it for discussion WITHOUT storing it. Use when I want something read into the chat but not remembered. At least one of url/text is required.",
      inputSchema: {
        url: z.string().optional().describe('A link to fetch and strip to text.'),
        text: z.string().optional().describe('Raw text to normalize.'),
        note: z.string().optional().describe('An optional one-line why, carried into the header.'),
      },
    },
    async (args) => ({
      content: [{ type: 'text', text: await runSendToChat(args, normalizeFn) }],
    }),
  );

  const { lattice } = opts;
  if (lattice) registerLatticeTools(server, lattice);

  return server;
}

/**
 * The lattice-animal tools. Closure is the MCP client here: each tool is one
 * call to the lattice server, and `save: true` files the reply in the INBOX
 * (never canon) as a `kind: output` record.
 */
function registerLatticeTools(server: McpServer, lattice: LatticeBinding): void {
  const save = z
    .boolean()
    .optional()
    .describe('Remember the reply: file it in my inbox as an output record. Default false (discuss, don\'t remember).');
  const why = z.string().optional().describe('With save: the one line saying why this is worth keeping.');

  server.registerTool(
    'lattice_fields',
    {
      description:
        'List the live lattice animals open to agents right now (their codes, bodies and Bennett stages). Use a code with lattice_field.',
      inputSchema: {},
    },
    async () => ({ content: [{ type: 'text', text: await runLatticeFields(lattice.client) }] }),
  );

  server.registerTool(
    'lattice_ask',
    {
      description:
        'Ask the lattice animals a question: the whole field, the app (its deploys, repo, checker), or the connectome. They answer in their own voice and may ask something back.',
      inputSchema: {
        question: z.string().describe('1 to 600 characters.'),
        to: z.enum(['field', 'app', 'connectome']).optional().describe('Who answers (default: the field).'),
        save,
        why,
      },
    },
    async (args) => ({ content: [{ type: 'text', text: await runLatticeAsk(lattice, args) }] }),
  );

  server.registerTool(
    'lattice_field',
    {
      description:
        "Reach one live lattice animal by its code: look (its bodies and stages), watch (its log), talk (say something; its minds answer as themselves), press (ask its cells to press a control; they vote and may refuse).",
      inputSchema: {
        field: z.string().describe('The instance code, from lattice_fields.'),
        action: z.enum(['look', 'talk', 'watch', 'press']),
        text: z.string().optional().describe('talk: what to say (1 to 600 characters).'),
        to: z.string().optional().describe('talk/press: who answers — field (default), app, connectome, body:<species>, mind:<n>.'),
        control: z.string().optional().describe('press: the control (pause, resume, reseed, morph, …).'),
        arg: z.string().optional().describe('press: the control\'s argument (a shape for morph).'),
        save,
        why,
      },
    },
    async (args) => ({ content: [{ type: 'text', text: await runLatticeField(lattice, args) }] }),
  );
}
