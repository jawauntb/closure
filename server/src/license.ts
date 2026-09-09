// src/license.ts
//
// Closure license keys are *signed*, offline-verifiable tokens. The CLI (and
// any other open-core client) can check whether a key is well-formed and
// authentic without making a network call — it just needs the same
// LICENSE_SIGNING_SECRET the server used to issue the key (in practice the
// CLI ships with a public verification path; see README for the model this
// server uses today, which is HMAC with a shared secret for simplicity).
//
// Key format:
//   CLO-<base32url payload>-<base32url hmac>
//
// The payload is a compact JSON object, base32url-encoded (no padding):
//   { v: 2, tier: "monthly" | "lifetime", iss: <unix seconds>, id: <hex>, email: <string> }
//
// Version 1 payloads used tier values "pro" | "cloud" (both mapped to a
// recurring-subscription model). They are still accepted on verify and
// normalized to "monthly" so the server can treat them uniformly; new
// licenses are always issued at v2 with the explicit billing tier.
//
// The signature is HMAC-SHA256(payload_base32, LICENSE_SIGNING_SECRET),
// truncated to 20 bytes and base32url-encoded. Truncation keeps keys shorter
// while still giving 160 bits of forgery resistance, which is plenty for a
// license key (not a cryptographic capability token).

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type LicenseTier = "monthly" | "lifetime";

export interface LicensePayload {
  v: 2;
  tier: LicenseTier;
  iss: number; // unix seconds issued
  id: string; // random id, also used as the store's primary key material
  email: string;
}

export interface IssueLicenseInput {
  email: string;
  tier: LicenseTier;
}

export interface IssuedLicense {
  key: string;
  payload: LicensePayload;
}

export type VerifyResult =
  | { valid: true; payload: LicensePayload }
  | { valid: false; reason: string };

const KEY_PREFIX = "CLO";
const SIG_BYTES = 20; // 160-bit truncated HMAC

function getSigningSecret(): string {
  const secret = process.env.LICENSE_SIGNING_SECRET;
  if (!secret) {
    throw new Error(
      "LICENSE_SIGNING_SECRET is not set. Set it in the environment (see .env.example) before issuing or verifying licenses.",
    );
  }
  return secret;
}

// --- base32 (RFC 4648, no padding, lowercase) -------------------------------
// A small self-contained implementation so we don't need an extra dependency
// for something this simple.

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function base32Decode(str: string): Buffer {
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of str.toLowerCase()) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) {
      throw new Error(`invalid base32 character: ${char}`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function sign(payloadB32: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(payloadB32).digest().subarray(0, SIG_BYTES);
}

/** Issue a brand-new license key for the given email + tier. */
export function issueLicense({ email, tier }: IssueLicenseInput): IssuedLicense {
  const secret = getSigningSecret();
  const payload: LicensePayload = {
    v: 2,
    tier,
    iss: Math.floor(Date.now() / 1000),
    id: randomBytes(8).toString("hex"),
    email,
  };
  const payloadB32 = base32Encode(Buffer.from(JSON.stringify(payload), "utf8"));
  const sig = sign(payloadB32, secret);
  const sigB32 = base32Encode(sig);
  const key = `${KEY_PREFIX}-${payloadB32}-${sigB32}`;
  return { key, payload };
}

/** Verify a license key's signature (and shape) offline. Does not hit the store. */
export function verifyLicenseSignature(key: string): VerifyResult {
  let secret: string;
  try {
    secret = getSigningSecret();
  } catch (err) {
    return { valid: false, reason: (err as Error).message };
  }

  const parts = key.split("-");
  if (parts.length !== 3 || parts[0] !== KEY_PREFIX) {
    return { valid: false, reason: "malformed key" };
  }
  const [, payloadB32, sigB32] = parts;

  let expectedSig: Buffer;
  let givenSig: Buffer;
  try {
    expectedSig = sign(payloadB32, secret);
    givenSig = base32Decode(sigB32);
  } catch {
    return { valid: false, reason: "malformed signature encoding" };
  }

  if (
    expectedSig.length !== givenSig.length ||
    !timingSafeEqual(expectedSig, givenSig)
  ) {
    return { valid: false, reason: "signature mismatch" };
  }

  let raw: unknown;
  try {
    const json = base32Decode(payloadB32).toString("utf8");
    raw = JSON.parse(json);
  } catch {
    return { valid: false, reason: "malformed payload encoding" };
  }

  const normalized = normalizePayload(raw);
  if (!normalized) {
    return { valid: false, reason: "unrecognized payload shape" };
  }

  return { valid: true, payload: normalized };
}

// Accept the current v2 shape and the older v1 shape (tier "pro" | "cloud",
// both of which represented a recurring-subscription model — mapped to
// "monthly" for uniform handling upstream).
function normalizePayload(raw: unknown): LicensePayload | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;

  if (
    typeof obj.iss !== "number" ||
    typeof obj.id !== "string" ||
    typeof obj.email !== "string"
  ) {
    return null;
  }

  if (obj.v === 2 && (obj.tier === "monthly" || obj.tier === "lifetime")) {
    return {
      v: 2,
      tier: obj.tier,
      iss: obj.iss,
      id: obj.id,
      email: obj.email,
    };
  }

  if (obj.v === 1 && (obj.tier === "pro" || obj.tier === "cloud")) {
    return {
      v: 2,
      tier: "monthly",
      iss: obj.iss,
      id: obj.id,
      email: obj.email,
    };
  }

  return null;
}
