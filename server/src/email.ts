// src/email.ts
//
// Optional transactional-email delivery via Resend. The inline post-checkout
// success page is the guaranteed license-delivery path; this module is a
// nice-to-have on top so buyers also receive the key by email.
//
// If RESEND_API_KEY is unset we log a one-line warning and no-op. The webhook
// handler MUST treat email delivery as best-effort — never fail the webhook
// (or the license issuance) because email is down. Stripe will retry a failed
// webhook, and duplicate license records would be worse than a delayed email.

import type { LicenseTier } from "./license.js";

const RESEND_ENDPOINT = "https://api.resend.com/emails";
const DEFAULT_FROM = "Closure <noreply@closure.sh>";

export interface SendLicenseEmailInput {
  to: string;
  licenseKey: string;
  tier: LicenseTier;
}

export type SendResult =
  | { sent: true; id: string }
  | { sent: false; reason: "not_configured" | "api_error"; detail?: string };

interface SendDeps {
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export async function sendLicenseEmail(
  input: SendLicenseEmailInput,
  deps: SendDeps = {},
): Promise<SendResult> {
  const env = deps.env ?? process.env;
  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) {
    // eslint-disable-next-line no-console
    console.warn(
      "email: RESEND_API_KEY not set — skipping license email delivery. The buyer still sees their key on the success page.",
    );
    return { sent: false, reason: "not_configured" };
  }

  const fetchImpl = deps.fetchImpl ?? (globalThis.fetch as typeof fetch);
  if (!fetchImpl) {
    return { sent: false, reason: "api_error", detail: "no fetch impl available" };
  }

  const from = env.FROM_EMAIL || DEFAULT_FROM;
  const { subject, text, html } = renderLicenseEmail(input);

  try {
    const res = await fetchImpl(RESEND_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ from, to: input.to, subject, text, html }),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      // eslint-disable-next-line no-console
      console.error(`email: Resend returned ${res.status}: ${detail.slice(0, 200)}`);
      return { sent: false, reason: "api_error", detail: `${res.status} ${detail.slice(0, 200)}` };
    }

    const body = (await res.json().catch(() => ({}))) as { id?: string };
    return { sent: true, id: body.id || "" };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("email: fetch to Resend failed:", err);
    return { sent: false, reason: "api_error", detail: (err as Error).message };
  }
}

export function renderLicenseEmail({
  licenseKey,
  tier,
}: SendLicenseEmailInput): { subject: string; text: string; html: string } {
  const tierLabel = tier === "lifetime" ? "Closure Pro (lifetime)" : "Closure Pro (monthly)";
  const subject = `Your Closure license key`;
  const installLine = `closure license ${licenseKey}`;

  const text = [
    `Thanks for buying ${tierLabel}.`,
    ``,
    `Your license key:`,
    `  ${licenseKey}`,
    ``,
    `Install it on any machine with:`,
    `  ${installLine}`,
    ``,
    `Save this email — the key is the only thing you need to activate Closure.`,
    ``,
    `Docs: https://github.com/jawauntb/research-derived-experiments/tree/main/closure`,
  ].join("\n");

  const html = `<!doctype html>
<html>
<body style="font-family: ui-monospace, SFMono-Regular, Menlo, monospace; max-width: 40rem; margin: 2rem auto; padding: 0 1rem; color: #111; line-height: 1.5;">
  <p>Thanks for buying <strong>${escapeHtml(tierLabel)}</strong>.</p>
  <p>Your license key:</p>
  <pre style="background: #f5f5f5; padding: 1rem; border-radius: 6px; word-break: break-all; user-select: all;">${escapeHtml(licenseKey)}</pre>
  <p>Install it on any machine with:</p>
  <pre style="background: #f5f5f5; padding: 1rem; border-radius: 6px; user-select: all;">${escapeHtml(installLine)}</pre>
  <p>Save this email — the key is the only thing you need to activate Closure.</p>
  <p><a href="https://github.com/jawauntb/research-derived-experiments/tree/main/closure">Docs & source</a></p>
</body>
</html>`;

  return { subject, text, html };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
