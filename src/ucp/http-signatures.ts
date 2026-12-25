import { createHash, createPublicKey, type KeyObject, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { PublicJwk } from "./quote-signing.js";

// RFC 9421 HTTP Message Signatures (UCP 2026-08-25 binding):
// - Baseline ES256 (P-256 raw r||s), optional ES384 (P-384 raw r||s) and EdDSA (Ed25519).
// - RFC 9530 Content-Digest (sha-256=:base64:) computed over exact raw request bytes.
// - Keys resolved from the Platform's UCP profile `keys[]` by `keyid` -> `kid`.
// - Supports RFC 8941 dictionary member selection (`;key="<label>"`) for WBA `signature-agent`.

export type HttpSigAlg = "ES256" | "ES384" | "EdDSA";

export interface ComponentRef {
  name: string;
  key?: string;
}

export interface ParsedSignatureInput {
  label: string;
  components: ComponentRef[];
  rawComponents: string;
  keyid?: string;
  created?: number;
  expires?: number;
  nonce?: string;
  tag?: string;
  rawParams: string;
}

export type VerifyHttpSigResult =
  | { ok: true; label: string; keyid: string; alg: HttpSigAlg; created?: number; expires?: number }
  | { ok: false; code: "missing_signature" | "invalid_signature" | "invalid_digest" | "missing_component" | "key_unavailable" | "algorithm_unsupported" | "signature_expired"; detail: string };

/** Resolves a Platform's published public keys (`keys[]`) from its profile URL. */
export type PlatformKeyResolver = (profileUrl: URL) => Promise<readonly PublicJwk[]>;

/** Computes RFC 9530 `Content-Digest` header value (`sha-256=:base64:`) over exact raw bytes. */
export function computeContentDigest(rawBody: Buffer): string {
  const hash = createHash("sha256").update(rawBody).digest("base64");
  return `sha-256=:${hash}:`;
}

/** Verifies RFC 9530 `Content-Digest` header contains a matching `sha-256` digest over exact raw bytes. */
export function verifyContentDigest(header: string | undefined, rawBody: Buffer): boolean {
  if (!header) return false;
  const match = /(?:^|,)\s*sha-256=:([A-Za-z0-9+/=]+):(?:\s*,|\s*$)/.exec(header);
  if (!match) return false;
  const expected = createHash("sha256").update(rawBody).digest("base64");
  return match[1] === expected;
}

/** Derives the JWA algorithm from a JWK's `kty`/`crv` (per UCP spec, `alg` is not in Signature-Input). */
export function jwkHttpSigAlg(jwk: PublicJwk): HttpSigAlg | undefined {
  if (jwk.kty === "EC" && jwk.crv === "P-256") return "ES256";
  if (jwk.kty === "EC" && jwk.crv === "P-384") return "ES384";
  if (jwk.kty === "OKP" && jwk.crv === "Ed25519") return "EdDSA";
  return undefined;
}

function hashAlgFor(alg: HttpSigAlg): string | null {
  if (alg === "ES256") return "sha256";
  if (alg === "ES384") return "sha384";
  return null;
}

/** Parses RFC 9421 `Signature-Input` dictionary entries (single or multiple labels). */
export function parseSignatureInput(header: string): ParsedSignatureInput[] {
  const results: ParsedSignatureInput[] = [];
  // Matches: label=(...);param1=...;param2=...
  const re = /(?:^|,)\s*([a-z0-9_.*-]+)=\(([^)]*)\)((?:;[^,]*)*)/gi;
  for (const m of header.matchAll(re)) {
    const label = m[1]!;
    const rawComponents = `(${m[2]!})`;
    const rawParams = m[3] ?? "";
    const components: ComponentRef[] = [];
    for (const cm of m[2]!.matchAll(/"([^"]+)"(?:;key="([^"]+)")?/g)) {
      const ref: ComponentRef = { name: cm[1]!.toLowerCase() };
      if (cm[2] !== undefined) ref.key = cm[2];
      components.push(ref);
    }
    const entry: ParsedSignatureInput = { label, components, rawComponents, rawParams };
    const keyid = /;keyid="([^"]*)"/.exec(rawParams)?.[1];
    if (keyid !== undefined) entry.keyid = keyid;
    const created = /;created=(\d+)/.exec(rawParams)?.[1];
    if (created !== undefined) entry.created = Number(created);
    const expires = /;expires=(\d+)/.exec(rawParams)?.[1];
    if (expires !== undefined) entry.expires = Number(expires);
    const nonce = /;nonce="([^"]*)"/.exec(rawParams)?.[1];
    if (nonce !== undefined) entry.nonce = nonce;
    const tag = /;tag="([^"]*)"/.exec(rawParams)?.[1];
    if (tag !== undefined) entry.tag = tag;
    results.push(entry);
  }
  return results;
}

/** Extracts the raw signature bytes for `label` from an RFC 9421 `Signature` header. */
export function parseSignatureHeader(header: string, label: string): Buffer | undefined {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|,)\\s*${escaped}=:([A-Za-z0-9+/=]+):(?:\\s*,|\\s*$)`).exec(header);
  return match ? Buffer.from(match[1]!, "base64") : undefined;
}

/** Extracts a single member value (raw serialized member) from an RFC 8941 Dictionary header. */
function dictionaryMember(headerValue: string, memberKey: string): string | undefined {
  const escaped = memberKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|,)\\s*${escaped}=([^,]+)`).exec(headerValue);
  return match?.[1]?.trim();
}

function componentIdentifier(c: ComponentRef): string {
  return c.key !== undefined ? `"${c.name}";key="${c.key}"` : `"${c.name}"`;
}

/** Resolves a covered component value per RFC 9421 §2.2 / §2.1.2. */
function resolveComponent(
  c: ComponentRef,
  msg: { method: string; authority: string; path: string; query: string; headers: Record<string, string | string[] | undefined> },
): string | undefined {
  switch (c.name) {
    case "@method":
      return msg.method.toUpperCase();
    case "@authority":
      return msg.authority.toLowerCase();
    case "@path":
      return msg.path;
    case "@query":
      return msg.query.startsWith("?") ? msg.query : msg.query ? `?${msg.query}` : "?";
    default: {
      const raw = msg.headers[c.name.toLowerCase()];
      if (raw === undefined) return undefined;
      const joined = Array.isArray(raw) ? raw.join(", ") : raw;
      const trimmed = joined.trim().replace(/\s+/g, " ");
      if (c.key !== undefined) return dictionaryMember(trimmed, c.key);
      return trimmed;
    }
  }
}

/** Builds the RFC 9421 §2.5 canonical signature base string. */
export function buildSignatureBase(
  input: ParsedSignatureInput,
  msg: { method: string; authority: string; path: string; query: string; headers: Record<string, string | string[] | undefined> },
): string | undefined {
  const lines: string[] = [];
  for (const c of input.components) {
    const val = resolveComponent(c, msg);
    if (val === undefined) return undefined;
    lines.push(`${componentIdentifier(c)}: ${val}`);
  }
  lines.push(`"@signature-params": ${input.rawComponents}${input.rawParams}`);
  return lines.join("\n");
}

function splitUrlPathAndQuery(rawUrl: string): { path: string; query: string } {
  const qIdx = rawUrl.indexOf("?");
  if (qIdx === -1) return { path: rawUrl || "/", query: "" };
  return { path: rawUrl.slice(0, qIdx) || "/", query: rawUrl.slice(qIdx) };
}

/** Verifies an incoming Fastify request against the Platform's published profile keys. */
export function verifyHttpRequestSignature(
  req: Pick<FastifyRequest, "method" | "url" | "headers" | "rawBody">,
  profileKeys: readonly PublicJwk[],
  opts: { now?: Date; maxSkewSeconds?: number } = {},
): VerifyHttpSigResult {
  const sigInputHeader = req.headers["signature-input"];
  const sigHeader = req.headers["signature"];
  if (typeof sigInputHeader !== "string" || typeof sigHeader !== "string") {
    return { ok: false, code: "missing_signature", detail: "Signature-Input and Signature headers are required" };
  }

  const parsedList = parseSignatureInput(sigInputHeader);
  if (parsedList.length === 0) {
    return { ok: false, code: "invalid_signature", detail: "Malformed Signature-Input header" };
  }

  const { path, query } = splitUrlPathAndQuery(req.url);
  const authority = typeof req.headers.host === "string" ? req.headers.host : "";
  const rawBody = req.rawBody && req.rawBody.length > 0 ? req.rawBody : undefined;
  const method = req.method.toUpperCase();
  const stateChanging = ["POST", "PUT", "DELETE", "PATCH"].includes(method);
  const nowSec = Math.floor((opts.now ?? new Date()).getTime() / 1000);
  const skew = opts.maxSkewSeconds ?? 60;

  let lastFailure: VerifyHttpSigResult = { ok: false, code: "invalid_signature", detail: "No valid signature found" };

  for (const input of parsedList) {
    const names = new Set(input.components.map((c) => c.name));
    const missing: string[] = [];
    for (const reqComp of ["@method", "@authority", "@path"]) if (!names.has(reqComp)) missing.push(reqComp);
    if (query && !names.has("@query")) missing.push("@query");
    if (req.headers["ucp-agent"] && !names.has("ucp-agent")) missing.push("ucp-agent");
    if (req.headers["signature-agent"]) {
      const saRef = input.components.find((c) => c.name === "signature-agent");
      if (!saRef || saRef.key !== input.label) missing.push(`signature-agent;key="${input.label}"`);
    }
    if (stateChanging && req.headers["idempotency-key"] && !names.has("idempotency-key")) missing.push("idempotency-key");
    if (rawBody) {
      if (!names.has("content-digest")) missing.push("content-digest");
      if (!names.has("content-type")) missing.push("content-type");
    }
    if (missing.length > 0) {
      lastFailure = { ok: false, code: "missing_component", detail: `Signature ${input.label} missing required components: ${missing.join(", ")}` };
      continue;
    }

    if (rawBody && !verifyContentDigest(typeof req.headers["content-digest"] === "string" ? req.headers["content-digest"] : undefined, rawBody)) {
      return { ok: false, code: "invalid_digest", detail: "Content-Digest does not match raw request body bytes" };
    }

    if (input.created !== undefined && input.created > nowSec + skew) {
      lastFailure = { ok: false, code: "signature_expired", detail: `Signature ${input.label} created in the future` };
      continue;
    }
    if (input.expires !== undefined && input.expires < nowSec - skew) {
      lastFailure = { ok: false, code: "signature_expired", detail: `Signature ${input.label} expired` };
      continue;
    }

    if (!input.keyid) {
      lastFailure = { ok: false, code: "key_unavailable", detail: `Signature ${input.label} missing keyid parameter` };
      continue;
    }
    const jwk = profileKeys.find((k) => k.kid === input.keyid);
    if (!jwk) {
      lastFailure = { ok: false, code: "key_unavailable", detail: `No key with kid=${input.keyid} in platform profile` };
      continue;
    }
    const alg = jwkHttpSigAlg(jwk);
    if (!alg) {
      lastFailure = { ok: false, code: "algorithm_unsupported", detail: `Unsupported key type/curve for kid=${input.keyid}` };
      continue;
    }

    const sigBytes = parseSignatureHeader(sigHeader, input.label);
    if (!sigBytes) {
      lastFailure = { ok: false, code: "invalid_signature", detail: `Missing signature value for label ${input.label}` };
      continue;
    }

    const base = buildSignatureBase(input, { method, authority, path, query, headers: req.headers });
    if (base === undefined) {
      lastFailure = { ok: false, code: "missing_component", detail: `Could not resolve all covered components for ${input.label}` };
      continue;
    }

    let valid = false;
    try {
      const pubKey = createPublicKey({ key: jwk as JsonWebKey, format: "jwk" });
      const hashAlg = hashAlgFor(alg);
      valid =
        hashAlg === null
          ? cryptoVerify(null, Buffer.from(base, "utf8"), pubKey, sigBytes)
          : cryptoVerify(hashAlg, Buffer.from(base, "utf8"), { key: pubKey, dsaEncoding: "ieee-p1363" }, sigBytes);
    } catch {
      valid = false;
    }
    if (!valid) {
      lastFailure = { ok: false, code: "invalid_signature", detail: `Cryptographic verification failed for ${input.label} (kid=${input.keyid})` };
      continue;
    }

    return {
      ok: true,
      label: input.label,
      keyid: input.keyid,
      alg,
      ...(input.created !== undefined ? { created: input.created } : {}),
      ...(input.expires !== undefined ? { expires: input.expires } : {}),
    };
  }

  return lastFailure;
}

/** Helper to sign an outgoing HTTP request per UCP RFC 9421 (useful in tests and webhook dispatch). */
export function signHttpRequest(input: {
  method: string;
  url: string;
  host: string;
  headers: Record<string, string>;
  body?: Buffer;
  keyid: string;
  privateKey: KeyObject;
  alg: HttpSigAlg;
  label?: string;
  created?: number;
  expires?: number;
  tag?: string;
}): Record<string, string> {
  const label = input.label ?? "sig1";
  const headers: Record<string, string> = Object.fromEntries(Object.entries(input.headers).map(([k, v]) => [k.toLowerCase(), v]));
  const { path, query } = splitUrlPathAndQuery(input.url);
  const components: ComponentRef[] = [{ name: "@method" }, { name: "@authority" }, { name: "@path" }];
  if (query) components.push({ name: "@query" });
  if (headers["signature-agent"]) components.push({ name: "signature-agent", key: label });
  if (headers["ucp-agent"]) components.push({ name: "ucp-agent" });
  if (headers["idempotency-key"]) components.push({ name: "idempotency-key" });
  if (input.body && input.body.length > 0) {
    headers["content-digest"] = computeContentDigest(input.body);
    components.push({ name: "content-digest" });
    if (headers["content-type"]) components.push({ name: "content-type" });
  }

  const rawComponents = `(${components.map(componentIdentifier).join(" ")})`;
  const params: string[] = [`keyid="${input.keyid}"`];
  if (input.created !== undefined) params.push(`created=${input.created}`);
  if (input.expires !== undefined) params.push(`expires=${input.expires}`);
  if (input.tag !== undefined) params.push(`tag="${input.tag}"`);
  const rawParams = `;${params.join(";")}`;

  const parsed: ParsedSignatureInput = { label, components, rawComponents, rawParams, keyid: input.keyid };
  const base = buildSignatureBase(parsed, { method: input.method.toUpperCase(), authority: input.host, path, query, headers });
  if (base === undefined) throw new Error("Missing component value while signing request");

  const hashAlg = hashAlgFor(input.alg);
  const sig =
    hashAlg === null
      ? cryptoSign(null, Buffer.from(base, "utf8"), input.privateKey)
      : cryptoSign(hashAlg, Buffer.from(base, "utf8"), { key: input.privateKey, dsaEncoding: "ieee-p1363" });

  const out: Record<string, string> = {
    "signature-input": `${label}=${rawComponents}${rawParams}`,
    signature: `${label}=:${sig.toString("base64")}:`,
  };
  if (headers["content-digest"]) out["content-digest"] = headers["content-digest"];
  return out;
}

/**
 * Default Platform key resolver: fetches the HTTPS `UCP-Agent` profile (no redirects, 5s timeout)
 * and caches `keys[]` briefly to avoid refetching on every request.
 */
export function createProfileKeyResolver(ttlMs = 5 * 60_000, http: typeof fetch = globalThis.fetch): PlatformKeyResolver {
  const cache = new Map<string, { keys: readonly PublicJwk[]; expiresAt: number }>();
  return async (profileUrl: URL) => {
    if (profileUrl.protocol !== "https:") throw new Error("Platform profile URL must use HTTPS");
    const key = profileUrl.toString();
    const hit = cache.get(key);
    if (hit && hit.expiresAt > Date.now()) return hit.keys;
    const res = await http(profileUrl, { redirect: "manual", signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`Failed to fetch platform profile (${res.status})`);
    const doc = (await res.json()) as { keys?: unknown };
    const keys = Array.isArray(doc.keys) ? (doc.keys as PublicJwk[]) : [];
    cache.set(key, { keys, expiresAt: Date.now() + ttlMs });
    return keys;
  };
}
