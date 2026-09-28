# Architecture

Closure is four layers over one store. The store is the fixed point; everything
else is a shim onto it.

```mermaid
flowchart LR
  subgraph Capture
    SS[iOS Share Sheet]
    BX[Browser extension]
    CLI[closure CLI]
    HK[Harness hooks]
  end
  SS -->|POST /capture| D[capture daemon]
  BX -->|POST /capture| D
  HK -->|closure capture| N
  CLI --> N[normalize]
  D --> N
  N -->|CaptureInput| ST[(store: folder of markdown)]
  ST --- INBOX[inbox/]
  ST --- CANON[canon/]
  INBOX -->|promote = me| CANON
  MCP[MCP server, read-only] -->|search/recent/get| ST
  M1[Claude] --> MCP
  M2[ChatGPT / Codex / …] --> MCP
```

ASCII fallback:

```
capture (share sheet | browser | CLI | hooks)
   → normalize (strip to markdown, keep provenance, stable hash)
      → store   inbox/   --promote(me)-->   canon/     (plain markdown files)
         → load  MCP server (read-only)  → any model
```

## Layer 1 — Capture

Four entry points, one shape. The share sheet and browser extension POST to a
localhost **capture daemon** (`closure daemon`); the CLI and harness hooks call
`closure capture` directly. Every path ends in a `RawInput` handed to normalize.

The one field that matters and can't be reconstructed is the **why** — a single
line of framing. Everything else (source, author, date, harness) is metadata a
machine could in principle recover; the why is yours.

## Layer 2 — Normalize (`@closure/normalize`)

Turns a `RawInput` into a deterministic `CaptureInput`:

- HTML → markdown via Readability (main content only) + Turndown.
- X/Twitter links → the full post via the public oEmbed endpoint (not the
  truncated card).
- Screenshots → kept as an image with your caption (no OCR by default: charts
  OCR to noise). An OCR hook is injectable for text-screenshot workflows.
- PDFs → text via `pdftotext` if installed, else a reference.

Network and OCR are best-effort and injectable, so the pipeline is testable
offline and degrades to a caption rather than losing the capture.

## Layer 3 — Store (`@closure/core`)

A plain folder:

```
<root>/
  inbox/<id>.md     captures + harness outputs land here automatically
  canon/<id>.md     the context doc; only I write here (promotion)
```

`<id>` is the first 16 hex chars of the record's sha256 content hash. Files are
markdown with YAML-compatible frontmatter (scalars JSON-encoded so any character
round-trips, and it stays hand-editable).

### The record schema (`closure/record@2`)

| field | meaning |
|---|---|
| `kind` | role: `source` \| `output` \| `correction` \| `decision` |
| `why` | the one line from me (optional) |
| `source.medium` | `url`\|`selection`\|`screenshot`\|`pdf`\|`tweet`\|`text` (for sources) |
| `source.{url,author,date,title}` | media provenance |
| `provenance.{human,harness,model,session,device,os,path}` | the collapse: sessions/devices/OSes/humans/harnesses are metadata, not cases |
| `provenance.captured_at` | ISO 8601 capture time |
| `tier` | `inbox` \| `canon` |

### How each invariant is enforced in code

- **Idempotence** — `contentHash(input)` = sha256 over `kind + medium +
  canonicalUrl + path + normalizedBody`. It deliberately excludes `why`,
  timestamp, and the rest of provenance, so the same content captured twice (even
  with a different why, even from a different harness) yields the same `id`. A
  re-capture with a new why updates it in place; it never duplicates.
  URL canonicalization drops tracking params and unifies `x.com`/`twitter.com`,
  so trivially-different links to the same thing collapse.
- **Single writer** — `capture()`, `promote()`, `demote()` are the only mutators,
  and they throw when the store was constructed with `{ readOnly: true }`. The
  **load layer constructs the store read-only**, so a model calling a writer gets
  an exception, not a silent canon edit. The rule holds by construction.
- **outputs ⊆ captures** — an output is just a record with `kind: output`. Harness
  hooks capture to **inbox** (they never call `promote`), so handing agents the
  pen doesn't touch canon.
- **Fixed point** — because identity excludes harness/provenance, the same output
  produced in two harnesses dedupes to one record; once promoted, it's in canon
  for every harness's `load`.

## Layer 4 — Load (`@closure/mcp-server`)

An MCP stdio server, opened over a read-only store. Four tools:

- `search(query, tier?, limit?)` — default tier `canon`.
- `recent(n?, tier?)`.
- `get(id)` — full body with a provenance header (surfaces `via <harness>` and
  `path`, so a model sees where a record came from).
- `send_to_chat(url?|text?, note?)` — normalizes inline and returns the markdown
  **without storing anything**. "Discuss, don't remember."

## Transports & wiring

- **Capture daemon** (`closure daemon`) — `POST /capture` (JSON `{kind, url, html,
  text, why, harness, path, model, session, device, os, title, author}`; legacy
  `note`/`app` accepted), `GET /health`, `GET /recent`. Loopback-bound, CORS open
  for localhost dev tools. It is the single writer for extension captures.
- **MCP** — the `.mcp.json` snippet in the top-level README (stdio), or
  `POST http://127.0.0.1:8787/mcp` (Streamable HTTP, served by the daemon; see
  below).
- **Harness hooks** — see [HARNESS_DIMENSION.md](HARNESS_DIMENSION.md).

## Closure and the lattice animals, both directions

Closure is an MCP **server** (above) and, for the lattice animals, an MCP
**client**. The lattice animals (github.com/jawauntb/lattice-animal) are the
other half: an MCP server (`ask_the_minds`, `list_fields`,
`field_look|talk|press|watch`) whose pages each carry their own Closure.

**Lattice animal → Closure (the device's own load layer).**
`closure daemon` also serves `POST /mcp`, the same tools over the same
**read-only** store, stateless (one JSON-RPC message per POST, JSON reply). A
lattice-animal page on this device finds it (`GET /health` says `"mcp": "/mcp"`)
and calls it; on a device with no daemon the page uses its own copy
(`public/closure-local.js` in that repo: IndexedDB, the same `closure/record@2`
schema and the same content hash, so ids agree). Canon is private, so `/mcp` is
stricter than the capture routes:

1. the peer must be loopback (the daemon may listen on the LAN for an iPhone's
   `/capture`; canon is never served there);
2. the `Host` header must be a loopback name (DNS rebinding);
3. a browser `Origin`, when present, must be allowlisted (the lattice-animal
   site and `localhost:3000` by default; `CLOSURE_ALLOWED_ORIGINS` adds more).
   CORS is echoed for those origins only, never `*`, and Private Network Access
   preflights are answered. Non-browser clients send no `Origin` and pass.

`CLOSURE_MCP=off` turns the endpoint off. Tests: `http.test.ts`,
`run.test.ts` → *the daemon is this device's Closure*.

**Closure → lattice animal (Closure calls the minds).** The stdio and HTTP
servers register three more tools when the lattice is enabled (the default):

- `lattice_fields()` — the live fields open to agents.
- `lattice_ask(question, to?, save?, why?)` — `ask_the_minds`.
- `lattice_field(field, action, text?, to?, control?, arg?, save?, why?)` —
  `field_look|talk|watch|press` on one instance.

`CLOSURE_LATTICE=off` removes them; `CLOSURE_LATTICE_URL` points at another
deployment (https, or http to loopback). A reply is remembered only with
`save: true`, and then only as `kind: output`, `provenance.harness:
lattice-animal`, in the **inbox** (outputs are captures; hooks-style, never
canon). The write goes through an `InboxSink` that can `capture` and nothing
else, opened lazily, so the load layer's store handle stays read-only and
`writer(canon) == {me}` still holds. `CLOSURE_LATTICE_SAVE=off` removes the
sink. Tests: `lattice.test.ts`.
