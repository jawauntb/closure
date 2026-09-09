#!/usr/bin/env node
/**
 * Executable entry for the Closure MCP server. Speaks MCP over stdio, so all
 * diagnostics go to stderr and stdout is left to the protocol.
 */
import { startStdioServer } from './index.js';

startStdioServer().catch((err: unknown) => {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`closure MCP server failed to start: ${message}\n`);
  process.exit(1);
});
