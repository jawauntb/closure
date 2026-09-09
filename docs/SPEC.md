# Closure — one-click context, any source, any model, any device

**Status: Proposal. Not built. Nothing below is validated until the volume gate at the bottom passes.**

## The status quo is a Galois connection with a manual closure

Right now the round trip from "thing I'm looking at" to "thing the model knows" is done by hand, every time, in every app, on every device. Long-press. Select. Copy. Switch. Paste. Add the one line of framing that says why it matters. Repeat for the next model, because the first one doesn't share context with the second. Repeat on the laptop, because the phone doesn't share context with it either.

Formally there are two maps. Capture takes something in the world and puts it in a store. Load takes something in the store and puts it in front of a model. The closure is the composition — load after capture — and the thing that makes a context system usable is that the closure is one operation, idempotent, cheap, and the same on every device I own. Today it is n operations, non-idempotent (paste the same tweet twice and you've got it twice), and different enough per platform that I skip it, which means the models run on stale context and I re-explain myself to a machine.

That's the whole product. Make the closure one click, everywhere.

## The form-factor decision

Five platforms — iOS, iPadOS, macOS, Windows, Linux — and the wrong answer is five apps. The right answer is one invariant core and the dumbest possible shim per platform.

The core is three things that don't care what device they're called from: an HTTP capture endpoint, a store, and an MCP server. The shims know exactly one thing: how to take what's on screen and POST it to the endpoint. Invariance is not achieved by writing the same app five times. It is achieved by making the platform-specific part too small to diverge.

The store is hosted, not local. This is the one place I'm choosing invariance over local-first, and I want to be explicit about it. A folder synced across five OSes means git on iOS, iCloud on Linux, or Syncthing everywhere — each of which works until it doesn't, on a phone, at 5am. A hosted store behind the same endpoint means no device needs the folder at all; the MCP server is remote and every client that speaks remote MCP reads the same canon. The escape hatch is a git export of plain markdown so nothing is captive. If the tool dies, the folder survives.

| Platform | Capture shim | Cost | Notes |
|---|---|---|---|
| iOS / iPadOS | Shortcuts share-sheet action → POST | Zero native code | PWA share-target is unsupported on iOS, so Shortcuts is the shim, not a fallback |
| macOS | Shortcuts share-sheet action + browser extension | Zero native code | Same Shortcut as iOS, synced via iCloud |
| Windows | Browser extension + CLI (`closure "note" < clipboard`) bound to a hotkey | One script | AutoHotkey or PowerToys for the key |
| Linux | Browser extension + same CLI bound to a hotkey | One script | sxhkd / whatever the WM has |
| All | Browser extension (Chrome / Firefox / Safari) | One extension | Covers every desktop browser; the highest-leverage shim |
| All | PWA for inbox → canon promotion | One web UI | Swipe on phone, keyboard on desktop, same code |

Two shims cover most of it: the Shortcut (all of Apple) and the browser extension (all desktops). The CLI exists so that a terminal on Linux is a first-class capture surface, not a second-class one.

## What we are building

1. **Capture** — any shim above. Input is whatever the platform can hand over: a URL, a selection, a screenshot, a PDF, a tweet, stdin. One optional field: a single line from me saying why this matters. That line is the most valuable byte in the system and the only one a model can't reconstruct.
2. **Normalize** — the endpoint strips the page to text, keeps the source (URL, author, date, app, device), OCRs screenshots, resolves X links to the full post rather than the truncated card. Output is one markdown record with a stable content hash. Same input from any device, same hash, no duplicate. That's the idempotence, and it's what makes five shims one system.
3. **Store** — two tiers. *Inbox* is where captures land automatically. *Canon* is the context doc — the one I already decided only I write to. Promotion from inbox to canon is a swipe in the PWA, not a form. Models read canon by default and inbox only when asked. This preserves the rule that matters: agents read, I write.
4. **Load** — a remote MCP server over streamable HTTP, exposing the store to any client that speaks it (Claude, and whichever of the others do this month). Two verbs: `search(query)` and `recent(n)`. Plus one shortcut that bypasses the store: "send to current chat," for when I don't want it remembered, I want it discussed.

```
capture_p : World → Store        for every platform p   (shim → POST /capture)
load      : Store → Model                                (remote MCP)
closure_p = load ∘ capture_p

invariants:
  hash(normalize(x)) == hash(normalize(x))       -- same thing, same record, any device
  closure_ios == closure_mac == closure_linux    -- shims differ, closure doesn't
  canon ⊆ store, writer(canon) == {me}           -- single writer holds
  load(canon) available to every model           -- no per-model re-explaining
  export(store) == folder of markdown            -- nothing captive
```

The code block is the spec. The second invariant is the new one, and it's the one that decides the form factor: if the closure differs by platform, the shim did too much.

## What we are not doing

We are not building native apps. We are not building a chat client. We are not building memory for the models — they have memory; the problem is that each one's memory is a silo and none of it is mine. We are not letting agents write to canon. We are not summarizing on capture — summaries are lossy and the model can summarize at read time with the question in hand. We are not syncing a folder across devices; the store is the sync. We are not supporting every app on day one; the share sheet and the browser cover most of them for free.

## Why this is the right shape

Put simply, the value is not in the capture — that's a share sheet and a scraper — it's in the store having one writer, many readers, and one address. Every lab is building memory that lives inside their product, on their surfaces. Nobody is building the context that lives with the user and follows them across products and devices, because no lab benefits from that. The user does. That's the wedge, and it's also the ceiling (see below).

## How this breaks

- **Thin moat.** Claude in Chrome exists. Every model has a share-sheet path. Raycast, Readwise, a Shortcut, and a Notion database already do 70% of this today. The 30% that's new is the single-writer canon plus the remote MCP layer, and that's a weekend for anyone who wants it. Do not confuse "I want this badly" with "this is defensible."
- **The labs will eat it.** Cross-model, cross-device context is exactly what the memory teams at every lab absorb the moment it matters. Best case, this is a feature they ship in a year. The git export is the hedge.
- **Shortcuts are brittle.** Apple changes the share sheet, the Shortcut breaks, and I don't find out until a capture silently fails on the train. Mitigation: the endpoint returns a visible receipt, and the PWA shows a "last capture" timestamp per device.
- **Remote MCP support is uneven.** Clients differ in whether they support remote servers, auth, and which transport. The endpoint is plain HTTP so a client that can't speak MCP can still `curl` it, but that's a worse closure.
- **Hosted means I run a server.** A store that holds everything I read and why is a store worth securing. Auth on the endpoint, one user, no sharing, backups to the same git export. If I'm not willing to run it, this becomes a local folder and the invariance argument above loses.
- **The single-writer rule is the bottleneck.** If promotion to canon takes more than a swipe, the inbox rots and the models read a canon from three weeks ago. Same failure as the status quo, relocated to a nicer UI.
- **Screenshots are hard.** OCR on dark-mode X screenshots is fine; OCR on charts is not. Charts stay as images with a caption I write.
- **Revenue.** A personal tool with a plausible small-product path — indie-app economics, not company economics. If the goal is getting rich, this is the wrong instrument. If the goal is never re-explaining yourself to a model again, on any device, build it this weekend.

## Proof gate

Ship the endpoint, the remote MCP server, the Shortcut, and the browser extension. Skip the CLI and the PWA for the gate; promote from a plain list. The gate: two weeks of daily use across phone and at least two desktops, at least 50 captures, zero re-explaining context to a model, and no capture that worked on one device and failed on another. A device-specific failure is a shim doing too much — log it, shrink the shim. If the gate passes, decide whether anyone else wants it. Not before.

Build the closure once. Let the shims be stupid.
