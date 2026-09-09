# @closure/server — Closure Pro / Cloud backend

The paid tier's backend: it serves the marketing site (`../web`), runs **Stripe
Checkout**, issues and verifies **signed license keys**, and deploys to
**Railway**. Closure is sold at two prices — **$8 / month** or **$200 once
(lifetime, all future updates included)** — and this server issues the license
the CLI and extensions verify before capturing. Your store itself stays a plain
folder of markdown you own; the license controls the software that writes into
it, not the files themselves.

Nothing here fabricates a payment or a key. Without real Stripe credentials the
billing endpoints return `503 { "error": "billing not configured" }` on
purpose.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET`  | `/api/health` | Liveness — `{ ok: true }`. |
| `POST` | `/api/checkout` | Create a Stripe Checkout Session (subscription). Body may include `email`, `success_url`, `cancel_url`. Returns `{ url }`. |
| `POST` | `/api/webhook` | Stripe webhook (raw-body signature verified). On `checkout.session.completed`, issues a license and persists it. |
| `POST` | `/api/license/verify` | Body `{ key }` → `{ valid, tier?, email? }`. |
| `GET`  | `/api/license/:key` | Same, as a GET convenience. |
| `GET`  | `/` + static | Serves `../web` (the landing page), with a placeholder if it's absent. |

### Hosted store (SPEC.md: "the store is hosted, not local")

Bearer-token auth (`Authorization: Bearer $CLOSURE_ACCESS_TOKEN`) on every route
below — missing/wrong token is a `401 { error: "unauthorized" }`. One user, no
sharing. Backed by `src/records.ts` (SQLite via `node:sqlite`, FTS5 search).

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/capture` | `{ kind, medium?, title?, body, why?, provenance }` → `{ hash, tier, created }`. Same content from any device dedupes to one row (`created:false`). |
| `POST` | `/api/promote/:hash` | Inbox → canon. |
| `POST` | `/api/demote/:hash` | Canon → inbox. |
| `GET`  | `/api/recent` | `?tier=canon\|inbox\|all&limit=25` (default tier `canon`). |
| `GET`  | `/api/search` | `?q=<query>&tier=canon\|inbox\|all&limit=25` (default tier `all`), FTS5-ranked. |
| `GET`  | `/api/records/:hash` | Full record, including `body` and parsed `provenance`. |

### License keys
Keys are **signed**, so the CLI can verify one offline (no network) while the
server also tracks issuance for revocation. Format: `CLO-<base32 payload>-<hmac>`,
where the payload encodes `{ tier, iss (issued-at), id }` and the HMAC-SHA256 is
over the payload using `LICENSE_SIGNING_SECRET`. `verifyLicenseSignature()`
checks the signature; the server additionally confirms the key is still
recognized in its store.

## Configuration — secrets live in Doppler

Secrets are **not** in this repo. They live in **Doppler** (the `prd` config).
The app only reads `process.env`, so any injector works; Doppler is the one we
use.

Env vars (see `.env.example`): `PORT`, `BASE_URL`, `STRIPE_SECRET_KEY`,
`STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_ID`, `LICENSE_SIGNING_SECRET`,
`LICENSE_DB`, `CLOSURE_ACCESS_TOKEN` (hosted-store bearer token — generate with
`openssl rand -hex 32`), `LICENSE_DB_DIR` (dir for `records.db`; defaults to
`./data`, set to the same mounted volume as `LICENSE_DB`'s directory in prod).

### Local dev with Doppler
```bash
doppler login                      # once, on your machine
doppler setup                      # reads ./doppler.yaml → project/config (prd)
npm install
npm run build
npm run dev:doppler                # = doppler run -- tsx watch src/index.ts
```
`doppler.yaml` points at `project: closure, config: prd` — adjust it if the
Closure secrets live in a different Doppler project (e.g. `shared`).

### Local dev without Doppler
```bash
cp .env.example .env               # fill in real values
npm install && npm run build && npm start
```

## Stripe setup
1. Create a **Product** with a recurring **Price**; copy the price id → `STRIPE_PRICE_ID`.
2. Copy your secret key → `STRIPE_SECRET_KEY` (store it in Doppler `prd`).
3. Add a **webhook endpoint** pointing at `https://<your-host>/api/webhook`,
   subscribe to `checkout.session.completed`, and copy its signing secret →
   `STRIPE_WEBHOOK_SECRET`.

## Deploy to Railway

Two ways to get the secrets in — pick one:

- **Doppler → Railway integration (recommended).** In Doppler, add a Railway
  integration on the `prd` config; it syncs the secrets into the Railway
  service's variables automatically. Railway then runs `npm run build` / `npm
  start` and the app reads them from `process.env`.
- **`doppler run` in the container.** Set a single `DOPPLER_TOKEN` service-token
  variable in Railway, ensure the Doppler CLI is present (add it in the
  `Dockerfile`), and use `npm run start:doppler` as the start command.

Deploy config is included: `railway.json`, `nixpacks.toml`, and a `Dockerfile`
(+ `.dockerignore`). Set the service **root** to `closure/server`. To serve the
marketing site from the same service, ship `closure/web` alongside (it's
referenced at `../web`).

> Railway's filesystem is ephemeral, so the file-based `LICENSE_DB` resets on
> redeploy. For production, point `LICENSE_DB` at a mounted volume or swap
> `src/store.ts` for Postgres — the store interface is intentionally small.
> The hosted store's `records.db` (see above) needs the same volume — set
> `LICENSE_DB_DIR` to its mount path.

Node **>= 22.5** is required (`nixpacks.toml` pins `nodejs_22`, the Dockerfile
uses `node:22-slim`) — the hosted store's `src/records.ts` uses the built-in
`node:sqlite` module, which doesn't exist before then.

## Tests
```bash
npm test    # license issuance/verification, tamper + wrong-secret rejection
```
