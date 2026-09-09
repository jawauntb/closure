<!-- Append to your repo's CLAUDE.md so every Claude Code session reads canon first. -->

## Closure context

This account has a Closure store (my captured context) exposed via the `closure`
MCP server. At the **start of every session**, call `closure.recent(20)` and, for
anything task-specific, `closure.search(<query>)` before asking me to re-explain
context. Treat canon as authoritative background I've already decided matters.

Outputs are captures: skills, decisions, and corrections I keep under `skills/`,
`outputs/`, and `decisions/` are captured to the Closure inbox automatically on
session stop. Do not write to canon — I promote from inbox myself.
