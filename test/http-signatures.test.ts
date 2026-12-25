import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { buildMockOcc } from "../src/backend/occ/mock-server.js";
import { OccBackend } from "../src/backend/occ/client.js";
import { SCOPE_CART_MANAGE, SCOPE_CATALOG_SEARCH, StaticAccountResolver } from "../src/ucp/accounts.js";
import {
  type HttpSigAlg,
  computeContentDigest,
  parseSignatureInput,
  signHttpRequest,
  verifyContentDigest,
  verifyHttpRequestSignature,
} from "../src/ucp/http-signatures.js";
import { type PublicJwk, jwkThumbprint } from "../src/ucp/quote-signing.js";

function makeKey(alg: HttpSigAlg, kidOverride?: string) {
  const { publicKey, privateKey } =
    alg === "EdDSA"
      ? generateKeyPairSync("ed25519")
      : generateKeyPairSync("ec", { namedCurve: alg === "ES384" ? "P-384" : "P-256" });
  const exported = publicKey.export({ format: "jwk" }) as PublicJwk;
  const kid = kidOverride ?? jwkThumbprint(exported);
  return { alg, kid, privateKey, publicJwk: { ...exported, kid, alg, use: "sig" } as PublicJwk };
}

describe("RFC 9421 HTTP Message Signatures (UCP 2026-08-25)", () => {
  it("computes and verifies RFC 9530 sha-256 Content-Digest over raw bytes", () => {
    const raw = Buffer.from('{"a": 1,  "b": 2}', "utf8");
    const header = computeContentDigest(raw);
    expect(header).toMatch(/^sha-256=:[A-Za-z0-9+/=]+:$/);
    expect(verifyContentDigest(header, raw)).toBe(true);
    // Re-serializing JSON changes bytes and MUST fail verification.
    expect(verifyContentDigest(header, Buffer.from('{"a":1,"b":2}', "utf8"))).toBe(false);
    expect(verifyContentDigest("sha-512=:AAAA:", raw)).toBe(false);
  });

  it.each(["ES256", "ES384", "EdDSA"] as const)("signs and verifies REST POST requests with %s", (alg) => {
    const key = makeKey(alg);
    const body = Buffer.from('{"query":"hex bolt"}', "utf8");
    const headers: Record<string, string> = {
      host: "agents.supplier.example",
      "content-type": "application/json",
      "ucp-agent": 'profile="https://agent.example/.well-known/ucp"',
      "idempotency-key": "idem-123",
    };
    const sigHeaders = signHttpRequest({
      method: "POST",
      url: "/ucp/catalog/search?limit=5",
      host: "agents.supplier.example",
      headers,
      body,
      keyid: key.kid,
      privateKey: key.privateKey,
      alg,
    });
    const res = verifyHttpRequestSignature(
      { method: "POST", url: "/ucp/catalog/search?limit=5", headers: { ...headers, ...sigHeaders }, rawBody: body },
      [key.publicJwk],
    );
    expect(res).toMatchObject({ ok: true, keyid: key.kid, alg, label: "sig1" });
  });

  it("supports WBA dual-audience signatures with signature-agent;key=\"sig1\" and created/expires", () => {
    const key = makeKey("EdDSA");
    const now = new Date("2026-12-25T12:00:00Z");
    const created = Math.floor(now.getTime() / 1000) - 10;
    const expires = created + 3600;
    const body = Buffer.from('{"line_items":[{"item":{"id":"SG-220"},"quantity":1}]}', "utf8");
    const headers: Record<string, string> = {
      host: "agents.supplier.example",
      "content-type": "application/json",
      "ucp-agent": 'profile="https://agent.example/.well-known/ucp"',
      "signature-agent": 'sig1="https://agent.example/.well-known/ucp";type=jwks_uri',
      "idempotency-key": "idem-wba-1",
    };
    const sigHeaders = signHttpRequest({
      method: "POST",
      url: "/ucp/carts",
      host: "agents.supplier.example",
      headers,
      body,
      keyid: key.kid,
      privateKey: key.privateKey,
      alg: "EdDSA",
      created,
      expires,
      tag: "web-bot-auth",
    });
    const parsed = parseSignatureInput(sigHeaders["signature-input"]!);
    expect(parsed[0]).toMatchObject({ label: "sig1", tag: "web-bot-auth", created, expires });
    expect(verifyHttpRequestSignature({ method: "POST", url: "/ucp/carts", headers: { ...headers, ...sigHeaders }, rawBody: body }, [key.publicJwk], { now })).toMatchObject({
      ok: true,
      alg: "EdDSA",
    });
    // Past expires window fails.
    expect(
      verifyHttpRequestSignature(
        { method: "POST", url: "/ucp/carts", headers: { ...headers, ...sigHeaders }, rawBody: body },
        [key.publicJwk],
        { now: new Date((expires + 120) * 1000) },
      ),
    ).toMatchObject({ ok: false, code: "signature_expired" });
  });

  it("rejects tampered body, wrong key, and missing required components", () => {
    const key = makeKey("ES256");
    const other = makeKey("ES256", key.kid);
    const body = Buffer.from('{"query":"bolt"}', "utf8");
    const headers: Record<string, string> = {
      host: "agents.supplier.example",
      "content-type": "application/json",
      "ucp-agent": 'profile="https://agent.example/.well-known/ucp"',
      "idempotency-key": "idem-1",
    };
    const sigHeaders = signHttpRequest({ method: "POST", url: "/ucp/catalog/search", host: headers.host!, headers, body, keyid: key.kid, privateKey: key.privateKey, alg: "ES256" });

    // Tampered body bytes.
    expect(
      verifyHttpRequestSignature({ method: "POST", url: "/ucp/catalog/search", headers: { ...headers, ...sigHeaders }, rawBody: Buffer.from('{"query":"nut"}') }, [key.publicJwk]),
    ).toMatchObject({ ok: false, code: "invalid_digest" });

    // Wrong key.
    expect(
      verifyHttpRequestSignature({ method: "POST", url: "/ucp/catalog/search", headers: { ...headers, ...sigHeaders }, rawBody: body }, [other.publicJwk]),
    ).toMatchObject({ ok: false, code: "invalid_signature" });

    // Missing required @path component.
    const badInput = {
      "signature-input": `sig1=("@method" "@authority" "ucp-agent" "idempotency-key" "content-digest" "content-type");keyid="${key.kid}"`,
      signature: sigHeaders.signature!,
      "content-digest": sigHeaders["content-digest"]!,
    };
    expect(
      verifyHttpRequestSignature({ method: "POST", url: "/ucp/catalog/search", headers: { ...headers, ...badInput }, rawBody: body }, [key.publicJwk]),
    ).toMatchObject({ ok: false, code: "missing_component" });
  });
});

describe("gateway RFC 9421 enforcement", () => {
  const key = makeKey("ES256");
  let occ: ReturnType<typeof buildMockOcc>;
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    occ = buildMockOcc();
    const occUrl = await occ.listen({ port: 0, host: "127.0.0.1" });
    app = buildApp({
      backend: new OccBackend({ baseUrl: occUrl, siteId: "powertools", tokenFor: async () => "occ-token-acme" }),
      accounts: new StaticAccountResolver({ "tok-acme": { account: { id: "acme_industrial", name: "Acme" }, scopes: [SCOPE_CATALOG_SEARCH, SCOPE_CART_MANAGE] } }),
      publicOrigin: "https://agents.supplier.example",
      storefrontOrigin: "https://supplier.example",
      requireSignatures: true,
      platformKeys: async () => [key.publicJwk],
    });
  });

  afterAll(async () => {
    await app.close();
    await occ.close();
  });

  it("rejects unsigned requests with 401 when requireSignatures is true", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/ucp/catalog/search",
      headers: { host: "agents.supplier.example", "content-type": "application/json", "ucp-agent": 'profile="https://agent.example/.well-known/ucp"' },
      payload: '{"query":"hex bolt"}',
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().messages[0].code).toBe("missing_signature");
  });

  it("accepts validly signed requests and leaves /.well-known/ucp public", async () => {
    expect((await app.inject({ method: "GET", url: "/.well-known/ucp" })).statusCode).toBe(200);
    const body = Buffer.from('{"query":"hex bolt"}', "utf8");
    const headers: Record<string, string> = {
      host: "agents.supplier.example",
      "content-type": "application/json",
      "ucp-agent": 'profile="https://agent.example/.well-known/ucp"',
      "idempotency-key": "idem-gw-1",
    };
    const sigHeaders = signHttpRequest({
      method: "POST",
      url: "/ucp/catalog/search",
      host: "agents.supplier.example",
      headers,
      body,
      keyid: key.kid,
      privateKey: key.privateKey,
      alg: "ES256",
    });
    const res = await app.inject({
      method: "POST",
      url: "/ucp/catalog/search",
      headers: { ...headers, ...sigHeaders },
      payload: body,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().products.length).toBeGreaterThan(0);
  });
});
