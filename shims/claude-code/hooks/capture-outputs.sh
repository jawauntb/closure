#!/usr/bin/env bash
#
# Closure Stop hook — "outputs are captures". When a Claude Code session ends,
# capture the files it created or changed under skills/, outputs/, decisions/
# into the Closure INBOX (never canon — you keep the pen; promotion is manual).
#
# Idempotent: capture hashes over kind+path+body, so re-running never duplicates.
# Detection is via git (tracked-changed + untracked) so it needs no session
# bookkeeping. Best-effort: any failure is swallowed so it never blocks a stop.
#
# Verify the Stop hook contract + $CLAUDE_PROJECT_DIR against current Claude Code
# docs before relying on it.
#
set -euo pipefail

CLOSURE_BIN="${CLOSURE_BIN:-closure}"
REPO="${CLAUDE_PROJECT_DIR:-$(pwd)}"

command -v "$CLOSURE_BIN" >/dev/null 2>&1 || exit 0
cd "$REPO" 2>/dev/null || exit 0
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0

# Record kind by directory: decisions/ → decision, everything else → output.
kind_for() {
  case "$1" in
    decisions/*) echo "decision" ;;
    *) echo "output" ;;
  esac
}

# Porcelain lines look like "XY path" or "R  old -> new"; take the final path.
# --untracked-files=all expands wholly-untracked directories to their files.
git status --porcelain --untracked-files=all -- skills outputs decisions 2>/dev/null | while IFS= read -r line; do
  path="${line:3}"
  path="${path##* -> }"
  [ -n "$path" ] && [ -f "$path" ] || continue
  "$CLOSURE_BIN" capture \
    --kind "$(kind_for "$path")" \
    --harness claude-code \
    --path "$path" \
    --text "$(cat "$path")" \
    --why "auto-captured on session stop" \
    >/dev/null 2>&1 || true
done

exit 0
