import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";

let dbDir: string;

beforeEach(async () => {
  dbDir = mkdtempSync(join(tmpdir(), "closure-records-test-"));
  process.env.LICENSE_DB_DIR = dbDir;
  const records = await import("./records.js");
  records._resetForTests();
});

afterEach(async () => {
  const records = await import("./records.js");
  records._resetForTests();
  delete process.env.LICENSE_DB_DIR;
  rmSync(dbDir, { recursive: true, force: true });
});

describe("records store", () => {
  it("inserts a new record and reports created:true", async () => {
    const records = await import("./records.js");
    const hash = records.contentHash({ kind: "source", medium: "text", body: "hello hosted" });
    const result = records.insertRecord({ hash, kind: "source", medium: "text", body: "hello hosted", provenance: { harness: "test" } });
    expect(result.created).toBe(true);
    expect(result.tier).toBe("inbox");

    const rec = records.getByHash(hash);
    expect(rec?.body).toBe("hello hosted");
    expect(rec?.provenance).toEqual({ harness: "test" });
  });

  it("the exact same content hashes the same and dedupes on re-insert", async () => {
    const records = await import("./records.js");
    const a = records.contentHash({ kind: "source", medium: "text", body: "same content" });
    const b = records.contentHash({ kind: "source", medium: "text", body: "same content" });
    expect(a).toBe(b);

    const first = records.insertRecord({ hash: a, kind: "source", medium: "text", body: "same content", provenance: { device: "iphone" } });
    expect(first.created).toBe(true);
    const second = records.insertRecord({ hash: a, kind: "source", medium: "text", body: "same content", provenance: { device: "mac" } });
    expect(second.created).toBe(false);
    expect(second.hash).toBe(a);

    // Only one row — the mac capture didn't clobber the iphone's provenance.
    const rec = records.getByHash(a);
    expect((rec?.provenance as { device?: string }).device).toBe("iphone");
  });

  it("promote/demote move tiers and recentByTier filters correctly", async () => {
    const records = await import("./records.js");
    const h1 = records.contentHash({ kind: "source", body: "first" });
    const h2 = records.contentHash({ kind: "source", body: "second" });
    records.insertRecord({ hash: h1, kind: "source", body: "first", provenance: {} });
    records.insertRecord({ hash: h2, kind: "source", body: "second", provenance: {} });

    expect(records.recentByTier("inbox", 10)).toHaveLength(2);
    expect(records.recentByTier("canon", 10)).toHaveLength(0);

    const promoted = records.promote(h1);
    expect(promoted?.tier).toBe("canon");
    expect(promoted?.promoted_at).toBeTypeOf("number");

    expect(records.recentByTier("canon", 10)).toHaveLength(1);
    expect(records.recentByTier("inbox", 10)).toHaveLength(1);
    expect(records.recentByTier("all", 10)).toHaveLength(2);

    const demoted = records.demote(h1);
    expect(demoted?.tier).toBe("inbox");
    expect(demoted?.promoted_at).toBeNull();
  });

  it("search finds a captured record by body text via FTS5", async () => {
    const records = await import("./records.js");
    const hash = records.contentHash({ kind: "source", title: "A note", body: "the quick brown fox jumps" });
    records.insertRecord({ hash, kind: "source", title: "A note", body: "the quick brown fox jumps", provenance: {} });

    const hits = records.search("fox", "all", 10);
    expect(hits).toHaveLength(1);
    expect(hits[0].hash).toBe(hash);
    expect(hits[0].snippet).toContain("fox");

    expect(records.search("nonexistentword", "all", 10)).toHaveLength(0);
  });

  it("search respects tier filtering", async () => {
    const records = await import("./records.js");
    const hash = records.contentHash({ kind: "source", body: "searchable canon content" });
    records.insertRecord({ hash, kind: "source", body: "searchable canon content", provenance: {} });
    records.promote(hash);

    expect(records.search("searchable", "canon", 10)).toHaveLength(1);
    expect(records.search("searchable", "inbox", 10)).toHaveLength(0);
  });
});

describe("hosted-store auth", () => {
  beforeEach(() => {
    process.env.CLOSURE_ACCESS_TOKEN = "test-token-abc";
  });
  afterEach(() => {
    delete process.env.CLOSURE_ACCESS_TOKEN;
  });

  it("rejects /api/recent with no Authorization header", async () => {
    const { createApp } = await import("./app.js");
    const app = createApp();
    const res = await request(app).get("/api/recent");
    expect(res.status).toBe(401);
    expect(res.body.error).toBe("unauthorized");
  });

  it("rejects /api/recent with the wrong token", async () => {
    const { createApp } = await import("./app.js");
    const app = createApp();
    const res = await request(app).get("/api/recent").set("Authorization", "Bearer wrong-token");
    expect(res.status).toBe(401);
  });

  it("accepts /api/capture and /api/recent with the correct token, and dedupes on repeat", async () => {
    const { createApp } = await import("./app.js");
    const app = createApp();

    const first = await request(app)
      .post("/api/capture")
      .set("Authorization", "Bearer test-token-abc")
      .send({ kind: "source", medium: "text", body: "hello hosted", provenance: { harness: "curl-smoke" } });
    expect(first.status).toBe(200);
    expect(first.body.created).toBe(true);
    expect(first.body.tier).toBe("inbox");

    const second = await request(app)
      .post("/api/capture")
      .set("Authorization", "Bearer test-token-abc")
      .send({ kind: "source", medium: "text", body: "hello hosted", provenance: { harness: "curl-smoke" } });
    expect(second.status).toBe(200);
    expect(second.body.created).toBe(false);
    expect(second.body.hash).toBe(first.body.hash);

    // Default tier is 'canon' (matches the local CLI's default) — the fresh
    // capture landed in inbox, so the default /api/recent is still empty.
    const recentDefault = await request(app).get("/api/recent").set("Authorization", "Bearer test-token-abc");
    expect(recentDefault.status).toBe(200);
    expect(recentDefault.body).toEqual([]);

    const recent = await request(app).get("/api/recent?tier=all").set("Authorization", "Bearer test-token-abc");
    expect(recent.status).toBe(200);
    expect(recent.body).toHaveLength(1);

    const search = await request(app)
      .get("/api/search?q=hosted")
      .set("Authorization", "Bearer test-token-abc");
    expect(search.status).toBe(200);
    expect(search.body).toHaveLength(1);
  });

  it("/api/health, /api/license/verify and /success stay open without a token", async () => {
    process.env.LICENSE_SIGNING_SECRET = "test-signing-secret";
    const { createApp } = await import("./app.js");
    const app = createApp();

    const health = await request(app).get("/api/health");
    expect(health.status).toBe(200);

    const success = await request(app).get("/success");
    expect(success.status).toBe(200);

    const verify = await request(app)
      .post("/api/license/verify")
      .send({ key: "not-a-real-key" });
    expect(verify.status).toBe(200);
    expect(verify.body.valid).toBe(false);

    delete process.env.LICENSE_SIGNING_SECRET;
  });
});
