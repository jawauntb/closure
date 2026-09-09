// src/app.ts
//
// Builds the Express app. Kept separate from index.ts so tests can import
// the app without binding to a port.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import express, { type Express, type NextFunction, type Request, type Response } from "express";
import Stripe from "stripe";
import { issueLicense, verifyLicenseSignature, type LicenseTier } from "./license.js";
import * as store from "./store.js";
import * as records from "./records.js";
import type { Tier } from "./records.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// The marketing site lives one level up, in closure/web. In a Railway
// deploy of just closure/server, this directory should be shipped alongside
// (see README) — if it's missing (e.g. very early in the project, or a
// server-only checkout) we serve a small placeholder instead of crashing.
const WEB_DIR = join(__dirname, "..", "..", "web");

function baseUrl(): string {
  return process.env.BASE_URL || `http://localhost:${process.env.PORT || 8080}`;
}

function getStripe(): Stripe | null {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  // apiVersion pinned to a recent, stable Stripe API version.
  return new Stripe(key, { apiVersion: "2024-06-20" });
}

interface TierConfig {
  priceEnv: "STRIPE_PRICE_ID" | "STRIPE_LIFETIME_PRICE_ID";
  mode: "subscription" | "payment";
}

const TIER_CONFIG: Record<LicenseTier, TierConfig> = {
  monthly: { priceEnv: "STRIPE_PRICE_ID", mode: "subscription" },
  lifetime: { priceEnv: "STRIPE_LIFETIME_PRICE_ID", mode: "payment" },
};

function parseTier(input: unknown): LicenseTier | { error: string } {
  if (input === undefined || input === null || input === "") return "monthly";
  if (input === "monthly" || input === "lifetime") return input;
  return { error: `unknown tier '${String(input)}' — must be 'monthly' or 'lifetime'` };
}

export function createApp(): Express {
  const app = express();

  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  // --- Stripe Checkout ------------------------------------------------------
  app.post("/api/checkout", express.json(), async (req: Request, res: Response) => {
    const parsed = parseTier(req.body?.tier);
    if (typeof parsed !== "string") {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const tier: LicenseTier = parsed;
    const cfg = TIER_CONFIG[tier];

    const stripe = getStripe();
    const priceId = process.env[cfg.priceEnv];
    if (!stripe || !priceId) {
      res.status(503).json({ error: `billing not configured for ${tier}` });
      return;
    }

    try {
      const base = baseUrl();
      const email =
        typeof req.body?.email === "string" && req.body.email.length > 0
          ? (req.body.email as string)
          : undefined;

      const session = await stripe.checkout.sessions.create({
        mode: cfg.mode,
        line_items: [{ price: priceId, quantity: 1 }],
        success_url:
          (req.body?.success_url as string | undefined) ||
          `${base}/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: (req.body?.cancel_url as string | undefined) || `${base}/#pricing`,
        customer_email: email,
        // Metadata so the webhook can recover the tier even if Stripe changes
        // how modes map. session.mode also tells us, but this is explicit.
        metadata: { closure_tier: tier },
      });

      res.json({ url: session.url });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("checkout session creation failed:", err);
      res.status(500).json({ error: "failed to create checkout session" });
    }
  });

  // --- Stripe webhook -------------------------------------------------------
  // MUST use the raw body for signature verification. This route is
  // registered with express.raw() (not express.json()) so the body reaching
  // stripe.webhooks.constructEvent is the exact bytes Stripe signed.
  app.post(
    "/api/webhook",
    express.raw({ type: "application/json" }),
    async (req: Request, res: Response) => {
      const stripe = getStripe();
      const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
      if (!stripe || !webhookSecret) {
        res.status(503).json({ error: "billing not configured" });
        return;
      }

      const signature = req.headers["stripe-signature"];
      if (!signature || Array.isArray(signature)) {
        res.status(400).json({ error: "missing stripe-signature header" });
        return;
      }

      let event: Stripe.Event;
      try {
        event = stripe.webhooks.constructEvent(req.body as Buffer, signature, webhookSecret);
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error("webhook signature verification failed:", err);
        res.status(400).json({ error: "invalid signature" });
        return;
      }

      if (event.type === "checkout.session.completed") {
        const session = event.data.object as Stripe.Checkout.Session;
        const email = session.customer_details?.email || session.customer_email;

        if (!email) {
          // eslint-disable-next-line no-console
          console.error("checkout.session.completed with no customer email; cannot issue license");
        } else {
          try {
            const tier = tierFromSession(session);
            const { key, payload } = issueLicense({ email, tier });
            await store.put({
              key,
              email,
              tier: payload.tier,
              issuedAt: payload.iss,
              stripeCustomerId:
                typeof session.customer === "string" ? session.customer : session.customer?.id,
              // Only recurring subscriptions carry a subscription id; lifetime
              // one-time payments do not.
              stripeSubscriptionId:
                typeof session.subscription === "string"
                  ? session.subscription
                  : session.subscription?.id,
              stripeSessionId: session.id,
            });

            // eslint-disable-next-line no-console
            console.log(`issued ${tier} license ${key} for ${email}`);
          } catch (err) {
            // eslint-disable-next-line no-console
            console.error("failed to issue/persist license after checkout:", err);
          }
        }
      }

      res.json({ received: true });
    },
  );

  // Everything below can use normal JSON body parsing.
  app.use(express.json());

  // --- License verification --------------------------------------------------
  app.post("/api/license/verify", async (req: Request, res: Response) => {
    const key = req.body?.key;
    if (typeof key !== "string" || key.length === 0) {
      res.status(400).json({ error: "body must include a string 'key'" });
      return;
    }
    res.json(await checkLicense(key));
  });

  app.get("/api/license/:key", async (req: Request, res: Response) => {
    res.json(await checkLicense(req.params.key));
  });

  // Post-checkout lookup: the /success page polls this with the Stripe
  // session_id from the URL query. Returns { key, tier } once the webhook
  // has fired and persisted the record; 404 while we're still waiting on it.
  app.get("/api/license/by-session/:id", async (req: Request, res: Response) => {
    const record = await store.bySessionId(req.params.id);
    if (!record) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.json({ key: record.key, tier: record.tier });
  });

  async function checkLicense(
    key: string,
  ): Promise<{ valid: boolean; tier?: string; email?: string }> {
    const result = verifyLicenseSignature(key);
    if (!result.valid) {
      return { valid: false };
    }
    // Signature is good; also confirm the server actually issued (and still
    // recognizes) this key, in case it was later revoked. If the store has
    // no record (e.g. a different signing secret's environment), fall back
    // to trusting the offline-verifiable payload, matching how a fully
    // offline CLI would treat it.
    const record = await store.get(key);
    if (record) {
      return { valid: true, tier: record.tier, email: record.email };
    }
    return { valid: true, tier: result.payload.tier, email: result.payload.email };
  }

  // --- Hosted store (SPEC.md §"What we are building") -----------------------
  // "The store is hosted, not local." One user, bearer-token auth on every
  // route below. Missing/wrong token -> 401. Billing/marketing/license routes
  // above and below this block stay open on purpose.
  app.post("/api/capture", requireAuth, (req: Request, res: Response) => {
    const body = req.body ?? {};
    const kind = typeof body.kind === "string" && body.kind ? body.kind : undefined;
    const captureBody = typeof body.body === "string" && body.body ? body.body : undefined;
    if (!kind || !captureBody) {
      res.status(400).json({ error: "body must include string 'kind' and 'body'" });
      return;
    }
    const medium = typeof body.medium === "string" ? body.medium : undefined;
    const title = typeof body.title === "string" ? body.title : undefined;
    const why = typeof body.why === "string" ? body.why : undefined;
    const provenance = body.provenance && typeof body.provenance === "object" ? body.provenance : {};
    const hash = records.contentHash({ kind, medium, title, body: captureBody, why });
    const { tier, created } = records.insertRecord({
      hash,
      kind,
      medium,
      title,
      body: captureBody,
      why,
      provenance,
    });
    res.json({ hash, tier, created });
  });

  app.post("/api/promote/:hash", requireAuth, (req: Request, res: Response) => {
    const rec = records.promote(req.params.hash);
    if (!rec) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.json({ hash: rec.hash, tier: rec.tier, promoted_at: rec.promoted_at });
  });

  app.post("/api/demote/:hash", requireAuth, (req: Request, res: Response) => {
    const rec = records.demote(req.params.hash);
    if (!rec) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.json({ hash: rec.hash, tier: rec.tier });
  });

  app.get("/api/recent", requireAuth, (req: Request, res: Response) => {
    const tier = parseTierQuery(req.query.tier);
    const limit = parseLimitQuery(req.query.limit);
    res.json(records.recentByTier(tier, limit));
  });

  app.get("/api/search", requireAuth, (req: Request, res: Response) => {
    const q = typeof req.query.q === "string" ? req.query.q : "";
    if (!q.trim()) {
      res.json([]);
      return;
    }
    // Search defaults to 'all' tiers (unlike /api/recent's 'canon' default) —
    // a fresh capture that hasn't been promoted yet should still be findable.
    const tier = parseTierQuery(req.query.tier, "all");
    const limit = parseLimitQuery(req.query.limit);
    res.json(records.search(q, tier, limit));
  });

  app.get("/api/records/:hash", requireAuth, (req: Request, res: Response) => {
    const rec = records.getByHash(req.params.hash);
    if (!rec) {
      res.status(404).json({ error: "not_found" });
      return;
    }
    res.json(rec);
  });

  // Post-checkout landing page — this MUST be declared before the static
  // marketing fallback so `/success` isn't shadowed by index.html.
  app.get("/success", (req: Request, res: Response) => {
    const sessionId = typeof req.query.session_id === "string" ? req.query.session_id : "";
    res.type("html").send(successHtml(sessionId));
  });

  // --- Marketing site / static assets ---------------------------------------
  if (existsSync(WEB_DIR)) {
    app.use(express.static(WEB_DIR));
    app.get("/", (_req: Request, res: Response) => {
      const indexPath = join(WEB_DIR, "index.html");
      if (existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.type("html").send(placeholderHtml());
      }
    });
  } else {
    app.get("/", (_req: Request, res: Response) => {
      res.type("html").send(placeholderHtml());
    });
  }

  return app;
}

// Bearer-token auth for the hosted-store routes. One user, no sharing (per
// SPEC.md: "Auth on the endpoint, one user, no sharing"). Constant-time
// comparison so a timing side-channel can't leak the token byte-by-byte.
function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const expected = process.env.CLOSURE_ACCESS_TOKEN;
  const header = req.headers.authorization;
  const provided = header?.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
  if (!expected || !provided || !safeTokenEqual(provided, expected)) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  next();
}

function safeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function parseTierQuery(raw: unknown, fallback: Tier | "all" = "canon"): Tier | "all" {
  return raw === "canon" || raw === "inbox" || raw === "all" ? raw : fallback;
}

function parseLimitQuery(raw: unknown): number {
  const n = typeof raw === "string" ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : 25;
}

function tierFromSession(session: Stripe.Checkout.Session): LicenseTier {
  const meta = session.metadata?.closure_tier;
  if (meta === "monthly" || meta === "lifetime") return meta;
  // Fallback: infer from Stripe's session mode. subscription => monthly
  // (recurring), payment => lifetime (one-time). Anything else defaults to
  // monthly, which is the safer of the two (server-tracked subscription vs.
  // permanent license).
  return session.mode === "payment" ? "lifetime" : "monthly";
}

function placeholderHtml(): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Closure</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 40rem; margin: 4rem auto; padding: 0 1rem;">
  <h1>Closure</h1>
  <p>The marketing site hasn't been built into <code>closure/web</code> yet. This is a placeholder
  served by <code>closure/server</code> so the app doesn't crash without it.</p>
  <p>API health check: <a href="/api/health">/api/health</a></p>
</body>
</html>`;
}

// Post-checkout page. The Stripe Checkout success_url redirects the buyer here
// with ?session_id=cs_… and the page polls /api/license/by-session/:id until
// the webhook lands (or times out). The key is displayed inline so email
// delivery is a bonus, not a blocker — the buyer never has to leave this page
// to start using Closure.
function successHtml(sessionIdRaw: string): string {
  const sessionId = escapeHtmlAttr(sessionIdRaw);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Your Closure license — thanks</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      max-width: 42rem;
      margin: 3rem auto;
      padding: 0 1.25rem;
      line-height: 1.55;
    }
    h1 { font-size: 1.4rem; margin: 0 0 .25rem; }
    .sub { opacity: .7; margin-top: 0; }
    .card {
      border: 1px solid rgba(128,128,128,.35);
      border-radius: 8px;
      padding: 1rem 1.25rem;
      margin: 1.5rem 0;
      background: rgba(128,128,128,.05);
    }
    .key {
      font-size: 1rem;
      word-break: break-all;
      user-select: all;
      background: rgba(0,0,0,.06);
      padding: .75rem;
      border-radius: 6px;
      margin: .5rem 0;
    }
    button {
      font: inherit;
      padding: .4rem .8rem;
      border: 1px solid currentColor;
      background: transparent;
      color: inherit;
      border-radius: 4px;
      cursor: pointer;
    }
    button:disabled { opacity: .5; cursor: default; }
    .install {
      background: #111;
      color: #eee;
      padding: .75rem 1rem;
      border-radius: 6px;
      overflow-x: auto;
    }
    .warn {
      color: #a05;
    }
    .status {
      opacity: .7;
      font-size: .9rem;
      min-height: 1.4em;
    }
    a { color: inherit; }
  </style>
</head>
<body>
  <h1>Thanks — you're in.</h1>
  <p class="sub">This is your Closure license. Save it somewhere.</p>

  <div class="card" id="pending">
    <p class="status" id="status">issuing your license…</p>
  </div>

  <div class="card" id="ready" hidden>
    <p><strong>License key</strong> <span id="tierBadge" style="opacity:.7"></span></p>
    <div class="key" id="key"></div>
    <p style="margin-top: .25rem;">
      <button id="copy">Copy key</button>
      <span class="status" id="copyStatus"></span>
    </p>
    <p style="margin-top: 1.5rem;"><strong>Install it</strong> — on any machine with the Closure CLI:</p>
    <pre class="install" id="installCmd">closure license &lt;paste key&gt;</pre>
    <p style="margin-top: 1rem;">
      The key is the only thing you need to activate Closure, so treat it like a password.
    </p>
  </div>

  <div class="card" id="missing" hidden>
    <p class="warn">We couldn't confirm your license yet.</p>
    <p>Stripe told us your payment succeeded, but our system hasn't received the confirmation event yet.
    Refresh in a minute — if it still doesn't show up, email
    <a href="mailto:hello@closure.sh?subject=Missing%20license%20key">hello@closure.sh</a> with your
    Stripe session id: <code>${sessionId}</code>.</p>
  </div>

  <p style="margin-top: 2rem; opacity: .7;">
    <a href="/">← back to Closure</a>
  </p>

<script>
(function(){
  var sessionId = ${JSON.stringify(sessionIdRaw)};
  var pending = document.getElementById("pending");
  var ready = document.getElementById("ready");
  var missing = document.getElementById("missing");
  var statusEl = document.getElementById("status");
  var keyEl = document.getElementById("key");
  var tierBadge = document.getElementById("tierBadge");
  var installEl = document.getElementById("installCmd");
  var copyBtn = document.getElementById("copy");
  var copyStatus = document.getElementById("copyStatus");

  if (!sessionId) {
    pending.hidden = true;
    missing.hidden = false;
    return;
  }

  var attempts = 0;
  var MAX_ATTEMPTS = 15; // ~15s at 1s intervals
  function poll() {
    attempts++;
    fetch("/api/license/by-session/" + encodeURIComponent(sessionId))
      .then(function(res){
        if (res.status === 404) {
          if (attempts >= MAX_ATTEMPTS) {
            pending.hidden = true;
            missing.hidden = false;
            return;
          }
          statusEl.textContent = "issuing your license… (" + attempts + "/" + MAX_ATTEMPTS + ")";
          setTimeout(poll, 1000);
          return;
        }
        if (!res.ok) throw new Error("bad status " + res.status);
        return res.json().then(function(body){
          pending.hidden = true;
          ready.hidden = false;
          keyEl.textContent = body.key;
          installEl.textContent = "closure license " + body.key;
          if (body.tier) tierBadge.textContent = "— " + body.tier;
        });
      })
      .catch(function(){
        if (attempts >= MAX_ATTEMPTS) {
          pending.hidden = true;
          missing.hidden = false;
          return;
        }
        setTimeout(poll, 1500);
      });
  }
  poll();

  copyBtn.addEventListener("click", function(){
    var key = keyEl.textContent;
    if (!key) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(key).then(function(){
        copyStatus.textContent = "copied";
        setTimeout(function(){ copyStatus.textContent = ""; }, 2000);
      }).catch(function(){
        copyStatus.textContent = "copy failed — select the key manually";
      });
    } else {
      copyStatus.textContent = "clipboard unavailable — select the key manually";
    }
  });
})();
</script>
</body>
</html>`;
}

function escapeHtmlAttr(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
