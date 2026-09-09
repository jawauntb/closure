import { beforeEach, describe, expect, it } from "vitest";
import { issueLicense, verifyLicenseSignature } from "./license.js";

describe("license", () => {
  beforeEach(() => {
    process.env.LICENSE_SIGNING_SECRET = "test-signing-secret";
  });

  it("issues a license and verifies it as valid with the right tier/email", () => {
    const { key } = issueLicense({ email: "person@example.com", tier: "cloud" });

    expect(key).toMatch(/^CLO-[a-z2-7]+-[a-z2-7]+$/);

    const result = verifyLicenseSignature(key);
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.payload.tier).toBe("cloud");
      expect(result.payload.email).toBe("person@example.com");
      expect(typeof result.payload.iss).toBe("number");
      expect(typeof result.payload.id).toBe("string");
    }
  });

  it("issues distinct keys for repeated calls with the same input", () => {
    const a = issueLicense({ email: "a@example.com", tier: "pro" });
    const b = issueLicense({ email: "a@example.com", tier: "pro" });
    expect(a.key).not.toBe(b.key);
  });

  it("rejects a key whose payload has been tampered with", () => {
    const { key } = issueLicense({ email: "person@example.com", tier: "pro" });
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
    const { key } = issueLicense({ email: "person@example.com", tier: "pro" });
    const [prefix, payload, sig] = key.split("-");

    const tamperedChar = sig[0] === "a" ? "b" : "a";
    const tamperedKey = `${prefix}-${payload}-${tamperedChar + sig.slice(1)}`;

    const result = verifyLicenseSignature(tamperedKey);
    expect(result.valid).toBe(false);
  });

  it("rejects a key that was signed with a different secret", () => {
    process.env.LICENSE_SIGNING_SECRET = "secret-a";
    const { key } = issueLicense({ email: "person@example.com", tier: "pro" });

    process.env.LICENSE_SIGNING_SECRET = "secret-b";
    const result = verifyLicenseSignature(key);
    expect(result.valid).toBe(false);
  });

  it("rejects a completely malformed key", () => {
    expect(verifyLicenseSignature("not-a-real-key").valid).toBe(false);
    expect(verifyLicenseSignature("CLO-onlyonepart").valid).toBe(false);
    expect(verifyLicenseSignature("").valid).toBe(false);
  });
});
