# Closure — marketing site

A static, self-contained marketing landing page for **Closure** — one-click
context, any source, any model.

## Files

```
web/
├── index.html   Page markup and content (all copy lives here)
├── styles.css   Hand-written CSS design system (dark-first, light-mode aware)
├── app.js       Vanilla JS: theme toggle, copy-to-clipboard, FAQ accordion,
│                scroll reveal, mobile nav, and the Pro checkout button
└── assets/
    ├── logo.svg      Mark used in the nav and footer (inline SVG, currentColor)
    └── favicon.svg   Browser tab icon
```

No build step, no bundler, no package manager. Open `index.html` directly in
a browser, or serve the folder with any static file server.

## External dependencies

Only two third-party hosts are used, both allowed by design:

- `https://fonts.googleapis.com` / `https://fonts.gstatic.com` — Inter (UI
  copy) and JetBrains Mono (terminal/code blocks), loaded via `<link>` tags
  in `index.html`.

Everything else — layout, color system, icons (inline SVG), interactivity —
is local to this folder. The page works fully offline once fonts are cached,
and degrades gracefully (system font fallback) if the fonts request fails.

## Theming

`styles.css` defines a light palette on `:root`, overridden under
`@media (prefers-color-scheme: dark)` for users with no explicit
preference, and again under `:root[data-theme="dark"]` / `[data-theme="light"]`
so the manual toggle (top right of the nav) always wins. The choice is
persisted to `localStorage` (guarded with try/catch) by `app.js`.

## The `/api/checkout` endpoint

The "Get Pro" button on the pricing section POSTs JSON to `/api/checkout`
and expects `{ "url": "..." }` back, then redirects the browser there. This
endpoint does not exist in this static folder — it's a placeholder for
whatever backend eventually serves the site. If the request 404s, errors,
or the response is malformed, the button falls back to scrolling to the
`#waitlist` anchor in the footer (or a `mailto:` link if that anchor isn't
found).

## Content accuracy

Copy sticks to the product as specified: capture → normalize → store → load,
the Inbox/Canon split, the CLI verbs (`capture`, `promote`, `search`,
`recent`, `get`, `daemon`, `serve`), the MCP tools (`search`, `recent`,
`get`, `send_to_chat`), and the two pricing tiers (Local — free; Closure
Pro/Cloud — $8/mo placeholder). Nothing beyond what was specified is claimed
as a shipped feature.
