import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { issueLicense, verifyLicenseSignature } from "./license.js";

describe("license", () => {
  beforeEach(() => {
    process.env.LICENSE_SIGNING_SECRET = "test-signing-secret";
  });

  it("issues a monthly license and verifies it as valid with the right tier/email", () => {
    const { key, payload } = issueLicense({ email: "person@example.com", tier: "monthly" });

    expect(key).toMatch(/^CLO-[a-z2-7]+-[a-z2-7]+$/);
    expect(payload.v).toBe(2);
    expect(payload.tier).toBe("monthly");

    const result = verifyLicenseSignature(key);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.payload.v).toBe(2);
      expect(result.payload.tier).toBe("monthly");
      expect(result.payload.email).toBe("person@example.com");
      expect(typeof result.payload.iss).toBe("number");
      expect(typeof result.payload.id).toBe("string");
    }
  });

  it("issues a lifetime license and preserves the tier through verify", () => {
    const { key, payload } = issueLicense({ email: "buyer@example.com", tier: "lifetime" });
    expect(payload.tier).toBe("lifetime");

    const result = verifyLicenseSignature(key);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.payload.tier).toBe("lifetime");
      expect(result.payload.email).toBe("buyer@example.com");
    }
  });

  it("issues distinct keys for repeated calls with the same input", () => {
    const a = issueLicense({ email: "a@example.com", tier: "monthly" });
    const b = issueLicense({ email: "a@example.com", tier: "monthly" });
    expect(a.key).not.toBe(b.key);
  });

  it("rejects a key whose payload has been tampered with", () => {
    const { key } = issueLicense({ email: "person@example.com", tier: "monthly" });
    const [prefix, payload, sig] = key.split("-");

    // Flip the first character of the payload (staying within the base32
    // alphabet) so the payload changes but the signature does not.
    const tamperedChar = payload[0] === "a" ? "b" : "a";
    const tamperedPayload = tamperedChar + payload.slice(1);
    const tamperedKey = `${prefix}-${tamperedPayload}-${sig}`;

    expect(tamperedKey).not.toBe(key);
    const result = verifyLicenseSignature(tamperedKey);
    expect(result.valid).toBe(false);
  });

  it("rejects a key whose signature has been tampered with", () => {
    const { key } = issueLicense({ email: "person@example.com", tier: "monthly" });
    const [prefix, payload, sig] = key.split("-");

    const tamperedChar = sig[0] === "a" ? "b" : "a";
    const tamperedKey = `${prefix}-${payload}-${tamperedChar + sig.slice(1)}`;

    const result = verifyLicenseSignature(tamperedKey);
    expect(result.valid).toBe(false);
  });

  it("rejects a key that was signed with a different secret", () => {
    process.env.LICENSE_SIGNING_SECRET = "secret-a";
    const { key } = issueLicense({ email: "person@example.com", tier: "monthly" });

    process.env.LICENSE_SIGNING_SECRET = "secret-b";
    const result = verifyLicenseSignature(key);
    expect(result.valid).toBe(false);
  });

  it("rejects a completely malformed key", () => {
    expect(verifyLicenseSignature("not-a-real-key").valid).toBe(false);
    expect(verifyLicenseSignature("CLO-onlyonepart").valid).toBe(false);
    expect(verifyLicenseSignature("").valid).toBe(false);
  });

  it("accepts a v1 legacy payload and normalizes its tier to 'monthly'", () => {
    // Handcraft a v1 payload the way the pre-lifetime server would have
    // issued it — same signing algorithm, tier: "cloud" (recurring). The
    // verify function should still accept it and normalize the tier.
    const secret = "test-signing-secret";
    const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    const legacy = {
      v: 1,
      tier: "cloud",
      iss: 1700000000,
      id: "abc123",
      email: "legacy@example.com",
    };
    const b32Encode = (buf: Buffer) => {
      let bits = 0;
      let value = 0;
      let output = "";
      for (const byte of buf) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
          output += alphabet[(value >>> (bits - 5)) & 31];
          bits -= 5;
        }
      }
      if (bits > 0) output += alphabet[(value << (5 - bits)) & 31];
      return output;
    };
    const payloadB32 = b32Encode(Buffer.from(JSON.stringify(legacy), "utf8"));
    const sig = createHmac("sha256", secret).update(payloadB32).digest().subarray(0, 20);
    const sigB32 = b32Encode(sig);
    const legacyKey = `CLO-${payloadB32}-${sigB32}`;

    const result = verifyLicenseSignature(legacyKey);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.payload.tier).toBe("monthly");
      expect(result.payload.email).toBe("legacy@example.com");
      // Normalizer bumps to current version so downstream code has one shape.
      expect(result.payload.v).toBe(2);
    }
  });
});
