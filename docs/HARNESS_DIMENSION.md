# Closure — the harness dimension

**Ruling: harnesses get different shims, not different treatment. Outputs are captures.**

The space is n models × m harnesses × x sessions × y devices × z OSes × q humans × f outputs × u artifacts.
We do not enumerate it. We give every record one schema with provenance, and we make the store the fixed point.

## Record schema (the whole collapse)

```yaml
id: <content-hash>
kind: source | output | correction | decision      # what it is
body: <markdown>
why: <one line from me, optional>                   # the byte a model can't reconstruct
source:                                             # for kind:source — the media origin
  medium: url | selection | screenshot | pdf | tweet | text
  url / author / date / title
provenance:
  human: jawaun                                     # q=1 for now
  harness: claude-code | claude-chat | chatgpt | codex | manual | browser | ios-share
  model: <model string if known>
  session: <harness session id if available>
  device: <hostname or phone name>
  os: ios | ipados | macos | windows | linux
  path: <repo path, for outputs>
  captured_at: <iso8601>
tier: inbox | canon
```

(As built, the media origin lives under `source:` and the rest under
`provenance:` — same collapse, two small maps.)

## Two new invariants

```
outputs ⊆ captures                      -- anything a harness produces is a record
∀ harness h: load_h(canon) ⊇ outputs_of(all other harnesses)   -- fixed point
```

The second is the test: a skill built in Code must be visible in chat without
searching past chats. If it isn't, a shim is missing.

**Enforced in code.** Identity (`contentHash`) is over `kind + medium + url +
path + body` and excludes provenance, so the same output from two harnesses is
one record. The store's writers throw when read-only, and hooks only ever
`capture` (→ inbox), never `promote`. Tests: see
`packages/core/src/store.test.ts` → *invariant: outputs ⊆ captures*.

## Harness shims

| Harness | Reads canon via | Writes outputs via |
|---|---|---|
| Claude Code | remote/local MCP in `.mcp.json` + a `CLAUDE.md` line: "call `closure.recent(20)` at session start" | `SessionStart`/`Stop` hooks that `closure capture --kind output` new files under `skills/`, `outputs/`, `decisions/` → **inbox** |
| Claude chat | the same MCP as a connector | manual share-sheet capture of artifacts (no hook surface) |
| Codex | `AGENTS.md` line pointing at the same MCP / a `closure recent` CLI call | wrapper script on session end |
| ChatGPT | MCP connector where supported, else paste | manual |

A ready-to-use Claude Code shim ships in [`shims/claude-code/`](../shims/claude-code/):
a `.mcp.json`, a `CLAUDE.md` snippet, and `SessionStart`/`Stop` hook scripts that
capture new/changed files under `skills/`, `outputs/`, `decisions/` to **inbox**.
Verify the exact hook and MCP config against current Claude Code docs before
wiring — these move monthly.

## What we are not doing

No per-harness canon forks. No auto-promotion to canon from any harness — hooks
write to **inbox only**. No multi-human; q=1 and the single-writer rule holds. No
summarizing outputs on capture.

## Corrections are records too

A miss like "sugar hasn't moved" becomes a `kind: correction` record:
"before calling anything cheap, force a live 52-week-range check." Every harness
loads it. A rubric fix that lives in one skill file is a fix in one harness. A
correction in canon is a fix in all of them.

## Proof gate

Build a skill in Claude Code. Open Claude chat. Ask "what skills exist on this account."
**Pass** = it answers from canon without searching past chats.
**Fail** = log which shim didn't fire.
