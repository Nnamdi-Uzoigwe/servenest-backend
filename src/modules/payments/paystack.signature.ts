import crypto from "crypto";
import { env } from "@/config/env";

const TOLERANCE_SECONDS = 300;
const HEX_SHA512 = /^[0-9a-f]{128}$/;

const matches = (expected: Buffer, hex: string) =>
  HEX_SHA512.test(hex) && crypto.timingSafeEqual(expected, Buffer.from(hex, "hex"));

// The newer scheme. Header: t=<unix seconds>,v1=<key id>:<hex signature>
// The signature is an HMAC-SHA512 over "<t>." followed by the raw body, keyed with the whsec_ secret.
function verifySigned(raw: Buffer, header: string, secret: string): boolean {
  let t: number | null = null;
  const signatures: string[] = [];

  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i === -1) continue;

    const key = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();

    if (key === "t") {
      if (t !== null || !/^[0-9]+$/.test(value)) return false;
      t = Number(value);
    } else if (key === "v1") {
      // There are two while a secret is being rotated
      const colon = value.indexOf(":");
      if (colon !== -1) signatures.push(value.slice(colon + 1));
    }
  }

  if (t === null || signatures.length === 0) return false;

  // Refuse an old webhook that someone is replaying
  if (Math.abs(Math.floor(Date.now() / 1000) - t) > TOLERANCE_SECONDS) return false;

  const expected = crypto.createHmac("sha512", secret).update(`${t}.`).update(raw).digest();
  return signatures.some((sig) => matches(expected, sig));
}

// The older scheme. Header: X-Paystack-Signature, an HMAC-SHA512 of the raw body keyed with the secret key.
function verifyLegacy(raw: Buffer, header: string, secretKey: string): boolean {
  const expected = crypto.createHmac("sha512", secretKey).update(raw).digest();
  return matches(expected, header);
}

interface WebhookHeaders {
  signed?: string;
  legacy?: string;
}

export function verifyPaystackWebhook(raw: Buffer | undefined, headers: WebhookHeaders): boolean {
  if (!raw) return false;

  // When the newer header is present it must be valid. There is no fallback to the older one.
  if (headers.signed) {
    return !!env.PAYSTACK_WEBHOOK_SECRET && verifySigned(raw, headers.signed, env.PAYSTACK_WEBHOOK_SECRET);
  }

  return !!env.PAYSTACK_SECRET_KEY && !!headers.legacy && verifyLegacy(raw, headers.legacy, env.PAYSTACK_SECRET_KEY);
}