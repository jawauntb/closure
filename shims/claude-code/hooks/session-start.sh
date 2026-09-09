#!/usr/bin/env bash
#
# Closure SessionStart hook — start the session with your context, not a blank
# slate. Prints the most recent canon records so they're in front of the model,
# and nudges it toward the closure MCP tools for anything deeper.
#
# The reliable read path is the `closure` MCP server (search/recent/get); this
# hook is belt-and-suspenders context injection for harnesses that show hook
# stdout at session start. Verify the hook contract against current Claude Code
# docs — hook events and output handling move month to month.
#
set -euo pipefail

CLOSURE_BIN="${CLOSURE_BIN:-closure}"

echo "## Closure — recent canon (your promoted context)"
echo
if command -v "$CLOSURE_BIN" >/dev/null 2>&1; then
  "$CLOSURE_BIN" recent 20 --tier canon 2>/dev/null \
    || echo "(no canon yet — capture something and promote it)"
else
  echo "(closure CLI not on PATH; the closure MCP server exposes search/recent/get)"
fi
echo
echo "Use the closure MCP tools (search/recent/get) before asking me to re-explain context."
