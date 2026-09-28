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
# Clean up any existing closure wrapper from a prior install before npm link
rm -f /usr/local/bin/closure
npm link -w @closure/cli || {
  echo "  (npm link failed — you can still run: node $HERE/packages/cli/dist/index.js)"
  exit 1
}

echo "→ wiring real Node binary (Bun shim workaround)…"
# Detect the real Node binary. Bun's node-shim breaks node:sqlite.
NODE_BIN="${CLOSURE_NODE:-}"
if [ -z "$NODE_BIN" ]; then
  for candidate in /usr/local/bin/node /opt/homebrew/bin/node "$HOME/.nvm/versions/node"/*/bin/node; do
    if [ -x "$candidate" ] 2>/dev/null; then
      # Verify it's not Bun's shim by checking if it runs successfully
      if "$candidate" -e 'process.exit(0)' 2>&1 | grep -qi bun; then
        continue
      fi
      NODE_BIN="$candidate"
      break
    fi
  done
fi

# Fallback to whatever `command -v node` finds
if [ -z "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node 2>/dev/null)" || true
fi

# Verify we have a valid Node
if [ -z "$NODE_BIN" ] || ! command -v "$NODE_BIN" >/dev/null 2>&1; then
  echo "✗ Node 22+ is required, but no real Node binary found."
  echo "  Bun's node-shim does not provide node:sqlite. Install Node via:"
  echo "    brew install node@22"
  echo "    # or with nvm:"
  echo "    nvm install 22 && nvm use 22"
  echo "  Set CLOSURE_NODE env var to override the detected path."
  exit 1
fi

# Find where npm link placed the closure symlink
CLOSURE_LINK="$(npm bin -g 2>/dev/null)/closure" || CLOSURE_LINK="/usr/local/bin/closure"

# Remove the symlink and replace it with an executable wrapper
CLI_INDEX="$HERE/packages/cli/dist/index.js"
rm -f "$CLOSURE_LINK"
cat > "$CLOSURE_LINK" <<WRAPPER
#!/bin/sh
# Force real Node (not Bun's node-shim) so node:sqlite is available.
NODE_BIN="\${CLOSURE_NODE:-$NODE_BIN}"
exec "\$NODE_BIN" "$CLI_INDEX" "\$@"
WRAPPER
chmod +x "$CLOSURE_LINK"

echo "  closure → $CLOSURE_LINK"
echo "  using Node → $NODE_BIN"

STORE="${CLOSURE_STORE:-$HOME/.closure/store}"
MCP_BIN="$HERE/packages/mcp-server/dist/bin.js"

cat <<EOF

✓ Closure is built. Store: $STORE

Try it:
  closure capture https://example.com/post --why "why this matters"
  closure recent --tier inbox
  closure promote <id>
  closure search "…"
  closure daemon        # localhost capture endpoint for the browser/iOS extensions, and
                        # this device's Closure as an MCP at http://127.0.0.1:8787/mcp
                        # (lattice-animal pages on this device use it)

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
