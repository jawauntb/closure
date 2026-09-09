# Claude Code shim

Wires a repo so **Claude Code reads canon at session start and captures its
outputs to inbox at session stop** — the two halves that make the harness
fixed point hold: a skill built here becomes a record every other harness can
load.

## What it installs
- `.mcp.json` → the `closure` MCP server (search/recent/get/send_to_chat), so
  Claude Code can read your store.
- `.claude/closure/session-start.sh` → **SessionStart** hook: prints recent canon
  and nudges toward the MCP tools.
- `.claude/closure/capture-outputs.sh` → **Stop** hook: captures new/changed files
  under `skills/`, `outputs/`, `decisions/` to the **inbox** (never canon). Uses
  git to detect changes; idempotent, so it never duplicates.
- Snippets to add to `settings.json` (registers the hooks) and `CLAUDE.md`
  (tells Claude to call `closure.recent(20)` first).

## Install
```bash
# build closure first
cd .. && npm install && npm run build && cd -

# then wire a target repo
./install.sh /path/to/your/repo            # store defaults to ~/.closure/store
```
It copies the hooks and writes `.mcp.json`, then prints the `settings.json` and
`CLAUDE.md` snippets for you to paste (it never edits your JSON automatically).

Ensure `closure` is on PATH (`npm link -w @closure/cli` in the closure repo) or
export `CLOSURE_BIN=/abs/path/to/packages/cli/dist/index.js` in the hook env.

## The single-writer guarantee
The Stop hook only ever calls `closure capture`, which always writes to **inbox**.
Promotion to canon is a human `closure promote <id>`. So handing agents a hook
that writes never hands them the pen to canon.

> Hook event names and the SessionStart/Stop contracts move between Claude Code
> releases. Verify against the current docs before relying on these.
