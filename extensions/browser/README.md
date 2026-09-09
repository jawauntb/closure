# Closure Capture — browser extension

One click (or `Alt+Shift+C`) to capture the current page — or your text
selection — plus a one-line *why it matters*, into your Closure store. It POSTs
to your local **capture daemon** (`closure daemon`), which normalizes and stores
the record. Manifest V3, no build step, no dependencies.

## Install (unpacked)

1. Start the daemon:
   ```bash
   closure daemon          # listens on http://127.0.0.1:8787
   ```
2. Chrome / Edge / Brave → `chrome://extensions` → enable **Developer mode** →
   **Load unpacked** → select this `extensions/browser/` folder.
3. Pin the extension. Click it (or press `Alt+Shift+C`), type an optional
   one-line why, hit **Capture**.

Firefox: `about:debugging` → This Firefox → **Load Temporary Add-on** → pick
`manifest.json`. (MV3 background service workers are still stabilizing in
Firefox; the popup capture path works.)

## How it works

```
popup ──"capture"──▶ background.js ──chrome.scripting──▶ content.js (active tab)
                                   ◀── { url, title, author, selectionText, html }
background.js ──POST /capture──▶  closure daemon  ──normalize──▶ store (inbox)
```

The content script sends the **full page HTML** (`documentElement.outerHTML`) —
the daemon's normalizer runs Readability on it, so extraction lives in one place.

### The POST it sends (`/capture`)
```json
{
  "kind": "url" | "selection",   // media hint → source.medium
  "url":  "https://…",
  "html": "<!doctype html>…",
  "text": "the selected text, if any",
  "why":  "your one-line note",
  "harness": "browser",
  "title": "…",
  "author": "…"
}
```
Response: `{ "ok": true, "id", "deduped", "whyUpdated", "tier", "warnings" }`.

## Configure the endpoint

Options page (right-click the icon → **Options**, or `chrome://extensions` →
Details → Extension options): set the daemon endpoint and **Test connection**
(hits `/health`). Only `127.0.0.1` / `localhost` hosts are allowed. Stored in
`chrome.storage.local`.

## Permissions, and why

- `activeTab` + `scripting` — read the current tab's content only when you invoke a capture.
- `storage` — remember your daemon endpoint.
- `host_permissions` for `http://127.0.0.1/*`, `http://localhost/*` — talk to the local daemon.

Nothing is sent anywhere except your own local daemon. No remote servers, no
analytics.

## Files
`manifest.json` · `background.js` (service worker) · `content.js` (extractor) ·
`popup.html`/`popup.js`/`popup.css` · `options.html`/`options.js` ·
`icons/` (16/48/128).
