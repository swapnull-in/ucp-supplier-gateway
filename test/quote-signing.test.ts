import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  buildQuoteStatement,
  canonicalJson,
  createMultiQuoteSigner,
  generateQuoteSigner,
  normalizeProfileUrl,
  quoteSignerFromPrivateJwk,
  verifyQuoteSignature,
} from "../src/ucp/quote-signing.js";
import { ThresholdQuotePolicy, advanceQuote, answerPending, toUcpQuote, withdrawQuote } from "../src/ucp/quote.js";
import { UcpSchemas } from "../src/ucp/schemas.js";
import { DRAFT_QUOTE_ID, loadDraftQuoteSchema } from "../src/ucp/quote-schema.js";
import { businessProfile } from "../src/ucp/profile.js";

const T0 = new Date("2026-12-25T10:00:00Z");
const DAY = 24 * 3600_000;
const PROFILE_URL = "https://agents.supplier.example/.well-known/ucp";
const schemas = new UcpSchemas();
schemas.addSchema(loadDraftQuoteSchema());

const makeStatement = (over: Partial<Parameters<typeof buildQuoteStatement>[0]> = {}) =>
  buildQuoteStatement({
    id: "qt_123",
    accountId: "acme_industrial",
    currency: "USD",
    subtotal: 95_000,
    lines: [
      { itemId: "SG-220", quantity: 10 },
      { itemId: "HX-1040", quantity: 20 },
    ],
    expiresAt: new Date(T0.getTime() + 7 * DAY),
    profileUrls: [PROFILE_URL],
    ...over,
  });

describe("canonicalJson (RFC 8785 subset) and URL normalization", () => {
  it("sorts keys by UTF-16 code units, omits undefined object values, and normalizes -0", () => {
    expect(canonicalJson({ b: 1, a: { d: -0, c: undefined, e: "hi" } })).toBe('{"a":{"d":0,"e":"hi"},"b":1}');
    expect(canonicalJson([1, undefined, true, null])).toBe("[1,null,true,null]");
  });

  it("rejects non-finite numbers and lone UTF-16 surrogates", () => {
    expect(() => canonicalJson(Number.NaN)).toThrow(/Non-finite/);
    expect(() => canonicalJson(Number.POSITIVE_INFINITY)).toThrow(/Non-finite/);
    expect(() => canonicalJson("\uD800")).toThrow(/surrogate/);
    expect(() => canonicalJson("\uDC00")).toThrow(/surrogate/);
    expect(() => canonicalJson({ "\uD800": 1 })).toThrow(/surrogate/);
    // Valid surrogate pair (emoji) is allowed.
    expect(canonicalJson("😀")).toBe('"😀"');
  });

  it("normalizes profile URLs (RFC 3986 §6.2.2): lowercases scheme/host, drops default port and fragment, normalizes percent-encoding", () => {
    expect(normalizeProfileUrl("HTTPS://AGENTS.Supplier.Example:443/.well-known/ucp?sellerId=a%7Eb%2fc#top")).toBe(
      "https://agents.supplier.example/.well-known/ucp?sellerId=a~b%2Fc",
    );
    expect(normalizeProfileUrl("http://localhost:8080/.well-known/ucp")).toBe("http://localhost:8080/.well-known/ucp");
  });
});

describe("quote signing and verification (#929 Dec 2026 consensus)", () => {
  it.each(["EdDSA", "ES256"] as const)("signs and verifies with %s and publishes valid profile keys[]", (alg) => {
    const signer = generateQuoteSigner(alg);
    const profile = businessProfile({
      publicOrigin: "https://agents.supplier.example",
      shoppingBase: "/ucp",
      quoteCapability: "example.supplier.agents.common.quote",
      quoteSchemaUrl: "https://agents.supplier.example/ucp/schemas/quote.json",
      keys: signer.publicJwks,
      quoteSigningKids: signer.kids,
    });
    expect(schemas.validate("profile.json#/$defs/business_schema", profile).valid).toBe(true);
    // Never leaks private JWK material.
    const serialized = JSON.stringify(signer.publicJwks);
    expect(serialized).not.toMatch(/"d":|"p":|"q":|"k":/);

    const statement = makeStatement();
    expect(statement.line_items).toEqual([
      { id: "HX-1040", quantity: 20 },
      { id: "SG-220", quantity: 10 },
    ]);
    const signature = signer.sign(statement);
    const verified = verifyQuoteSignature({
      signature,
      profileKeys: signer.publicJwks,
      discoveryProfileUrl: "HTTPS://Agents.Supplier.Example:443/.well-known/ucp",
      requiredKids: signer.kids,
      expected: {
        id: "qt_123",
        subtotal: 95_000,
        currency: "USD",
        expires_at: statement.expires_at,
        line_items: [
          { id: "SG-220", quantity: 10 },
          { id: "HX-1040", quantity: 20 },
        ],
      },
    });
    expect(verified).toMatchObject({ ok: true, verifiedAlgs: [alg], verifiedKids: signer.kids });
  });

  it("round-trips a signer loaded from a private JWK", () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const jwk = privateKey.export({ format: "jwk" }) as Record<string, unknown>;
    const signer = quoteSignerFromPrivateJwk(jwk, "custom-kid-1");
    const sig = signer.sign(makeStatement());
    expect(
      verifyQuoteSignature({ signature: sig, profileKeys: signer.publicJwks, discoveryProfileUrl: PROFILE_URL }).ok,
    ).toBe(true);
  });

  it("supports multi-algorithm JWS JSON General Serialization and ignores unsupported algs", () => {
    const ed = generateQuoteSigner("EdDSA");
    const ec = generateQuoteSigner("ES256");
    const hybrid = createMultiQuoteSigner([ed, ec]);
    const env = hybrid.sign(makeStatement());
    // Add an unrecognized post-quantum signature entry that a classical verifier must ignore.
    const withPq = {
      payload: env.payload,
      signatures: [
        ...env.signatures,
        { protected: Buffer.from(JSON.stringify({ alg: "ML-DSA-65", kid: "pq-1" })).toString("base64url"), signature: "AAAA" },
      ],
    };
    const res = verifyQuoteSignature({
      signature: withPq,
      profileKeys: hybrid.publicJwks,
      discoveryProfileUrl: PROFILE_URL,
      requiredKids: hybrid.kids,
    });
    expect(res).toMatchObject({ ok: true, verifiedAlgs: ["EdDSA", "ES256"], verifiedKids: hybrid.kids });

    // Stripping one required key's signature fails verification.
    const stripped = { payload: env.payload, signatures: [env.signatures[0]!] };
    const missing = verifyQuoteSignature({
      signature: stripped,
      profileKeys: hybrid.publicJwks,
      discoveryProfileUrl: PROFILE_URL,
      requiredKids: hybrid.kids,
    });
    expect(missing).toMatchObject({ ok: false, reason: "missing_required_signature" });
  });

  it("selects keys by (kid, alg) together even when two keys share one kid", () => {
    const ed = generateQuoteSigner("EdDSA", "shared-kid");
    const ec = generateQuoteSigner("ES256", "shared-kid");
    const sig = ed.sign(makeStatement());
    // Put ES256 first: naive lookup by kid alone would pick the wrong key.
    const res = verifyQuoteSignature({
      signature: sig,
      profileKeys: [ec.publicJwks[0]!, ed.publicJwks[0]!],
      discoveryProfileUrl: PROFILE_URL,
    });
    expect(res).toMatchObject({ ok: true, verifiedAlgs: ["EdDSA"], verifiedKids: ["shared-kid"] });
  });

  it("rejects wrong profile_urls, tampered payload, tampered signature, and mismatched response claims", () => {
    const signer = generateQuoteSigner("EdDSA");
    const sig = signer.sign(makeStatement());

    // Cross-seller replay: valid key (shared host), wrong discovery profile URL.
    expect(
      verifyQuoteSignature({ signature: sig, profileKeys: signer.publicJwks, discoveryProfileUrl: "https://other-seller.example/.well-known/ucp" }),
    ).toMatchObject({ ok: false, reason: "wrong_profile" });

    // Tampered payload bytes.
    const badPayload = Buffer.from(canonicalJson(makeStatement({ subtotal: 100 }))).toString("base64url");
    expect(
      verifyQuoteSignature({ signature: { payload: badPayload, signatures: sig.signatures }, profileKeys: signer.publicJwks, discoveryProfileUrl: PROFILE_URL }),
    ).toMatchObject({ ok: false, reason: "bad_signature" });

    // Valid signature over a different subtotal than the response shows.
    expect(
      verifyQuoteSignature({
        signature: sig,
        profileKeys: signer.publicJwks,
        discoveryProfileUrl: PROFILE_URL,
        expected: { subtotal: 50_000 },
      }),
    ).toMatchObject({ ok: false, reason: "mismatch" });

    // Only an unrecognized alg present.
    const pqOnly = {
      payload: sig.payload,
      signatures: [{ protected: Buffer.from(JSON.stringify({ alg: "ML-DSA-65", kid: "pq-1" })).toString("base64url"), signature: "AAAA" }],
    };
    expect(
      verifyQuoteSignature({ signature: pqOnly, profileKeys: signer.publicJwks, discoveryProfileUrl: PROFILE_URL }),
    ).toMatchObject({ ok: false, reason: "unsupported_only" });
  });

  it("keeps the exact same signature across quoted -> accepted -> withdrawn, and re-signs on price-fall reissue", () => {
    const signer = generateQuoteSigner("EdDSA");
    const ctx = {
      binding: "lines-A",
      currentSubtotal: 100_000,
      accountId: "acme_industrial",
      now: T0,
      quotationTtlMs: 7 * DAY,
      policy: new ThresholdQuotePolicy(0.03, 0.1),
      currency: "USD",
      lines: [{ itemId: "SG-220", quantity: 10 }],
      signer,
      profileUrls: [PROFILE_URL],
    };

    const quoted = advanceQuote({}, { proposal: {} }, ctx).state;
    expect(quoted.signature).toBeDefined();
    const accepted = advanceQuote(quoted, { accepted_id: quoted.id! }, ctx).state;
    expect(accepted.signature).toEqual(quoted.signature);
    expect(toUcpQuote(accepted).expires_at).toBe(quoted.expiresAt!.toISOString());

    const withdrawn = withdrawQuote(accepted);
    expect(withdrawn.signature).toEqual(quoted.signature);

    // Price fall issues a new id with a new signature.
    const reissued = advanceQuote(accepted, undefined, { ...ctx, currentSubtotal: 90_000 }).state;
    expect(reissued.id).not.toBe(accepted.id);
    expect(reissued.signature).toBeDefined();
    expect(reissued.signature).not.toEqual(accepted.signature);
    expect(
      verifyQuoteSignature({
        signature: reissued.signature,
        profileKeys: signer.publicJwks,
        discoveryProfileUrl: PROFILE_URL,
        expected: { id: reissued.id!, subtotal: 90_000 },
      }).ok,
    ).toBe(true);

    // Sales desk answer to pending proposal also signs the issued quotation.
    const pending = advanceQuote({}, { proposal: { subtotal: 92_000 } }, ctx).state;
    const answered = answerPending(pending, { status: "quoted", subtotal: 94_000 }, T0, DAY, 100_000, {
      accountId: ctx.accountId,
      currency: ctx.currency,
      lines: ctx.lines,
      signer,
      profileUrls: ctx.profileUrls,
    });
    expect(answered.signature).toBeDefined();
    expect(
      verifyQuoteSignature({
        signature: answered.signature,
        profileKeys: signer.publicJwks,
        discoveryProfileUrl: PROFILE_URL,
        expected: { id: answered.id!, subtotal: 94_000 },
      }).ok,
    ).toBe(true);

    // Response with quote.signature still validates against the unchanged PR #930 draft schema.
    const cart = {
      ucp: { version: "2026-08-25" },
      id: "cart_1",
      currency: "USD",
      line_items: [{ id: "li_1", item: { id: "SG-220", title: "SG", price: 10_000 }, quantity: 10, totals: [{ type: "subtotal", amount: 100_000 }] }],
      totals: [{ type: "subtotal", amount: 100_000 }, { type: "total", amount: 100_000 }],
      quote: toUcpQuote(quoted),
    };
    expect(schemas.validateAbsolute(`${DRAFT_QUOTE_ID}#/$defs/dev.ucp.shopping.cart`, cart).valid).toBe(true);
  });
});
