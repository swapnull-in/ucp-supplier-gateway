import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, randomUUID } from "node:crypto";
import { type HttpSigAlg, jwkHttpSigAlg, signHttpRequest } from "./http-signatures.js";
import { type PublicJwk, jwkThumbprint } from "./quote-signing.js";

// Outbound UCP Order Event Webhooks (shopping/order/index.md, "Events"):
// - Delivers full order snapshots (never deltas) signed with RFC 9421 + RFC 9530 Content-Digest.
// - Includes Standard Webhooks headers (`Webhook-Id`, `Webhook-Timestamp`) and `UCP-Agent`.
// - Retries transient failures (5xx, 429, network errors) with bounded backoff, keeping the same Webhook-Id.

export interface WebhookSigner {
  readonly keyid: string;
  readonly alg: HttpSigAlg;
  readonly privateKey: KeyObject;
  readonly publicJwk: PublicJwk;
}

export function generateWebhookSigner(alg: HttpSigAlg = "ES256", kidOverride?: string): WebhookSigner {
  const { publicKey, privateKey } =
    alg === "EdDSA"
      ? generateKeyPairSync("ed25519")
      : generateKeyPairSync("ec", { namedCurve: alg === "ES384" ? "P-384" : "P-256" });
  const exported = publicKey.export({ format: "jwk" }) as PublicJwk;
  const kid = kidOverride ?? jwkThumbprint(exported);
  const publicJwk: PublicJwk = { ...exported, kid, alg, use: "sig" };
  return { keyid: kid, alg, privateKey, publicJwk };
}

/** Loads a persistent webhook signing key from a private JWK (e.g. `WEBHOOK_SIGNING_JWK`). */
export function webhookSignerFromPrivateJwk(privateJwk: Record<string, unknown>, kidOverride?: string): WebhookSigner {
  const privateKey = createPrivateKey({ key: privateJwk as JsonWebKey, format: "jwk" });
  const exported = createPublicKey(privateKey).export({ format: "jwk" }) as PublicJwk;
  const alg = jwkHttpSigAlg(exported);
  if (!alg) throw new Error(`Unsupported webhook signing key type/curve: ${exported.kty}/${exported.crv}`);
  const kid = kidOverride ?? (typeof privateJwk.kid === "string" ? privateJwk.kid : jwkThumbprint(exported));
  const publicJwk: PublicJwk = { ...exported, kid, alg, use: "sig" };
  return { keyid: kid, alg, privateKey, publicJwk };
}

export interface SendOrderWebhookInput {
  webhookUrl: string;
  businessProfileUrl: string;
  /** Full UCP order snapshot (validated against shopping/order.json). */
  order: Record<string, unknown>;
  signer: WebhookSigner;
  eventId?: string;
  now?: Date;
  maxAttempts?: number;
  baseDelayMs?: number;
  /** Only for local/test webhook receivers. Production MUST require HTTPS. */
  allowInsecureHttp?: boolean;
  fetch?: typeof fetch;
}

export interface WebhookDeliveryResult {
  ok: boolean;
  eventId: string;
  attempts: number;
  status?: number;
  error?: string;
}

/**
 * Signs and delivers a full UCP order snapshot webhook with RFC 9421 headers and retries.
 * Keeps the same `Webhook-Id` across retry attempts so receivers can deduplicate events.
 */
export async function sendOrderWebhook(input: SendOrderWebhookInput): Promise<WebhookDeliveryResult> {
  const eventId = input.eventId ?? `evt_${randomUUID()}`;
  const url = new URL(input.webhookUrl);
  if (url.protocol !== "https:" && !input.allowInsecureHttp) {
    return { ok: false, eventId, attempts: 0, error: "Webhook URL must use HTTPS" };
  }

  const http = input.fetch ?? globalThis.fetch;
  const maxAttempts = input.maxAttempts ?? 3;
  const baseDelayMs = input.baseDelayMs ?? 100;
  const timestamp = String(Math.floor((input.now ?? new Date()).getTime() / 1000));
  const body = Buffer.from(JSON.stringify(input.order), "utf8");

  const baseHeaders: Record<string, string> = {
    "content-type": "application/json",
    "ucp-agent": `profile="${input.businessProfileUrl}"`,
    "webhook-id": eventId,
    "webhook-timestamp": timestamp,
  };
  const sigHeaders = signHttpRequest({
    method: "POST",
    url: `${url.pathname}${url.search}`,
    host: url.host,
    headers: baseHeaders,
    body,
    keyid: input.signer.keyid,
    privateKey: input.signer.privateKey,
    alg: input.signer.alg,
  });
  const headers = { ...baseHeaders, ...sigHeaders };

  let lastStatus: number | undefined;
  let lastError: string | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await http(url, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(5000),
      });
      lastStatus = res.status;
      if (res.ok) return { ok: true, eventId, attempts: attempt, status: res.status };
      const retryable = res.status >= 500 || res.status === 429;
      lastError = `Webhook returned HTTP ${res.status}`;
      if (!retryable) return { ok: false, eventId, attempts: attempt, status: res.status, error: lastError };
    } catch (err) {
      lastError = (err as Error).message;
    }
    if (attempt < maxAttempts && baseDelayMs > 0) {
      await new Promise((r) => setTimeout(r, baseDelayMs * 2 ** (attempt - 1)));
    }
  }

  return {
    ok: false,
    eventId,
    attempts: maxAttempts,
    ...(lastStatus !== undefined ? { status: lastStatus } : {}),
    ...(lastError !== undefined ? { error: lastError } : {}),
  };
}
