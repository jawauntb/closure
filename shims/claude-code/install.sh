#!/usr/bin/env bash
#
# Install the Closure Claude Code shim into a target repo:
#   - copies the hook scripts to <repo>/.claude/closure/
#   - writes <repo>/.mcp.json pointing at the built closure MCP server
#   - prints the settings.json + CLAUDE.md snippets to add (never auto-merges
#     your JSON — you review and paste them)
#
# Usage:
#   ./install.sh /path/to/target-repo [/path/to/closure/store]
#
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLOSURE_ROOT="$(cd "$HERE/../.." && pwd)"
MCP_BIN="$CLOSURE_ROOT/packages/mcp-server/dist/bin.js"

TARGET="${1:-}"
STORE="${2:-$HOME/.closure/store}"

if [ -z "$TARGET" ] || [ ! -d "$TARGET" ]; then
  echo "usage: $0 /path/to/target-repo [/path/to/store]" >&2
  exit 2
fi
if [ ! -f "$MCP_BIN" ]; then
  echo "error: $MCP_BIN not found — run 'npm install && npm run build' in $CLOSURE_ROOT first." >&2
  exit 1
fi

mkdir -p "$TARGET/.claude/closure"
cp "$HERE/hooks/session-start.sh" "$TARGET/.claude/closure/session-start.sh"
cp "$HERE/hooks/capture-outputs.sh" "$TARGET/.claude/closure/capture-outputs.sh"
chmod +x "$TARGET/.claude/closure/"*.sh

# Write .mcp.json with the resolved paths substituted in.
sed -e "s#__CLOSURE_MCP_BIN__#$MCP_BIN#" -e "s#__CLOSURE_STORE__#$STORE#" \
  "$HERE/.mcp.json" > "$TARGET/.mcp.json"

echo "✓ hooks → $TARGET/.claude/closure/"
echo "✓ MCP config → $TARGET/.mcp.json  (server: $MCP_BIN, store: $STORE)"
echo
echo "Now add the hooks to $TARGET/.claude/settings.json — merge this block:"
echo "----------------------------------------------------------------------"
cat "$HERE/settings.snippet.json"
echo "----------------------------------------------------------------------"
echo
echo "And append this to $TARGET/CLAUDE.md:"
echo "----------------------------------------------------------------------"
cat "$HERE/CLAUDE.snippet.md"
echo "----------------------------------------------------------------------"
echo
echo "Make sure 'closure' is on PATH (npm link -w @closure/cli) or set CLOSURE_BIN"
echo "in the hook environment. Verify hook-event names against current Claude Code docs."
