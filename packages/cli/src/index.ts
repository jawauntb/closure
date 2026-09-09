#!/usr/bin/env node
/**
 * The `closure` bin. The only place that touches the real process; all logic
 * lives in run(). Daemon/serve commands keep the event loop alive by not
 * resolving until their server closes, so the exit here happens naturally.
 */
import { run } from './run.js';

run(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    process.stderr.write(`fatal: ${(err as Error).message}\n`);
    process.exit(1);
  });
