# Closure

**One-click context, any source, any model.**

Moving what you're looking at into a model's context is manual, every time: copy,
switch app, paste, add the one line of framing that says why it matters, repeat —
and again for the next model, because none of them share context. Closure makes
that round trip **one operation**: capture anything, add one optional line, and
it's available to every model you use.

Formally there are two maps and a composition:

```
capture : World → Store        (share sheet, browser extension, CLI, hooks)
load    : Store → Model        (MCP server)
closure = load ∘ capture

invariants:
  hash(normalize(x)) == hash(normalize(x))     -- same thing, same record (idempotent)
  canon ⊆ store, writer(canon) == {me}         -- single writer; agents read, I write
  load(canon) available to every model         -- no per-model re-explaining
  outputs ⊆ captures                           -- a harness output is a record too
  ∀ harness h: load_h(canon) ⊇ outputs_of(¬h)  -- the fixed point across harnesses
```

If the invariants hold, the tool works. They're enforced in code and checked by
tests, not left to convention.

## The four layers

1. **Capture** — an iOS Share Sheet extension and a browser extension (and the
   `closure` CLI, and harness hooks). Input is anything a share sheet hands over:
   a URL, a selection, a screenshot, a PDF, a tweet. One optional field: a single
   line from you saying *why* this matters — the most valuable byte in the system
   and the only one a model can't reconstruct.
2. **Normalize** — strip the page to clean markdown, keep the source (URL, author,
   date), resolve X links to the full post, caption screenshots. Same input →
   same content hash → no duplicate. That's the idempotence.
3. **Store** — a plain **folder of markdown**. Two tiers: *inbox* (captures land
   here automatically) and *canon* (the context doc only you write to). Promotion
   from inbox to canon is one command. Models read canon by default. Nothing is
   locked in — it's just files you own, so nothing is lost if the tool dies.
4. **Load** — an **MCP server** exposing the store to any model that speaks MCP.
   Tools: `search`, `recent`, `get`, and `send_to_chat` (discuss without
   remembering).

### Outputs are captures (the harness dimension)

A skill you build in Claude Code should be visible in Claude chat without digging
through past chats. That only works if every harness reads the same canon and
writes its outputs back to it. So an output — a skill, a decision, a correction —
is a first-class record with `kind: output` and provenance (`harness`, `path`, …).
Harness hooks capture outputs to **inbox** (never canon: you keep the pen), and a
correction promoted to canon fixes every harness at once. See
[docs/HARNESS_DIMENSION.md](docs/HARNESS_DIMENSION.md).

## Quickstart

```bash
# build the workspace
npm install && npm run build

# capture (CLI). After `npm link -w @closure/cli`, `closure` is on your PATH;
# otherwise call the built bin directly:
node packages/cli/dist/index.js capture https://example.com/post --why "leading indicator"
node packages/cli/dist/index.js capture --text "raw note" --why "why it matters"

# see what's captured, promote to canon (the single-writer step)
node packages/cli/dist/index.js recent --tier inbox
node packages/cli/dist/index.js promote <id>
node packages/cli/dist/index.js search "leading indicator"

# run the local capture daemon (the browser/iOS extensions POST to it)
node packages/cli/dist/index.js daemon        # http://127.0.0.1:8787
```

Store location: `$CLOSURE_STORE`, else `~/.closure/store`.

**Note:** If you have Bun installed, the installer will detect and use your real Node binary (Bun's node-shim doesn't support `node:sqlite`). To override the detected Node path, set the `CLOSURE_NODE` environment variable.

### Superwhisper as a native source

Every Superwhisper dictation is already a folder of `{output.wav, meta.json}` on
disk — that's context that exists. Closure treats it as a first-class source.

```bash
closure superwhisper-import              # one-shot: ingest every ready dictation
closure superwhisper-import --dry-run    # show what would land; don't write
closure superwhisper-import --watch      # daemon: ingest each new dictation as it lands
```

Each dictation lands as a `kind: source` record with `provenance.harness =
"superwhisper"`, the transcript as the body, and the source audio path
preserved under `provenance.voiceFile`. Same store as everything else, same
MCP surface — every model you touch already knows what you just said.

The recordings dir is auto-detected: iCloud (`~/Library/Mobile
Documents/iCloud~com~superwhisper~superwhisper/Documents/recordings`) first,
then the local Mac app (`~/Documents/superwhisper/recordings`). Override with
`--dir <path>` or `$SUPERWHISPER_DIR`.

### iMessage capture

`~/Library/Messages/chat.db` is probably your biggest single volume of
pre-existing personal context — years of your own thinking, already on disk.
Closure reads it read-only and treats every message as a first-class source.

```bash
closure imessage-import                                   # backfill: since last import, or all (capped)
closure imessage-import --since 2026-09-01 --limit 100     # bound a specific window
```

Each message lands as a `kind: source` record with `provenance.harness =
"imessage"`, `provenance.session` set to the thread's chat guid, and
sender/direction (`in`/`out`) carried alongside. Text only in this pass —
attachments, images, and reactions are out of scope. Reruns are safe: content
hashing dedupes, and with no `--since` given the next run starts from the
last message already captured, so a bare rerun only touches new traffic.

**Requires Full Disk Access** for the terminal you run `closure` from
(System Settings → Privacy & Security → Full Disk Access) — macOS won't let
anything read `chat.db` without it. Override the db location with `--db
<path>` or `$IMESSAGE_DB`.

**Privacy warning:** iMessage history includes intimate, personal
conversations. Records stay in `~/.closure/store` on this machine only.
Cloud sync (when it ships) will never sync raw iMessage records without
envelope encryption.

### Menu-bar quick search

`closure/apps/menubar/` is a small macOS menu-bar app: press **⌘⇧K**, a
Spotlight/Raycast-style palette opens centered on screen, type, see results
as you type, hit Enter to open the record. That's the "I pull down on my
phone and it's all there" UX applied to your Closure store — no terminal, no
re-typing what you already said once.

```bash
cd closure/apps/menubar
swift build -c release
cp -R build/ClosureMenuBar.app /Applications/   # or use the prebuilt bundle
open /Applications/ClosureMenuBar.app
```

It's a thin GUI shell: it shells out to `closure search --tier all --json`
and renders whatever comes back — the CLI stays the one source of truth for
search. See [apps/menubar/README.md](apps/menubar/README.md) for the full
build/install steps and how to grant the hotkey its Accessibility
permission.

### Licensing

Closure has a **20-capture free trial** — the first 20 `closure capture` runs on a
machine work without a license key so you can prove it's useful before paying.
After that, `closure capture` refuses until a valid key is installed. Read
commands (`search`, `recent`, `list`, `get`, `promote`) are never gated.

```bash
# buy a key at https://closure.dev/#pricing, then install it:
closure license CLO-xxxxxxxxxxxx-xxxxxxxx

# check trial usage / license state:
closure license status
```

Keys are stored at `$CLOSURE_HOME/license` (default `~/.closure/license`) or read
from `$CLOSURE_LICENSE_KEY`. Verification hits the license server
(`$CLOSURE_SERVER_URL`, default `https://closure-server-production.up.railway.app`) and caches the
result for 24 hours, so offline captures keep working for a day after the last
successful check.

### Wire the MCP server into a model

Point any MCP client (Claude Desktop, Claude Code, …) at the built server:

```json
{
  "mcpServers": {
    "closure": {
      "command": "node",
      "args": ["/absolute/path/to/closure/packages/mcp-server/dist/bin.js"],
      "env": { "CLOSURE_STORE": "~/.closure/store" }
    }
  }
}
```

The server opens the store **read-only** — a model physically cannot write canon.

### Closure and the lattice animals

The [lattice animals](https://github.com/jawauntb/lattice-animal) and Closure
call each other over MCP.

**They call Closure.** `closure daemon` serves this device's Closure as an MCP
server too: `POST http://127.0.0.1:8787/mcp` (the same read-only tools, over
Streamable HTTP). Every open lattice-animal page finds it and its minds search
your **canon** through it (never the inbox; what they keep lands in the inbox
until you promote it). A device with no daemon still works: each page carries
its own Closure in the browser. It answers this device only: loopback peer,
loopback `Host`, and allowlisted browser origins (`CLOSURE_ALLOWED_ORIGINS` adds
more; `CLOSURE_MCP=off` turns it off).

**Closure calls them.** The MCP server (stdio or `/mcp`) also has
`lattice_fields`, `lattice_ask` and `lattice_field`, so any model connected to
Closure can talk to the minds without a second connector. Add `save: true` and
the reply is filed in your inbox as an output record (`harness: lattice-animal`).
`CLOSURE_LATTICE=off` removes the tools; `CLOSURE_LATTICE_URL` points at another
deployment (or a local one, `http://127.0.0.1:3000/mcp`). See
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#closure-and-the-lattice-animals-both-directions).

### Browser extension

`extensions/browser/` — load unpacked (`chrome://extensions` → Developer mode →
Load unpacked). It POSTs to the daemon. See its README.

## Repository layout

```
closure/
  packages/
    core/         record schema, content hash, single-writer markdown store
    normalize/    any source → one markdown record (Readability, X oEmbed, OCR hook)
    mcp-server/   the load layer (search/recent/get/send_to_chat), read-only; stdio + HTTP
                  (/mcp on the daemon); lattice_* tools call the lattice animals
    cli/          the `closure` CLI + local capture daemon
  apps/
    menubar/      macOS menu-bar quick-search app (SwiftUI, shells out to the CLI)
  extensions/
    browser/      Manifest V3 capture extension
    ios-share/    iOS Share Sheet extension scaffold (+ Shortcuts path)
  web/            the marketing landing page (static)
  server/         Closure Pro/Cloud backend — Stripe + license keys (Railway/Doppler)
  docs/           ARCHITECTURE, PROOF_GATE, HARNESS_DIMENSION
  examples/       example store (canon/inbox markdown records)
```

## The record

Each capture is one markdown file with YAML-compatible frontmatter. Example:

```markdown
---
schema: "closure/record@2"
id: "c913cb090ea15d2a"
hash: "c913cb090ea15d2a…"
kind: "output"
tier: "canon"
why: "reuse this primer across harnesses"
source:
  medium: "text"
provenance:
  harness: "claude-code"
  path: "skills/thematic-primer/SKILL.md"
  captured_at: "2026-09-09T11:00:00.000Z"
---

# skill: thematic-primer
Build an investment primer from a dump.
```

Full schema and the enforcement of each invariant: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## How this breaks (read this)

- **Thin moat.** Claude in Chrome exists. Raycast, Readwise, an iOS Shortcut, and
  a Notion database already do ~70% of this. The 30% that's new is the
  single-writer canon plus the MCP load layer — a weekend for anyone who wants it.
- **The labs will eat it.** Cross-model context is what the memory teams would
  absorb the moment it matters. That's why the store is a plain folder of
  markdown: when the tool dies, nothing is lost.
- **Promotion is the bottleneck.** If moving inbox → canon is more than a flick,
  the inbox rots and models read a stale canon — the status quo, relocated.
- **Screenshots are hard.** OCR on charts comes out as noise, so charts stay
  images with a caption you write.
- **Revenue.** A personal tool with indie-app economics, not company economics.
  If the goal is never re-explaining yourself to a model again, it's worth a
  weekend. See [docs/PROOF_GATE.md](docs/PROOF_GATE.md).

## Status

The pipeline (capture → normalize → store → load), the CLI + daemon, the MCP
server, the browser extension, the iOS scaffold, and the landing page + billing
backend are built and tested (`npm test`). The proof gate — two weeks, ≥50
captures, zero re-explanations — is the next thing to run, not a claim already
made.

Build the closure. Then see if it's a business.

## License

MIT — see [LICENSE](LICENSE).
