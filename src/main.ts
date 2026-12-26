import { buildApp } from "./app.js";
import { JsonCatalogBackend } from "./backend/json-catalog/adapter.js";
import { OccBackend } from "./backend/occ/client.js";
import { buildMockOcc } from "./backend/occ/mock-server.js";
import type { CommerceBackend } from "./backend/types.js";
import { type SqlClient, createPostgresStores, migratePostgres } from "./store/postgres.js";
import { SCOPE_CART_MANAGE, SCOPE_CATALOG_LOOKUP, SCOPE_CATALOG_SEARCH, SCOPE_CHECKOUT_MANAGE, SCOPE_ORDER_READ, StaticAccountResolver } from "./ucp/accounts.js";
import { type OAuthClient, OAuthIdentityServer } from "./ucp/oauth.js";
import { generateWebhookSigner, webhookSignerFromPrivateJwk } from "./ucp/order-webhooks.js";
import { AgentPolicy } from "./ucp/policy.js";
import { type SupportedQuoteAlg, generateQuoteSigner, quoteSignerFromPrivateJwk } from "./ucp/quote-signing.js";
import { type CheckoutChargesConfig, DEFAULT_B2B_SHIPPING } from "./ucp/shipping.js";

// Local demo: a mock SAP OCC storefront plus the gateway in front of it.
const OCC_PORT = Number(process.env.MOCK_OCC_PORT ?? 9002);
const PORT = Number(process.env.PORT ?? 8080);
const OCC_BASE_URL = process.env.OCC_BASE_URL ?? `http://127.0.0.1:${OCC_PORT}`;
const PUBLIC_ORIGIN = process.env.PUBLIC_ORIGIN ?? `http://localhost:${PORT}`;

if (!process.env.OCC_BASE_URL && !process.env.JSON_CATALOG_PATH) {
  await buildMockOcc().listen({ port: OCC_PORT, host: "127.0.0.1" });
}

// localhost has no reverse-domain form, so the demo uses a placeholder namespace. In production
// it is derived from PUBLIC_ORIGIN so served capability schemas pass UCP authority binding.
const NAMESPACE = process.env.VENDOR_NAMESPACE ?? "com.example.gateway";
const scopes = [SCOPE_CATALOG_SEARCH, SCOPE_CATALOG_LOOKUP, SCOPE_CART_MANAGE, SCOPE_CHECKOUT_MANAGE, SCOPE_ORDER_READ];

// Demo identity-linking grants: UCP access token -> buyer account, and account -> OCC token.
const demoAccounts = {
  acme_industrial: { id: "acme_industrial", name: "Acme Industrial" },
  northwind_mro: { id: "northwind_mro", name: "Northwind MRO" },
};
const accounts = new StaticAccountResolver({
  "demo-token-acme": { account: demoAccounts.acme_industrial, scopes },
  "demo-token-northwind": { account: demoAccounts.northwind_mro, scopes },
});
const occTokens: Record<string, string> = { acme_industrial: "occ-token-acme", northwind_mro: "occ-token-northwind" };

const backend: CommerceBackend = process.env.JSON_CATALOG_PATH
  ? JsonCatalogBackend.fromFile(process.env.JSON_CATALOG_PATH)
  : new OccBackend({
      baseUrl: OCC_BASE_URL,
      siteId: process.env.OCC_SITE_ID ?? "powertools",
      tokenFor: async (account) => occTokens[account.id],
    });

const quoteAlg: SupportedQuoteAlg = process.env.QUOTE_SIGNING_ALG === "ES256" ? "ES256" : "EdDSA";
// Persistent private JWK in production via QUOTE_SIGNING_JWK; ephemeral demo key otherwise.
const quoteSigner = process.env.QUOTE_SIGNING_JWK
  ? quoteSignerFromPrivateJwk(JSON.parse(process.env.QUOTE_SIGNING_JWK) as Record<string, unknown>)
  : generateQuoteSigner(quoteAlg);
const webhookSigner = process.env.WEBHOOK_SIGNING_JWK
  ? webhookSignerFromPrivateJwk(JSON.parse(process.env.WEBHOOK_SIGNING_JWK) as Record<string, unknown>)
  : generateWebhookSigner(process.env.WEBHOOK_SIGNING_ALG === "EdDSA" ? "EdDSA" : "ES256");
const profileUrls = process.env.PROFILE_URLS
  ? process.env.PROFILE_URLS.split(",").map((s) => s.trim()).filter(Boolean)
  : undefined;

// Optional Postgres persistence via DATABASE_URL (requires `pg` installed in the deployment environment).
let pgPool: (SqlClient & { end?: () => Promise<void> }) | undefined;
let pgStores: ReturnType<typeof createPostgresStores> | undefined;
if (process.env.DATABASE_URL) {
  const pkg = "pg";
  const pgMod = (await import(pkg)) as { Pool: new (cfg: { connectionString: string }) => SqlClient & { end?: () => Promise<void> } };
  pgPool = new pgMod.Pool({ connectionString: process.env.DATABASE_URL });
  await migratePostgres(pgPool);
  pgStores = createPostgresStores(pgPool);
}

// Optional OAuth 2.0 identity linking server when OAUTH_CLIENTS_JSON is set.
const oauthServer = process.env.OAUTH_CLIENTS_JSON
  ? new OAuthIdentityServer({
      issuer: PUBLIC_ORIGIN,
      clients: JSON.parse(process.env.OAUTH_CLIENTS_JSON) as OAuthClient[],
      accounts: demoAccounts,
      ...(pgStores ? { store: pgStores.oauth } : {}),
      ...(process.env.ADMIN_TOKEN ? { adminToken: process.env.ADMIN_TOKEN } : {}),
    })
  : undefined;

// Optional supplier-controlled agent policy.
const hasPolicy = Boolean(
  process.env.RATE_LIMIT_PER_MIN || process.env.QUOTE_ONLY === "1" || process.env.QUOTE_ONLY === "true" || process.env.MAX_ORDER_TOTAL || process.env.DENIED_SKUS,
);
const agentPolicy = hasPolicy
  ? new AgentPolicy({
      ...(process.env.RATE_LIMIT_PER_MIN ? { maxRequestsPerMinute: Number(process.env.RATE_LIMIT_PER_MIN) } : {}),
      ...(process.env.QUOTE_ONLY === "1" || process.env.QUOTE_ONLY === "true" ? { quoteOnly: true } : {}),
      ...(process.env.MAX_ORDER_TOTAL ? { maxOrderTotal: Number(process.env.MAX_ORDER_TOTAL) } : {}),
      ...(process.env.DENIED_SKUS ? { deniedSkus: process.env.DENIED_SKUS.split(",").map((s) => s.trim()).filter(Boolean) } : {}),
    })
  : undefined;

const hasCharges = Boolean(process.env.TAX_RATE_BPS || process.env.SHIPPING_ENABLED === "1" || process.env.SHIPPING_ENABLED === "true");
const checkoutCharges: CheckoutChargesConfig | undefined = hasCharges
  ? {
      ...(process.env.SHIPPING_ENABLED === "1" || process.env.SHIPPING_ENABLED === "true" ? { shippingOptions: DEFAULT_B2B_SHIPPING } : {}),
      ...(process.env.TAX_RATE_BPS ? { taxRateBps: Number(process.env.TAX_RATE_BPS) } : {}),
    }
  : undefined;

const app = buildApp({
  backend,
  accounts,
  publicOrigin: PUBLIC_ORIGIN,
  storefrontOrigin: process.env.STOREFRONT_ORIGIN ?? "https://supplier.example",
  vendorNamespace: NAMESPACE,
  quoteSigner,
  webhookSigner,
  ...(pgStores
    ? { carts: pgStores.carts, checkouts: pgStores.checkouts, orders: pgStores.orders, quoteBook: pgStores.quoteBook, idempotency: pgStores.idempotency }
    : {}),
  ...(oauthServer ? { oauthServer } : {}),
  ...(agentPolicy ? { agentPolicy } : {}),
  ...(checkoutCharges ? { checkoutCharges } : {}),
  ...(profileUrls && profileUrls.length > 0 ? { profileUrls } : {}),
  ...(process.env.REQUIRE_SIGNATURES === "1" || process.env.REQUIRE_SIGNATURES === "true" ? { requireSignatures: true } : {}),
  ...(process.env.ASYNC_PLACE_ORDER === "1" || process.env.ASYNC_PLACE_ORDER === "true" ? { asyncPlaceOrder: true } : {}),
  // Lets the demo answer pending quote proposals: POST /admin/carts/:id/quote
  ...(process.env.ADMIN_TOKEN ? { adminToken: process.env.ADMIN_TOKEN } : {}),
  logger: true,
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close();
    if (pgPool?.end) await pgPool.end();
    process.exit(0);
  });
}

await app.listen({ port: PORT, host: "127.0.0.1" });
