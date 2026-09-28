/**
 * @closure/mcp-server — the load layer, public surface.
 *
 * `createServer` builds the tool set against a store you pass in.
 * `startStdioServer` is the runtime: it opens the store READ-ONLY, wires the
 * server to a stdio transport, and never writes.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Store } from '@closure/core';
import { createServer } from './server.js';
import { createMcpHttpHandler, resolveAllowedOrigins } from './http.js';
import {
  createLatticeClient,
  resolveLatticeUrl,
  type InboxSink,
  type LatticeBinding,
} from './lattice.js';

export { createServer } from './server.js';
export type { CreateServerOptions } from './server.js';
export {
  runSearch,
  runRecent,
  runGet,
  runSendToChat,
  recordTitle,
  sourceLine,
} from './server.js';

export {
  createMcpHttpHandler,
  resolveAllowedOrigins,
  isLoopbackHost,
  isLoopbackPeer,
  MCP_PATH,
  DEFAULT_ALLOWED_ORIGINS,
} from './http.js';
export type { McpHttpOptions } from './http.js';
export {
  createLatticeClient,
  resolveLatticeUrl,
  runLatticeAsk,
  runLatticeField,
  runLatticeFields,
  DEFAULT_LATTICE_URL,
} from './lattice.js';
export type { InboxSink, LatticeBinding, LatticeClient, LatticeCall } from './lattice.js';

/** The store root: env override, else ~/.closure/store. Used everywhere. */
export function resolveStoreRoot(explicit?: string): string {
  return explicit ?? process.env.CLOSURE_STORE ?? join(homedir(), '.closure', 'store');
}

export interface StartOptions {
  /** Store root override. Defaults to CLOSURE_STORE / ~/.closure/store. */
  storeRoot?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * The lattice animals as a server this one calls, from the environment, or
 * undefined when disabled (`CLOSURE_LATTICE=off`). Saving a reply
 * (`save: true`) goes through a sink that can only `capture` into the inbox;
 * the writable store is opened lazily, on the first save, so a Closure that is
 * never asked to remember never touches the disk. `CLOSURE_LATTICE_SAVE=off`
 * removes the sink altogether.
 */
export function resolveLattice(root: string, env: NodeJS.ProcessEnv = process.env): LatticeBinding | undefined {
  const url = resolveLatticeUrl(env);
  if (!url) return undefined;
  const saveOff = ['off', '0', 'false', 'no'].includes((env.CLOSURE_LATTICE_SAVE ?? '').trim().toLowerCase());
  let writer: Store | null = null;
  const capture: InboxSink | undefined = saveOff
    ? undefined
    : (input) => {
        writer ??= new Store(root);
        return writer.capture(input);
      };
  return { client: createLatticeClient({ url }), capture };
}

/**
 * The HTTP handler the local daemon mounts at /mcp: the same tools over a
 * READ-ONLY store, guarded to this device (see http.ts).
 */
export function createLocalMcpHandler(opts: StartOptions = {}) {
  const env = opts.env ?? process.env;
  const root = resolveStoreRoot(opts.storeRoot);
  const store = new Store(root, { readOnly: true });
  const lattice = resolveLattice(root, env);
  return createMcpHttpHandler({
    createServer: () => createServer({ store, lattice }),
    allowedOrigins: resolveAllowedOrigins(env),
  });
}

/**
 * Open the store read-only, build the Closure MCP server, and serve it over
 * stdio. The startup line goes to STDERR — stdout is the MCP channel and must
 * carry protocol frames only.
 */
export async function startStdioServer(opts: StartOptions = {}): Promise<void> {
  const root = resolveStoreRoot(opts.storeRoot);
  const store = new Store(root, { readOnly: true });
  const server = createServer({ store, lattice: resolveLattice(root, opts.env ?? process.env) });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`closure MCP server (read-only) serving store at ${root}\n`);
}
