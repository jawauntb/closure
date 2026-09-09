// src/app.ts
//
// Builds the Express app. Kept separate from index.ts so tests can import
// the app without binding to a port.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Express, type Request, type Response } from "express";
import Stripe from "stripe";
import { issueLicense, verifyLicenseSignature, type LicenseTier } from "./license.js";
import * as store from "./store.js";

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
        cancel_url: (req.body?.cancel_url as string | undefined) || `${base}/cancel`,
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
            });

            // TODO: send the license key to `email` (e.g. via a transactional
            // email provider — Postmark/SES/Resend). Not implemented here:
            // this server has no email credentials configured, and we do not
            // want to pretend delivery happened when it hasn't.
            // eslint-disable-next-line no-console
            console.log(`issued ${tier} license ${key} for ${email} (email delivery is a TODO)`);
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
