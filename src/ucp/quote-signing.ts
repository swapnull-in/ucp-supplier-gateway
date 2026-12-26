import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject, sign as cryptoSign, verify as cryptoVerify } from "node:crypto";

// Signed quotations for the UCP #929 quote extension, aligned with the Dec 2026 thread consensus
// (Storeware, Dextrio, PairRail, Firm Offer):
// - JWS JSON General Serialization (RFC 7515 §7.2.1) carrying one or more signatures over a single
//   RFC 8785 (JCS) canonical JSON payload, so single-alg and hybrid quotes share one field.
// - No `status` inside the signed statement: one `id` carries one immutable set of terms and
//   `expires_at`, and stays verifiable across `quoted` -> `accepted` -> `withdrawn` and Cart -> Checkout.
// - Keys are discovered ONLY from the Business's UCP profile `keys[]` (2026-08-25 name), never from
//   a URL carried inside the quote. Verifiers select keys by (`kid`, `alg`) together.
// - The signed statement carries `profile_urls`, compared after normalization against the exact
//   profile URL the Platform started discovery from.

export type SupportedQuoteAlg = "EdDSA" | "ES256";

export interface PublicJwk {
  kid: string;
  kty: string;
  crv?: string;
  x?: string;
  y?: string;
  alg?: string;
  use?: string;
  [key: string]: unknown;
}

export interface JwsSignatureEntry {
  protected: string;
  signature: string;
}

export interface QuoteSignature {
  payload: string;
  signatures: JwsSignatureEntry[];
}

export interface QuoteStatement {
  id: string;
  account_id: string;
  currency: string;
  subtotal: number;
  line_items: { id: string; quantity: number }[];
  expires_at: string;
  profile_urls: string[];
}

export interface QuoteSigner {
  readonly publicJwks: readonly PublicJwk[];
  /** Distinct `kid`s required on every quotation signed by this signer (advertised in profile config). */
  readonly kids: readonly string[];
  sign(statement: QuoteStatement): QuoteSignature;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * RFC 8785 JSON Canonicalization Scheme (JCS) serializer for the subset of JSON values used in
 * protocol statements (objects, arrays, strings, safe integers/finite numbers, booleans, null).
 * Object keys are sorted by UTF-16 code units; undefined object properties are omitted; lone
 * UTF-16 surrogates are rejected per RFC 8785 §3.2.2.2.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Non-finite number in canonical JSON");
    return Object.is(value, -0) ? "0" : JSON.stringify(value);
  }
  if (typeof value === "string") {
    if (LONE_SURROGATE.test(value)) throw new Error("Lone UTF-16 surrogate in canonical JSON");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((k) => {
      if (LONE_SURROGATE.test(k)) throw new Error("Lone UTF-16 surrogate in canonical JSON key");
      return `${JSON.stringify(k)}:${canonicalJson(obj[k])}`;
    }).join(",")}}`;
  }
  throw new Error(`Unsupported value type in canonical JSON: ${typeof value}`);
}

/** RFC 3986 §6.2.2 percent-encoding normalization: decode unreserved octets, uppercase hex digits. */
function normalizePercentEncoding(segment: string): string {
  return segment.replace(/%([0-9a-fA-F]{2})/g, (_match, hex: string) => {
    const code = Number.parseInt(hex, 16);
    const isUnreserved =
      (code >= 0x41 && code <= 0x5a) || // A-Z
      (code >= 0x61 && code <= 0x7a) || // a-z
      (code >= 0x30 && code <= 0x39) || // 0-9
      code === 0x2d || code === 0x2e || code === 0x5f || code === 0x7e; // - . _ ~
    return isUnreserved ? String.fromCharCode(code) : `%${hex.toUpperCase()}`;
  });
}

/**
 * Normalizes a UCP profile URL for `profile_urls` comparison (RFC 3986 §6.2.2):
 * lowercases scheme and host, removes default ports (:443 for https, :80 for http),
 * normalizes percent-encoding in pathname and query, strips any fragment.
 */
export function normalizeProfileUrl(raw: string): string {
  const url = new URL(raw);
  url.hash = "";
  const pathname = normalizePercentEncoding(url.pathname);
  const search = url.search ? normalizePercentEncoding(url.search) : "";
  return `${url.protocol}//${url.host}${pathname}${search}`;
}

/** Returns true when `sig` uses the JWS JSON General Serialization carrier (`{ payload, signatures[] }`). */
export function isJwsJsonGeneral(sig: unknown): sig is QuoteSignature {
  if (!sig || typeof sig !== "object") return false;
  const env = sig as { payload?: unknown; signatures?: unknown };
  return typeof env.payload === "string" && env.payload.length > 0 && Array.isArray(env.signatures) && env.signatures.length > 0;
}

/** Compares only the immutable terms of two signed quote statements (ignoring status / re-signing). */
export function sameQuoteTerms(a: QuoteStatement, b: QuoteStatement): boolean {
  const normLines = (items: readonly { id: string; quantity: number }[]) =>
    [...items].map((l) => ({ id: l.id, quantity: l.quantity })).sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
  return (
    a.id === b.id &&
    a.currency === b.currency &&
    a.subtotal === b.subtotal &&
    Date.parse(a.expires_at) === Date.parse(b.expires_at) &&
    canonicalJson(normLines(a.line_items)) === canonicalJson(normLines(b.line_items))
  );
}
/** Canonicalizes a list of profile URLs: normalized, deduplicated, sorted. */
export function normalizeProfileUrls(urls: readonly string[]): string[] {
  return [...new Set(urls.map(normalizeProfileUrl))].sort();
}

/** Builds a canonical `QuoteStatement` from internal quote data (line items sorted by id). */
export function buildQuoteStatement(input: {
  id: string;
  accountId: string;
  currency: string;
  subtotal: number;
  lines: readonly { itemId: string; quantity: number }[];
  expiresAt: Date;
  profileUrls: readonly string[];
}): QuoteStatement {
  return {
    id: input.id,
    account_id: input.accountId,
    currency: input.currency,
    subtotal: input.subtotal,
    line_items: [...input.lines]
      .map((l) => ({ id: l.itemId, quantity: l.quantity }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    expires_at: input.expiresAt.toISOString(),
    profile_urls: normalizeProfileUrls(input.profileUrls),
  };
}

/** RFC 7638 JWK SHA-256 Thumbprint, base64url-encoded. */
export function jwkThumbprint(jwk: PublicJwk): string {
  const required =
    jwk.kty === "OKP"
      ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x }
      : jwk.kty === "EC"
        ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y }
        : undefined;
  if (!required) throw new Error(`Unsupported JWK kty for thumbprint: ${jwk.kty}`);
  return createHash("sha256").update(canonicalJson(required)).digest("base64url");
}

function keyAlg(jwk: PublicJwk): string | undefined {
  if (typeof jwk.alg === "string") return jwk.alg;
  if (jwk.kty === "OKP" && jwk.crv === "Ed25519") return "EdDSA";
  if (jwk.kty === "EC" && jwk.crv === "P-256") return "ES256";
  return undefined;
}

function isSupportedAlg(alg: unknown): alg is SupportedQuoteAlg {
  return alg === "EdDSA" || alg === "ES256";
}

function rawSign(alg: SupportedQuoteAlg, privateKey: KeyObject, input: Buffer): Buffer {
  if (alg === "EdDSA") return cryptoSign(null, input, privateKey);
  return cryptoSign("sha256", input, { key: privateKey, dsaEncoding: "ieee-p1363" });
}

function rawVerify(alg: SupportedQuoteAlg, publicKey: KeyObject, input: Buffer, sig: Buffer): boolean {
  if (alg === "EdDSA") return cryptoVerify(null, input, publicKey, sig);
  return cryptoVerify("sha256", input, { key: publicKey, dsaEncoding: "ieee-p1363" }, sig);
}

/** Generates a single-key `QuoteSigner` (EdDSA/Ed25519 by default, or ES256/P-256). */
export function generateQuoteSigner(alg: SupportedQuoteAlg = "EdDSA", kidOverride?: string): QuoteSigner {
  const { publicKey, privateKey } =
    alg === "EdDSA"
      ? generateKeyPairSync("ed25519")
      : generateKeyPairSync("ec", { namedCurve: "P-256" });
  const exported = publicKey.export({ format: "jwk" }) as PublicJwk;
  const kid = kidOverride ?? jwkThumbprint(exported);
  const publicJwk: PublicJwk = { ...exported, kid, alg, use: "sig" };
  return createSignerFromKey({ alg, publicJwk, privateKey });
}

/** Wraps an existing private JWK (plus optional `kid`) as a `QuoteSigner`. */
export function quoteSignerFromPrivateJwk(privateJwk: Record<string, unknown>, kidOverride?: string): QuoteSigner {
  const privateKey = createPrivateKey({ key: privateJwk as JsonWebKey, format: "jwk" });
  const exported = createPublicKey(privateKey).export({ format: "jwk" }) as PublicJwk;
  const alg = (typeof privateJwk.alg === "string" ? privateJwk.alg : keyAlg(exported)) as string | undefined;
  if (!isSupportedAlg(alg)) throw new Error(`Unsupported quote signing algorithm: ${alg}`);
  const kid = kidOverride ?? (typeof privateJwk.kid === "string" ? privateJwk.kid : jwkThumbprint(exported));
  const publicJwk: PublicJwk = { ...exported, kid, alg, use: "sig" };
  return createSignerFromKey({ alg, publicJwk, privateKey });
}

function createSignerFromKey(spec: { alg: SupportedQuoteAlg; publicJwk: PublicJwk; privateKey: KeyObject }): QuoteSigner {
  return {
    publicJwks: [spec.publicJwk],
    kids: [spec.publicJwk.kid],
    sign(statement: QuoteStatement): QuoteSignature {
      const payload = Buffer.from(canonicalJson(statement), "utf8").toString("base64url");
      const protectedB64 = Buffer.from(canonicalJson({ alg: spec.alg, kid: spec.publicJwk.kid }), "utf8").toString("base64url");
      const sig = rawSign(spec.alg, spec.privateKey, Buffer.from(`${protectedB64}.${payload}`, "ascii")).toString("base64url");
      return { payload, signatures: [{ protected: protectedB64, signature: sig }] };
    },
  };
}

/** Combines multiple signers into one JWS JSON General Serialization envelope (hybrid/multi-key). */
export function createMultiQuoteSigner(signers: readonly QuoteSigner[]): QuoteSigner {
  if (signers.length === 0) throw new Error("createMultiQuoteSigner requires at least one signer");
  const publicJwks = signers.flatMap((s) => s.publicJwks);
  const kids = publicJwks.map((k) => k.kid);
  return {
    publicJwks,
    kids,
    sign(statement: QuoteStatement): QuoteSignature {
      const payload = Buffer.from(canonicalJson(statement), "utf8").toString("base64url");
      const signatures = signers.flatMap((s) => s.sign(statement).signatures);
      return { payload, signatures };
    },
  };
}

export type SignatureFailureReason =
  | "missing_signature"
  | "bad_format"
  | "bad_payload"
  | "wrong_profile"
  | "key_unavailable"
  | "bad_signature"
  | "missing_required_signature"
  | "unsupported_only"
  | "mismatch";

export interface VerifyQuoteResult {
  ok: boolean;
  reason?: SignatureFailureReason;
  detail?: string;
  statement?: QuoteStatement;
  verifiedAlgs: string[];
  verifiedKids: string[];
}

export interface VerifyQuoteInput {
  signature: unknown;
  /** Public keys from the Business's UCP profile `keys[]` (never from the quote). */
  profileKeys: readonly PublicJwk[];
  /** The exact discovery profile URL the Platform started from. */
  discoveryProfileUrl: string;
  /** When the profile lists quote signing key ids, every supported listed key must have a valid signature. */
  requiredKids?: readonly string[];
  /** Optional response fields to cross-check against the signed statement. */
  expected?: {
    id?: string;
    subtotal?: number;
    currency?: string;
    expires_at?: string;
    line_items?: readonly { id: string; quantity: number }[];
  };
}

/**
 * Verifies a `quote.signature` envelope against keys from the Business's UCP profile.
 * Rules match the #929 Dec 2026 consensus:
 * - Keys are selected by (`kid`, `alg`) together (never `kid` alone).
 * - Every signature with a supported `alg` is verified; unrecognized `alg`s are ignored.
 * - Fails if no supported signature verifies, or if a required `kid` (with a supported key) is missing.
 * - `profile_urls` must contain the normalized discovery URL the Platform started from.
 */
export function verifyQuoteSignature(input: VerifyQuoteInput): VerifyQuoteResult {
  const empty = { verifiedAlgs: [] as string[], verifiedKids: [] as string[] };
  if (!input.signature || typeof input.signature !== "object") return { ok: false, reason: "missing_signature", detail: "quote.signature missing", ...empty };

  const env = input.signature as { payload?: unknown; signatures?: unknown };
  if (typeof env.payload !== "string" || env.payload.length === 0 || !Array.isArray(env.signatures) || env.signatures.length === 0) {
    return { ok: false, reason: "bad_format", detail: "Expected JWS JSON General Serialization with payload and signatures[]", ...empty };
  }

  let statement: QuoteStatement;
  try {
    statement = JSON.parse(Buffer.from(env.payload, "base64url").toString("utf8")) as QuoteStatement;
  } catch {
    return { ok: false, reason: "bad_payload", detail: "Payload is not valid base64url JSON", ...empty };
  }
  if (!statement || typeof statement !== "object" || !Array.isArray(statement.profile_urls)) {
    return { ok: false, reason: "bad_payload", detail: "Signed statement missing profile_urls[]", ...empty };
  }

  // Profile binding: normalized comparison against the exact discovery URL the Platform started from.
  let expectedUrl: string;
  try {
    expectedUrl = normalizeProfileUrl(input.discoveryProfileUrl);
  } catch {
    return { ok: false, reason: "wrong_profile", detail: `Invalid discovery profile URL: ${input.discoveryProfileUrl}`, ...empty };
  }
  const normalizedDeclared = statement.profile_urls.flatMap((u) => {
    if (typeof u !== "string") return [];
    try {
      return [normalizeProfileUrl(u)];
    } catch {
      return [];
    }
  });
  if (!normalizedDeclared.includes(expectedUrl)) {
    return { ok: false, reason: "wrong_profile", detail: `profile_urls ${JSON.stringify(statement.profile_urls)} does not include ${expectedUrl}`, statement, ...empty };
  }

  // Verify every supported signature entry; ignore unsupported algorithms.
  const verifiedAlgs: string[] = [];
  const verifiedKids: string[] = [];
  let sawSupported = false;

  for (const entry of env.signatures) {
    if (!entry || typeof entry !== "object") return { ok: false, reason: "bad_format", detail: "Invalid entry in signatures[]", statement, verifiedAlgs, verifiedKids };
    const { protected: protectedB64, signature: sigB64 } = entry as { protected?: unknown; signature?: unknown };
    if (typeof protectedB64 !== "string" || typeof sigB64 !== "string") {
      return { ok: false, reason: "bad_format", detail: "Signature entry missing protected or signature", statement, verifiedAlgs, verifiedKids };
    }
    let header: { alg?: unknown; kid?: unknown };
    try {
      header = JSON.parse(Buffer.from(protectedB64, "base64url").toString("utf8")) as { alg?: unknown; kid?: unknown };
    } catch {
      return { ok: false, reason: "bad_format", detail: "Protected header is not valid base64url JSON", statement, verifiedAlgs, verifiedKids };
    }
    if (!isSupportedAlg(header.alg)) continue;
    sawSupported = true;
    if (typeof header.kid !== "string" || header.kid.length === 0) {
      return { ok: false, reason: "key_unavailable", detail: `Signature with alg ${header.alg} missing kid`, statement, verifiedAlgs, verifiedKids };
    }
    // Select key by BOTH `kid` and `alg`.
    const jwk = input.profileKeys.find((k) => k.kid === header.kid && keyAlg(k) === header.alg);
    if (!jwk) {
      return { ok: false, reason: "key_unavailable", detail: `No profile key matches kid=${header.kid} and alg=${header.alg}`, statement, verifiedAlgs, verifiedKids };
    }
    let ok = false;
    try {
      const pubKey = createPublicKey({ key: jwk as JsonWebKey, format: "jwk" });
      const signingInput = Buffer.from(`${protectedB64}.${env.payload}`, "ascii");
      ok = rawVerify(header.alg, pubKey, signingInput, Buffer.from(sigB64, "base64url"));
    } catch {
      ok = false;
    }
    if (!ok) {
      return { ok: false, reason: "bad_signature", detail: `Signature verification failed for kid=${header.kid} (${header.alg})`, statement, verifiedAlgs, verifiedKids };
    }
    verifiedAlgs.push(header.alg);
    verifiedKids.push(header.kid);
  }

  if (!sawSupported) {
    return { ok: false, reason: "unsupported_only", detail: "No signature uses a supported algorithm (EdDSA, ES256)", statement, verifiedAlgs, verifiedKids };
  }

  // If the profile names quote signing kids, require a valid signature for every listed key whose alg we support.
  if (input.requiredKids && input.requiredKids.length > 0) {
    for (const kid of input.requiredKids) {
      const matchingSupported = input.profileKeys.filter((k) => k.kid === kid && isSupportedAlg(keyAlg(k)));
      if (matchingSupported.length > 0 && !verifiedKids.includes(kid)) {
        return { ok: false, reason: "missing_required_signature", detail: `Missing valid signature for required profile key kid=${kid}`, statement, verifiedAlgs, verifiedKids };
      }
    }
  }

  // Cross-check signed claims against the surrounding response.
  if (input.expected) {
    const e = input.expected;
    if (e.id !== undefined && statement.id !== e.id) {
      return { ok: false, reason: "mismatch", detail: `Signed id ${statement.id} != response id ${e.id}`, statement, verifiedAlgs, verifiedKids };
    }
    if (e.subtotal !== undefined && statement.subtotal !== e.subtotal) {
      return { ok: false, reason: "mismatch", detail: `Signed subtotal ${statement.subtotal} != response subtotal ${e.subtotal}`, statement, verifiedAlgs, verifiedKids };
    }
    if (e.currency !== undefined && statement.currency !== e.currency) {
      return { ok: false, reason: "mismatch", detail: `Signed currency ${statement.currency} != response currency ${e.currency}`, statement, verifiedAlgs, verifiedKids };
    }
    if (e.expires_at !== undefined && Date.parse(statement.expires_at) !== Date.parse(e.expires_at)) {
      return { ok: false, reason: "mismatch", detail: `Signed expires_at ${statement.expires_at} != response expires_at ${e.expires_at}`, statement, verifiedAlgs, verifiedKids };
    }
    if (e.line_items !== undefined) {
      const norm = (items: readonly { id: string; quantity: number }[]) =>
        [...items].map((l) => ({ id: l.id, quantity: l.quantity })).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      if (canonicalJson(norm(statement.line_items)) !== canonicalJson(norm(e.line_items))) {
        return { ok: false, reason: "mismatch", detail: `Signed line_items do not match response line_items`, statement, verifiedAlgs, verifiedKids };
      }
    }
  }

  return { ok: true, statement, verifiedAlgs, verifiedKids };
}
