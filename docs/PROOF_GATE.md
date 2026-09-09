# Proof gate

Nothing below the gate is validated until the gate passes. Ship the MCP server
and a capture path with a folder of markdown as the store, then run it.

## The gate

Two weeks of daily use in which you:

- capture **at least 50 items**, and
- re-explain context to a model **zero times**.

If you re-explain even once, **log why** — that's a missing invariant, and the
log is the spec for the next fix. If the gate passes, decide whether anyone else
wants it. Not before.

### The harness-dimension sub-gate

Build a skill in Claude Code. Open Claude chat. Ask *"what skills exist on this
account."*
**Pass** = it answers from canon without searching past chats.
**Fail** = log which shim didn't fire (MCP not wired? hook didn't capture? not
promoted to canon?).

## Daily log

| date | captured today | running total | re-explains | note / why (if any) |
|------|:--------------:|:-------------:|:-----------:|---------------------|
| 2026-09-09 | 1 | 1 | 0 | Day 0: install.sh green, CLI on PATH, first live capture `f87d0c6ab5df8b90` (Opus 4.7 launch page). Railway deploy live at closure-server-production.up.railway.app; Stripe test webhook 200. |
| | | | | |
| | | | | |
| | | | | |
| | | | | |
| | | | | |
| | | | | |
| | | | | |
| | | | | |
| | | | | |
| | | | | |
| | | | | |
| | | | | |
| | | | | |

Each re-explain is a bug report. Capture it as a `kind: correction` record so the
fix lands in canon and every harness picks it up.

## What passing triggers

Passing means the closure holds for one user (you). The next question is
distribution, not more features: does anyone else want it? The store is already a
plain folder of markdown, so there's nothing to migrate and nothing to lose if
the answer is no.

> Build the closure. Then see if it's a business.
