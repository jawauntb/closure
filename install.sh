#!/usr/bin/env bash
#
# Closure — one-step local setup. Builds the workspace, puts `closure` on your
# PATH, and prints how to wire the MCP server and browser extension.
#
#   ./install.sh
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

echo "→ installing dependencies…"
npm install

echo "→ building packages…"
npm run build

echo "→ linking the closure CLI onto your PATH…"
npm link -w @closure/cli || {
  echo "  (npm link failed — you can still run: node $HERE/packages/cli/dist/index.js)"
}

STORE="${CLOSURE_STORE:-$HOME/.closure/store}"
MCP_BIN="$HERE/packages/mcp-server/dist/bin.js"

cat <<EOF

✓ Closure is built. Store: $STORE

Try it:
  closure capture https://example.com/post --why "why this matters"
  closure recent --tier inbox
  closure promote <id>
  closure search "…"
  closure daemon        # localhost capture endpoint for the browser/iOS extensions

Wire it into an MCP client (Claude Desktop / Code) — add to your MCP config:
  {
    "mcpServers": {
      "closure": {
        "command": "node",
        "args": ["$MCP_BIN"],
        "env": { "CLOSURE_STORE": "$STORE" }
      }
    }
  }

Browser extension: chrome://extensions → Developer mode → Load unpacked →
  $HERE/extensions/browser

Claude Code shim (read canon + capture outputs):
  $HERE/shims/claude-code/install.sh /path/to/your/repo
EOF
