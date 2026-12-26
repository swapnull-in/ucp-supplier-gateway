import { randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import type { CommerceBackend } from "./backend/types.js";
import { namespaceFromOrigin, platformProfile } from "./http.js";
import { registerMcp } from "./mcp.js";
import { type IdempotencyStore, InMemoryIdempotencyStore } from "./idempotency.js";
import type { AccountResolver } from "./ucp/accounts.js";
import { type CartStore, InMemoryCartStore } from "./ucp/cart.js";
import { type CheckoutStore, InMemoryCheckoutStore, InMemoryOrderStore, type OrderStore } from "./ucp/checkout.js";
import { registerCheckoutRoutes } from "./ucp/checkout-routes.js";
import { InMemoryQuoteBook, type QuoteBook } from "./ucp/quote-book.js";
import { registerCartRoutes } from "./ucp/cart-routes.js";
import { errorResponse } from "./ucp/catalog.js";
import { type PlatformKeyResolver, createProfileKeyResolver, verifyHttpRequestSignature } from "./ucp/http-signatures.js";
import { CompositeAccountResolver, type OAuthIdentityServer, registerOAuthRoutes } from "./ucp/oauth.js";
import type { WebhookSigner } from "./ucp/order-webhooks.js";
import type { AgentPolicy } from "./ucp/policy.js";
import type { CheckoutChargesConfig } from "./ucp/shipping.js";
import { businessProfile } from "./ucp/profile.js";
import { type QuotePolicy, ThresholdQuotePolicy } from "./ucp/quote.js";
import { servedQuoteSchema } from "./ucp/quote-schema.js";
import { type QuoteSigner, normalizeProfileUrls } from "./ucp/quote-signing.js";
import { registerCatalogRoutes } from "./ucp/routes.js";

export interface AppOptions {
  backend: CommerceBackend;
  accounts: AccountResolver;
  /** Public origin of this gateway, e.g. https://agents.supplier.example */
  publicOrigin: string;
  /** Origin of the merchant's storefront, used to absolutize product URLs. */
  storefrontOrigin: string;
  /** Namespace for vendor capabilities; derived from publicOrigin when omitted. */
  vendorNamespace?: string;
  carts?: CartStore;
  checkouts?: CheckoutStore;
  orders?: OrderStore;
  idempotency?: IdempotencyStore;
  quotePolicy?: QuotePolicy;
  quoteBook?: QuoteBook;
  cartTtlMs?: number;
  checkoutTtlMs?: number;
  quotationTtlMs?: number;
  /** Enables the admin routes (answer or withdraw cart quotes, issue out-of-band quotes) when set. */
  adminToken?: string;
  /** Optional signer for attaching `quote.signature` (JWS JSON General Serialization over RFC 8785 JCS). */
  quoteSigner?: QuoteSigner;
  /** Discovery profile URLs signed inside `quote.signature` (defaults to `[${publicOrigin}/.well-known/ucp]`). */
  profileUrls?: string[];
  /** When true, reject unsigned /ucp requests with 401. When false (default), still verifies requests that send Signature headers. */
  requireSignatures?: boolean;
  /** Resolves a Platform's public JWKs (`keys[]`) for RFC 9421 verification (defaults to fetching `UCP-Agent` profile). */
  platformKeys?: PlatformKeyResolver;
  /** When true and `backend.placeOrder` exists, Complete returns `complete_in_progress` and finishes asynchronously. */
  asyncPlaceOrder?: boolean;
  /** Optional signer for RFC 9421 outbound order event webhooks. */
  webhookSigner?: WebhookSigner;
  /** Optional OAuth 2.0 identity linking server (RFC 8414 + PKCE S256). */
  oauthServer?: OAuthIdentityServer;
  /** Optional supplier-controlled agent policy (rate limits, quote-only, SKU rules, spend cap, audit). */
  agentPolicy?: AgentPolicy;
  /** Optional deterministic B2B shipping and tax configuration for Checkout totals. */
  checkoutCharges?: CheckoutChargesConfig;
  /** Test-only overrides for webhook delivery. */
  webhookFetch?: typeof fetch;
  allowInsecureWebhookHttp?: boolean;
  now?: () => Date;
  logger?: boolean;
}

const SHOPPING_BASE = "/ucp";
const DAY_MS = 24 * 3600_000;

export function buildApp(opts: AppOptions): FastifyInstance {
  const app = Fastify({
    logger: opts.logger ? { redact: ["req.headers.authorization", 'req.headers["x-admin-token"]'] } : false,
    bodyLimit: 256 * 1024,
  });

  // Keep the raw bytes: UCP compares idempotent retries by SHA-256 of the raw body.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
    req.rawBody = body as Buffer;
    if ((body as Buffer).length === 0) return done(null, undefined);
    try {
      done(null, JSON.parse((body as Buffer).toString("utf8")));
    } catch {
      const err = new Error("Malformed JSON") as Error & { statusCode: number };
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) req.log.error({ err }, "unhandled error");
    return reply.code(status).send(errorResponse(status === 500 ? "internal_error" : "invalid_request", status === 500 ? "Internal error" : err.message));
  });

  const namespace = opts.vendorNamespace ?? namespaceFromOrigin(opts.publicOrigin);
  // Mirrors the proposed dev.ucp.common.quote (#929) under our own authority until it's released.
  const quoteCapability = `${namespace}.common.quote`;
  const quoteSchemaUrl = `${opts.publicOrigin}${SHOPPING_BASE}/schemas/quote.json`;
  const platformKeys = opts.platformKeys ?? createProfileKeyResolver();
  const internalMcpToken = randomBytes(32).toString("hex");
  const now = opts.now ?? (() => new Date());

  // RFC 9421 request signature verification for /ucp/* (excluding public /ucp/schemas/*).
  app.addHook("preHandler", async (req, reply) => {
    const pathname = req.url.split("?")[0] ?? req.url;
    if (!pathname.startsWith(`${SHOPPING_BASE}/`) || pathname.startsWith(`${SHOPPING_BASE}/schemas/`)) return;
    // Skip only the already-verified internal dispatch from /ucp/mcp -> REST route.
    if (req.headers["x-ucp-internal-mcp"] === internalMcpToken) return;
    const hasSig = req.headers["signature-input"] !== undefined || req.headers["signature"] !== undefined;
    if (!opts.requireSignatures && !hasSig) return;
    if (!hasSig) {
      return reply.code(401).send(errorResponse("missing_signature", "RFC 9421 Signature-Input and Signature headers are required"));
    }
    const profileUrl = platformProfile(req);
    if (!profileUrl) {
      return reply.code(401).send(errorResponse("invalid_signature", 'UCP-Agent header with profile="https://..." is required to verify signatures'));
    }
    let keys;
    try {
      keys = await platformKeys(profileUrl);
    } catch (err) {
      return reply.code(401).send(errorResponse("key_unavailable", (err as Error).message));
    }
    const result = verifyHttpRequestSignature(req, keys, { now: now() });
    if (!result.ok) {
      return reply.code(401).send(errorResponse(result.code, result.detail));
    }
  });

  // Supplier-controlled agent access policy (rate limits, quote-only mode, SKU rules, audit).
  if (opts.agentPolicy) {
    const policy = opts.agentPolicy;
    app.addHook("preHandler", async (req, reply) => {
      const pathname = req.url.split("?")[0] ?? req.url;
      if (!pathname.startsWith(`${SHOPPING_BASE}/`) || pathname.startsWith(`${SHOPPING_BASE}/schemas/`)) return;
      if (req.headers["x-ucp-internal-mcp"] === internalMcpToken) return;
      const bearer = typeof req.headers.authorization === "string" ? /^Bearer\s+(\S+)$/i.exec(req.headers.authorization)?.[1] : undefined;
      const callerKey = bearer ?? (typeof req.headers["ucp-agent"] === "string" ? req.headers["ucp-agent"] : "anonymous");
      const decision = policy.checkRequest({ caller: callerKey, method: req.method, path: pathname, body: req.body });
      if (!decision.allowed) {
        if (decision.retryAfterSeconds !== undefined) reply.header("retry-after", String(decision.retryAfterSeconds));
        return reply.code(decision.status).send(errorResponse(decision.code, decision.message));
      }
    });
  }

  const profileUrls = normalizeProfileUrls(opts.profileUrls ?? [`${opts.publicOrigin}/.well-known/ucp`]);

  const accounts = opts.oauthServer ? new CompositeAccountResolver([opts.oauthServer, opts.accounts]) : opts.accounts;
  if (opts.oauthServer) registerOAuthRoutes(app, opts.oauthServer);

  app.get("/.well-known/ucp", async (_req, reply) => {
    reply.header("cache-control", "public, max-age=300");
    return businessProfile({
      publicOrigin: opts.publicOrigin,
      shoppingBase: SHOPPING_BASE,
      quoteCapability,
      quoteSchemaUrl,
      ...(opts.quoteSigner ? { keys: opts.quoteSigner.publicJwks, quoteSigningKids: opts.quoteSigner.kids } : {}),
      ...(opts.oauthServer ? { identityLinking: true } : {}),
    });
  });

  app.get(`${SHOPPING_BASE}/schemas/quote.json`, async (_req, reply) => {
    reply.header("cache-control", "public, max-age=3600");
    return servedQuoteSchema(quoteSchemaUrl, quoteCapability);
  });

  registerCatalogRoutes(app, SHOPPING_BASE, {
    backend: opts.backend,
    accounts,
    storefrontOrigin: opts.storefrontOrigin,
  });

  const cartDeps: Parameters<typeof registerCartRoutes>[2] = {
    backend: opts.backend,
    accounts,
    carts: opts.carts ?? new InMemoryCartStore(),
    idempotency: opts.idempotency ?? new InMemoryIdempotencyStore(),
    quotePolicy: opts.quotePolicy ?? new ThresholdQuotePolicy(),
    quoteBook: opts.quoteBook ?? new InMemoryQuoteBook(),
    quoteCapability,
    cartTtlMs: opts.cartTtlMs ?? 7 * DAY_MS,
    quotationTtlMs: opts.quotationTtlMs ?? 7 * DAY_MS,
    now,
    profileUrls,
    ...(opts.quoteSigner ? { quoteSigner: opts.quoteSigner } : {}),
  };
  if (opts.adminToken) cartDeps.adminToken = opts.adminToken;
  registerCartRoutes(app, SHOPPING_BASE, cartDeps);
  registerCheckoutRoutes(app, SHOPPING_BASE, {
    ...cartDeps,
    checkouts: opts.checkouts ?? new InMemoryCheckoutStore(),
    orders: opts.orders ?? new InMemoryOrderStore(),
    storefrontOrigin: opts.storefrontOrigin,
    checkoutTtlMs: opts.checkoutTtlMs ?? DAY_MS,
    businessProfileUrl: profileUrls[0]!,
    ...(opts.asyncPlaceOrder ? { asyncPlaceOrder: true } : {}),
    ...(opts.agentPolicy ? { agentPolicy: opts.agentPolicy } : {}),
    ...(opts.checkoutCharges ? { checkoutCharges: opts.checkoutCharges } : {}),
    ...(opts.webhookSigner ? { webhookSigner: opts.webhookSigner } : {}),
    ...(opts.webhookFetch ? { webhookFetch: opts.webhookFetch } : {}),
    ...(opts.allowInsecureWebhookHttp ? { allowInsecureWebhookHttp: true } : {}),
  });

  // UCP MCP binding over the same routes.
  registerMcp(app, `${SHOPPING_BASE}/mcp`, SHOPPING_BASE, undefined, internalMcpToken);

  return app;
}
