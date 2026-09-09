# Closure — iOS Share Sheet extension

Capture anything from any iOS app: share a URL / selection / screenshot / PDF to
**Closure**, add a one-line *why*, and it POSTs to your Closure capture daemon,
which normalizes and stores it. Same pipeline as everything else —
capture → normalize → store → load.

> This is a **scaffold**: real Swift you drop into an Xcode Share Extension
> target. It can't be built on Linux (no Xcode), so it ships as source + setup
> docs. There's also a zero-Xcode **Shortcuts** path below that satisfies the
> proof gate today.

## Files
- `ShareViewController.swift` — `SLComposeServiceViewController` subclass; reads the shared item, the compose text is the *why*, POSTs on **Post**.
- `CaptureClient.swift` — dependency-free `URLSession` JSON client for `POST /capture`.
- `Info.plist` — `NSExtension` config; activates for URL / text / image / file.

## The request it sends (must match `closure daemon`)
```
POST {endpoint}/capture
Content-Type: application/json

{ "kind": "url|text|screenshot|pdf",   // media hint → source.medium
  "url": "…", "text": "…",
  "why": "your one line",
  "harness": "ios-share", "os": "ios",
  "title": "…", "author": "…" }

200 → { "ok": true, "id": "…", "deduped": false, "tier": "inbox", "warnings": [] }
```
Test the daemon directly:
```bash
curl -sS -X POST http://127.0.0.1:8787/capture \
  -H 'content-type: application/json' \
  -d '{"kind":"text","text":"hello from curl","why":"smoke test","harness":"ios-share"}'
```

---

## Path A — Xcode (the real extension)

1. **Create/host app.** In Xcode, make an iOS App project (the container). A
   thin app is fine; it just hosts the extension and (optionally) lets you set
   the endpoint.
2. **Add a Share Extension target.** File → New → Target → **Share Extension**.
   Replace its generated `ShareViewController.swift` and `Info.plist` with the
   files here, and add `CaptureClient.swift` to the extension target.
3. **App Group.** On **both** targets → Signing & Capabilities → **App Groups**
   → add `group.com.closure.capture`. The extension reads the endpoint from
   `UserDefaults(suiteName:)`; have the container app write it there (or just
   rely on the `http://127.0.0.1:8787` default and reach the daemon over the
   LAN, e.g. `http://192.168.1.24:8787`).
4. **App Transport Security.** The daemon is plain `http` on your LAN, so add an
   ATS exception to the **extension's** Info.plist, e.g.:
   ```xml
   <key>NSAppTransportSecurity</key>
   <dict>
     <key>NSAllowsLocalNetworking</key><true/>
   </dict>
   ```
   (or an `NSExceptionDomains` entry for your Mac's LAN IP).
5. **Run on device.** Build the app to your iPhone, then Share → **Closure**
   from Safari/Photos/Files. The daemon (`closure daemon`) must be reachable on
   the LAN from the phone.

Limitations of the scaffold: images/PDFs are captured **by reference** (their
`file://` URL), not uploaded as bytes — the daemon stores a caption/reference
(binary upload is a future addition). LAN reachability and ATS are the usual
friction points.

---

## Path B — Shortcuts (zero Xcode, recommended for the proof gate)

An iOS Shortcut can appear in the Share Sheet and POST JSON — no build required:

1. Shortcuts app → **+** → name it "Closure", enable **Show in Share Sheet**,
   accept **URLs, Text, Images**.
2. Actions:
   - **Ask for Input** (Text, prompt "why?") → keep as `Provided Input`'s note.
   - **Text** action holding the JSON body, e.g.
     ```json
     {"kind":"url","url":"[Shortcut Input]","why":"[Ask for Input]","harness":"ios-share","os":"ios"}
     ```
     (Insert the *Shortcut Input* and *Ask for Input* magic variables where shown.)
   - **Get Contents of URL** → `http://<your-mac-ip>:8787/capture`, Method
     **POST**, Request Body **JSON** (or Headers `Content-Type: application/json`
     with the Text as the body).
3. Share a page/tweet → **Closure** → type the why → it's captured.

This is the fastest way to start the two-week proof gate without opening Xcode.
