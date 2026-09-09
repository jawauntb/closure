# Example store

An illustrative Closure store — the exact on-disk format the tool reads and
writes. These files were produced by the `closure` CLI (not hand-written), so
they match `packages/core/src/store.ts`'s `serialize()` byte for byte.

```
store/
  canon/   records I promoted (models read this by default)
  inbox/   captures + harness outputs that land automatically
```

What's here:
- `canon/…` — a **source** capture (a market note), promoted to canon, with a
  `why` and `browser` provenance.
- `inbox/…` — a **harness output** (`kind: output`) built in `claude-code` with a
  repo `path`, and a **correction** (`kind: correction`). Both sit in inbox
  until promoted — hooks write to inbox, never canon.

Point the tools at it to explore:

```bash
CLOSURE_STORE=$(pwd)/store node ../packages/cli/dist/index.js recent --tier all
CLOSURE_STORE=$(pwd)/store node ../packages/cli/dist/index.js search inventories
```

The records are illustrative; delete the directory and capture your own.
