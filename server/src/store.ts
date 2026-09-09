// src/store.ts
//
// Tiny JSON-file persistence for issued licenses.
//
// NOTE: Railway's filesystem is ephemeral across deploys/restarts unless you
// attach a persistent volume. This flat-file store is fine for local dev and
// small-scale bootstrapping, but a real production deploy should either:
//   (a) mount a Railway volume at the path LICENSE_DB points to, or
//   (b) swap this module for a Postgres (or other durable DB) implementation.
// The interface below (`get`/`put`/`byEmail`) is intentionally tiny so it can
// be swapped out without touching callers in app.ts.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { LicenseTier } from "./license.js";

export interface LicenseRecord {
  key: string;
  email: string;
  tier: LicenseTier;
  issuedAt: number; // unix seconds
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  /**
   * The Stripe Checkout Session that produced this license. Needed so the
   * post-checkout success page can look up the key by `?session_id=` from
   * the browser without asking the buyer for anything.
   */
  stripeSessionId?: string;
}

interface DbShape {
  licenses: LicenseRecord[];
}

function dbPath(): string {
  return process.env.LICENSE_DB || "./data/licenses.json";
}

async function readDb(): Promise<DbShape> {
  const path = dbPath();
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as DbShape;
    if (!Array.isArray(parsed.licenses)) return { licenses: [] };
    return parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { licenses: [] };
    }
    throw err;
  }
}

async function writeDb(db: DbShape): Promise<void> {
  const path = dbPath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(db, null, 2), "utf8");
}

/** Fetch a single license record by its key, or undefined if not issued/found. */
export async function get(key: string): Promise<LicenseRecord | undefined> {
  const db = await readDb();
  return db.licenses.find((l) => l.key === key);
}

/** Persist a license record (insert, or overwrite an existing one with the same key). */
export async function put(record: LicenseRecord): Promise<void> {
  const db = await readDb();
  const idx = db.licenses.findIndex((l) => l.key === record.key);
  if (idx === -1) {
    db.licenses.push(record);
  } else {
    db.licenses[idx] = record;
  }
  await writeDb(db);
}

/** Fetch all license records issued to a given email address. */
export async function byEmail(email: string): Promise<LicenseRecord[]> {
  const db = await readDb();
  return db.licenses.filter((l) => l.email === email);
}

/** Fetch the license record produced by a specific Stripe Checkout Session. */
export async function bySessionId(sessionId: string): Promise<LicenseRecord | undefined> {
  const db = await readDb();
  return db.licenses.find((l) => l.stripeSessionId === sessionId);
}
