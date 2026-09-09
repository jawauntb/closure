import { describe, expect, it, vi } from "vitest";
import { renderLicenseEmail, sendLicenseEmail } from "./email.js";

describe("renderLicenseEmail", () => {
  it("includes the license key + install line in the text body", () => {
    const { subject, text, html } = renderLicenseEmail({
      to: "buyer@example.com",
      licenseKey: "CLO-abc-xyz",
      tier: "lifetime",
    });
    expect(subject).toMatch(/license/i);
    expect(text).toContain("CLO-abc-xyz");
    expect(text).toContain("closure license CLO-abc-xyz");
    expect(text).toContain("lifetime");
    expect(html).toContain("CLO-abc-xyz");
    expect(html).toContain("closure license CLO-abc-xyz");
  });

  it("escapes HTML-sensitive characters in the key and tier label", () => {
    const { html } = renderLicenseEmail({
      to: "x@x",
      licenseKey: "CLO-<script>-key",
      tier: "monthly",
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");
  });
});

describe("sendLicenseEmail", () => {
  it("no-ops with reason=not_configured when RESEND_API_KEY is unset", async () => {
    const fetchSpy = vi.fn();
    const res = await sendLicenseEmail(
      { to: "buyer@example.com", licenseKey: "CLO-k", tier: "monthly" },
      { env: {}, fetchImpl: fetchSpy as unknown as typeof fetch },
    );
    expect(res).toEqual({ sent: false, reason: "not_configured" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("POSTs to Resend when configured and returns { sent: true, id }", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "email_abc123" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const res = await sendLicenseEmail(
      { to: "buyer@example.com", licenseKey: "CLO-k", tier: "monthly" },
      {
        env: { RESEND_API_KEY: "re_test_key" },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    );
    expect(res).toEqual({ sent: true, id: "email_abc123" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.resend.com/emails");
    expect(opts.method).toBe("POST");
    const headers = opts.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer re_test_key");
    const body = JSON.parse(opts.body as string) as {
      to: string;
      subject: string;
      text: string;
    };
    expect(body.to).toBe("buyer@example.com");
    expect(body.text).toContain("CLO-k");
  });

  it("returns { sent: false, reason: api_error } when Resend returns non-2xx", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response("bad domain", {
          status: 422,
          headers: { "content-type": "text/plain" },
        }),
    );
    const res = await sendLicenseEmail(
      { to: "buyer@example.com", licenseKey: "CLO-k", tier: "monthly" },
      {
        env: { RESEND_API_KEY: "re_test_key" },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    );
    expect(res.sent).toBe(false);
    if (!res.sent) {
      expect(res.reason).toBe("api_error");
      expect(res.detail).toContain("422");
    }
  });

  it("returns api_error (does not throw) when fetch itself rejects", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network down");
    });
    const res = await sendLicenseEmail(
      { to: "buyer@example.com", licenseKey: "CLO-k", tier: "monthly" },
      {
        env: { RESEND_API_KEY: "re_test_key" },
        fetchImpl: fetchImpl as unknown as typeof fetch,
      },
    );
    expect(res.sent).toBe(false);
    if (!res.sent) {
      expect(res.reason).toBe("api_error");
      expect(res.detail).toContain("network down");
    }
  });
});
