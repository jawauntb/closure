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

/** The store root: env override, else ~/.closure/store. Used everywhere. */
export function resolveStoreRoot(explicit?: string): string {
  return explicit ?? process.env.CLOSURE_STORE ?? join(homedir(), '.closure', 'store');
}

export interface StartOptions {
  /** Store root override. Defaults to CLOSURE_STORE / ~/.closure/store. */
  storeRoot?: string;
}

/**
 * Open the store read-only, build the Closure MCP server, and serve it over
 * stdio. The startup line goes to STDERR — stdout is the MCP channel and must
 * carry protocol frames only.
 */
export async function startStdioServer(opts: StartOptions = {}): Promise<void> {
  const root = resolveStoreRoot(opts.storeRoot);
  const store = new Store(root, { readOnly: true });
  const server = createServer({ store });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  process.stderr.write(`closure MCP server (read-only) serving store at ${root}\n`);
}
