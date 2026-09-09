import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";

// Mock the stripe module before importing the app so app.ts's `new Stripe(...)`
// call receives our stub instead of trying to reach Stripe's API. The
// mocked constructor records what checkout.sessions.create was called with so
// tests can assert the mode / price_id / metadata it would have sent.
const createSession = vi.fn(async (args: unknown) => {
  return { url: `https://stripe.example/checkout/mock?input=${JSON.stringify(args).length}` };
});

vi.mock("stripe", () => {
  class MockStripe {
    checkout = { sessions: { create: createSession } };
    webhooks = { constructEvent: vi.fn() };
    constructor(_key: string, _opts: unknown) {}
  }
  return { default: MockStripe };
});

import { createApp } from "./app.js";

describe("POST /api/checkout", () => {
  beforeEach(() => {
    createSession.mockClear();
    process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
    process.env.STRIPE_PRICE_ID = "price_monthly_dummy";
    process.env.STRIPE_LIFETIME_PRICE_ID = "price_lifetime_dummy";
    process.env.LICENSE_SIGNING_SECRET = "test-signing-secret";
  });

  afterEach(() => {
    delete process.env.STRIPE_PRICE_ID;
    delete process.env.STRIPE_LIFETIME_PRICE_ID;
    delete process.env.STRIPE_SECRET_KEY;
  });

  it("defaults to monthly and creates a subscription-mode session", async () => {
    const app = createApp();
    const res = await request(app)
      .post("/api/checkout")
      .set("Content-Type", "application/json")
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.url).toMatch(/^https:\/\/stripe\.example\/checkout\/mock/);
    expect(createSession).toHaveBeenCalledTimes(1);
    const args = createSession.mock.calls[0][0] as {
      mode: string;
      line_items: Array<{ price: string; quantity: number }>;
      metadata?: Record<string, string>;
    };
    expect(args.mode).toBe("subscription");
    expect(args.line_items[0].price).toBe("price_monthly_dummy");
    expect(args.metadata?.closure_tier).toBe("monthly");
  });

  it("accepts tier='monthly' explicitly (subscription mode)", async () => {
    const app = createApp();
    const res = await request(app)
      .post("/api/checkout")
      .set("Content-Type", "application/json")
      .send({ tier: "monthly" });

    expect(res.status).toBe(200);
    const args = createSession.mock.calls[0][0] as {
      mode: string;
      line_items: Array<{ price: string }>;
    };
    expect(args.mode).toBe("subscription");
    expect(args.line_items[0].price).toBe("price_monthly_dummy");
  });

  it("accepts tier='lifetime' and creates a payment-mode session", async () => {
    const app = createApp();
    const res = await request(app)
      .post("/api/checkout")
      .set("Content-Type", "application/json")
      .send({ tier: "lifetime" });

    expect(res.status).toBe(200);
    expect(res.body.url).toMatch(/^https:\/\/stripe\.example\/checkout\/mock/);
    const args = createSession.mock.calls[0][0] as {
      mode: string;
      line_items: Array<{ price: string }>;
      metadata?: Record<string, string>;
    };
    expect(args.mode).toBe("payment");
    expect(args.line_items[0].price).toBe("price_lifetime_dummy");
    expect(args.metadata?.closure_tier).toBe("lifetime");
  });

  it("rejects unknown tier with 400", async () => {
    const app = createApp();
    const res = await request(app)
      .post("/api/checkout")
      .set("Content-Type", "application/json")
      .send({ tier: "founders" });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/unknown tier/);
    expect(createSession).not.toHaveBeenCalled();
  });

  it("returns 503 with per-tier message when the lifetime price is not configured", async () => {
    delete process.env.STRIPE_LIFETIME_PRICE_ID;
    const app = createApp();
    const res = await request(app)
      .post("/api/checkout")
      .set("Content-Type", "application/json")
      .send({ tier: "lifetime" });

    expect(res.status).toBe(503);
    expect(res.body.error).toBe("billing not configured for lifetime");
    expect(createSession).not.toHaveBeenCalled();
  });

  it("returns 503 with per-tier message when the monthly price is not configured", async () => {
    delete process.env.STRIPE_PRICE_ID;
    const app = createApp();
    const res = await request(app)
      .post("/api/checkout")
      .set("Content-Type", "application/json")
      .send({ tier: "monthly" });

    expect(res.status).toBe(503);
    expect(res.body.error).toBe("billing not configured for monthly");
    expect(createSession).not.toHaveBeenCalled();
  });
});

describe("GET /api/health", () => {
  it("responds with { ok: true }", async () => {
    const app = createApp();
    const res = await request(app).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });
});

// The success page + by-session lookup exercise the real store, so give each
// test an isolated LICENSE_DB path so we don't stomp on ./data/licenses.json.
describe("post-checkout delivery", () => {
  let tmpDir: string;
  let dbPath: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "closure-server-test-"));
    dbPath = join(tmpDir, "licenses.json");
    process.env.LICENSE_DB = dbPath;
    process.env.LICENSE_SIGNING_SECRET = "test-signing-secret";
  });

  afterEach(() => {
    delete process.env.LICENSE_DB;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("GET /success renders HTML with the session id embedded", async () => {
    const app = createApp();
    const res = await request(app).get("/success?session_id=cs_test_abc123");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/text\/html/);
    expect(res.text).toContain("cs_test_abc123");
    expect(res.text).toContain("issuing your license");
    expect(res.text).toContain("/api/license/by-session/");
  });

  it("GET /success without a session_id still renders (client shows the missing state)", async () => {
    const app = createApp();
    const res = await request(app).get("/success");
    expect(res.status).toBe(200);
    expect(res.text).toContain("Thanks");
  });

  it("GET /api/license/by-session/:id → 404 when no record exists yet", async () => {
    const app = createApp();
    const res = await request(app).get("/api/license/by-session/cs_test_nope");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not_found" });
  });

  it("GET /api/license/by-session/:id → 200 { key, tier } once the record is persisted", async () => {
    const store = await import("./store.js");
    await store.put({
      key: "CLO-test-key",
      email: "buyer@example.com",
      tier: "lifetime",
      issuedAt: 1234567890,
      stripeSessionId: "cs_test_persisted",
    });

    const app = createApp();
    const res = await request(app).get("/api/license/by-session/cs_test_persisted");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ key: "CLO-test-key", tier: "lifetime" });
  });
});
