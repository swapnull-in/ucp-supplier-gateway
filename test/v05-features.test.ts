import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { JsonCatalogBackend } from "../src/backend/json-catalog/adapter.js";
import { SCOPE_CART_MANAGE, SCOPE_CATALOG_SEARCH, SCOPE_CHECKOUT_MANAGE, SCOPE_ORDER_READ, StaticAccountResolver } from "../src/ucp/accounts.js";
import { webhookSignerFromPrivateJwk } from "../src/ucp/order-webhooks.js";
import { AgentPolicy, type AuditEvent } from "../src/ucp/policy.js";
import { DEFAULT_B2B_SHIPPING, computeCheckoutCharges } from "../src/ucp/shipping.js";
import { UcpSchemas } from "../src/ucp/schemas.js";

const schemas = new UcpSchemas();
const HEADERS = {
  "ucp-agent": 'profile="https://agent.example/.well-known/ucp"',
  authorization: "Bearer tok-acme",
  "content-type": "application/json",
};

const sampleBackend = () =>
  new JsonCatalogBackend([
    {
      id: "VALVE-100",
      title: "Industrial Ball Valve 2in",
      description: "Stainless steel valve",
      categories: ["Valves"],
      price: { amount: 20_000, currency: "USD" },
      accountPrices: { acme_industrial: 16_000 },
      stock: { status: "in_stock", quantity: 50 },
    },
    {
      id: "HAZ-99",
      title: "Restricted Solvent",
      description: "Hazmat only",
      categories: ["Chemicals"],
      price: { amount: 5_000, currency: "USD" },
      stock: { status: "in_stock", quantity: 10 },
    },
  ]);

describe("v0.5.0 features", () => {
  it("JsonCatalogBackend serves contract prices, listPrice, and idempotent placeOrder", async () => {
    const backend = sampleBackend();
    const anon = await backend.searchProducts({ text: "valve", limit: 10 });
    expect(anon[0]!.price.amount).toBe(20_000);
    expect(anon[0]!.listPrice).toBeUndefined();

    const acme = await backend.searchProducts({ text: "valve", limit: 10, account: { id: "acme_industrial", name: "Acme" } });
    expect(acme[0]!.price.amount).toBe(16_000);
    expect(acme[0]!.listPrice?.amount).toBe(20_000);

    const o1 = await backend.placeOrder({
      idempotencyKey: "k1",
      account: { id: "acme_industrial", name: "Acme" },
      currency: "USD",
      lines: [{ itemId: "VALVE-100", quantity: 1 }],
    });
    const o2 = await backend.placeOrder({
      idempotencyKey: "k1",
      account: { id: "acme_industrial", name: "Acme" },
      currency: "USD",
      lines: [{ itemId: "VALVE-100", quantity: 1 }],
    });
    expect(o1.orderRef).toMatch(/^ERP-ORD-/);
    expect(o2.orderRef).toBe(o1.orderRef);
  });

  it("enforces AgentPolicy: rate limit, quote-only, denied SKUs, spend cap, and audit trail", async () => {
    const audits: AuditEvent[] = [];
    const policy = new AgentPolicy({
      maxRequestsPerMinute: 2,
      deniedSkus: ["HAZ-99"],
      maxOrderTotal: 30_000,
      onAudit: (e) => audits.push(e),
    });

    expect(policy.checkRequest({ caller: "acme", method: "POST", path: "/ucp/carts", body: { line_items: [{ item: { id: "VALVE-100" } }] } }).allowed).toBe(true);
    const denied = policy.checkRequest({ caller: "acme", method: "POST", path: "/ucp/carts", body: { line_items: [{ item: { id: "HAZ-99" } }] } });
    expect(denied).toMatchObject({ allowed: false, status: 403, code: "policy_denied" });
    const limited = policy.checkRequest({ caller: "acme", method: "POST", path: "/ucp/carts" });
    expect(limited).toMatchObject({ allowed: false, status: 429, code: "rate_limited" });
    expect(policy.checkOrderTotal(50_000, "acme")).toMatchObject({ allowed: false, status: 403 });
    expect(audits.length).toBeGreaterThanOrEqual(4);

    // Quote-only blocks checkout creation over HTTP.
    const app = buildApp({
      backend: sampleBackend(),
      accounts: new StaticAccountResolver({ "tok-acme": { account: { id: "acme_industrial", name: "Acme" }, scopes: [SCOPE_CATALOG_SEARCH, SCOPE_CART_MANAGE, SCOPE_CHECKOUT_MANAGE] } }),
      publicOrigin: "https://agents.supplier.example",
      storefrontOrigin: "https://supplier.example",
      agentPolicy: new AgentPolicy({ quoteOnly: true }),
    });
    const res = await app.inject({
      method: "POST",
      url: "/ucp/checkout-sessions",
      headers: HEADERS,
      payload: JSON.stringify({ line_items: [{ item: { id: "VALVE-100" }, quantity: 1 }] }),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().messages[0].code).toBe("policy_denied");
    await app.close();
  });

  it("computes B2B shipping (with free threshold) and tax, validating against UCP checkout schema", async () => {
    const low = computeCheckoutCharges(16_000, { shippingOptions: DEFAULT_B2B_SHIPPING, taxRateBps: 1000 });
    expect(low.shipping?.amount).toBe(2500);
    expect(low.tax).toBe(1850); // 10% of (16000 + 2500)

    const high = computeCheckoutCharges(60_000, { shippingOptions: DEFAULT_B2B_SHIPPING, taxRateBps: 1000 });
    expect(high.shipping?.amount).toBe(0);
    expect(high.tax).toBe(6000);

    const app = buildApp({
      backend: sampleBackend(),
      accounts: new StaticAccountResolver({ "tok-acme": { account: { id: "acme_industrial", name: "Acme" }, scopes: [SCOPE_CHECKOUT_MANAGE, SCOPE_ORDER_READ] } }),
      publicOrigin: "https://agents.supplier.example",
      storefrontOrigin: "https://supplier.example",
      checkoutCharges: { shippingOptions: DEFAULT_B2B_SHIPPING, taxRateBps: 825 },
    });
    const res = await app.inject({
      method: "POST",
      url: "/ucp/checkout-sessions",
      headers: HEADERS,
      payload: JSON.stringify({ line_items: [{ item: { id: "VALVE-100" }, quantity: 1 }] }),
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.totals.find((t: any) => t.type === "fulfillment").amount).toBe(2500);
    expect(body.totals.find((t: any) => t.type === "tax").amount).toBe(1526); // 8.25% of 18500
    expect(schemas.validate("shopping/checkout.json", body).valid).toBe(true);
    await app.close();
  });

  it("loads a persistent webhook signer from a private JWK", () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = privateKey.export({ format: "jwk" }) as Record<string, unknown>;
    const signer = webhookSignerFromPrivateJwk(jwk, "wh-prod-1");
    expect(signer.alg).toBe("ES256");
    expect(signer.keyid).toBe("wh-prod-1");
    expect(signer.publicJwk.d).toBeUndefined();
  });
});
