import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { OccBackend } from "../src/backend/occ/client.js";
import { buildMockOcc } from "../src/backend/occ/mock-server.js";
import type { CommerceBackend, PlaceOrderRequest } from "../src/backend/types.js";
import { SCOPE_CART_MANAGE, SCOPE_CHECKOUT_MANAGE, SCOPE_ORDER_READ, StaticAccountResolver } from "../src/ucp/accounts.js";
import { InMemoryOrderStore } from "../src/ucp/checkout.js";

const HEADERS = {
  "ucp-agent": 'profile="https://agent.example/.well-known/ucp"',
  authorization: "Bearer tok-acme",
  "content-type": "application/json",
};

describe("OCC placeOrder and async complete_in_progress", () => {
  let occ: ReturnType<typeof buildMockOcc>;
  let occUrl: string;

  beforeAll(async () => {
    occ = buildMockOcc();
    occUrl = await occ.listen({ port: 0, host: "127.0.0.1" });
  });

  afterAll(async () => {
    await occ.close();
  });

  it("places a B2B order in OCC with costCenter and deduplicates retries by idempotencyKey", async () => {
    const backend = new OccBackend({ baseUrl: occUrl, siteId: "powertools", tokenFor: async () => "occ-token-acme" });
    const req: PlaceOrderRequest = {
      idempotencyKey: "chk_retry_1",
      account: { id: "acme_industrial", name: "Acme" },
      currency: "USD",
      lines: [{ itemId: "SG-220", quantity: 2 }],
      costCenter: "CC-PLANT-01",
      purchaseOrderNumber: "PO-2026-991",
    };
    const first = await backend.placeOrder(req);
    const second = await backend.placeOrder(req);
    expect(first.orderRef).toMatch(/^OCC-ORD-/);
    expect(second.orderRef).toBe(first.orderRef);
  });

  it("returns complete_in_progress without order, then completes asynchronously with backendOrderRef", async () => {
    const occBackend = new OccBackend({ baseUrl: occUrl, siteId: "powertools", tokenFor: async () => "occ-token-acme" });
    let release!: () => void;
    let calls = 0;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const slowBackend: CommerceBackend = {
      searchProducts: (q) => occBackend.searchProducts(q),
      getProducts: (ids, acct) => occBackend.getProducts(ids, acct),
      placeOrder: async (req) => {
        calls++;
        await gate;
        return occBackend.placeOrder(req);
      },
    };
    const orders = new InMemoryOrderStore();
    const app = buildApp({
      backend: slowBackend,
      accounts: new StaticAccountResolver({ "tok-acme": { account: { id: "acme_industrial", name: "Acme" }, scopes: [SCOPE_CART_MANAGE, SCOPE_CHECKOUT_MANAGE, SCOPE_ORDER_READ] } }),
      publicOrigin: "https://agents.supplier.example",
      storefrontOrigin: "https://supplier.example",
      orders,
      asyncPlaceOrder: true,
    });

    const created = (
      await app.inject({
        method: "POST",
        url: "/ucp/checkout-sessions",
        headers: HEADERS,
        payload: JSON.stringify({ line_items: [{ item: { id: "SG-220" }, quantity: 2 }] }),
      })
    ).json();

    const first = (
      await app.inject({
        method: "POST",
        url: `/ucp/checkout-sessions/${created.id}/complete`,
        headers: HEADERS,
        payload: JSON.stringify({ payment: {} }),
      })
    ).json();
    expect(first.status).toBe("complete_in_progress");
    expect(first.order).toBeUndefined();

    // Calling complete again while in progress does not trigger a second backend order.
    const dup = (
      await app.inject({
        method: "POST",
        url: `/ucp/checkout-sessions/${created.id}/complete`,
        headers: HEADERS,
        payload: JSON.stringify({ payment: {} }),
      })
    ).json();
    expect(dup.status).toBe("complete_in_progress");
    expect(dup.order).toBeUndefined();

    release();
    // Wait briefly for the background setImmediate task to finalize.
    let polled: Record<string, any> = first;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 10));
      polled = (await app.inject({ method: "GET", url: `/ucp/checkout-sessions/${created.id}`, headers: HEADERS })).json();
      if (polled.status === "completed") break;
    }
    expect(calls).toBe(1);
    expect(polled.status).toBe("completed");
    expect(polled.order?.id).toMatch(/^ord_/);
    expect((await orders.get(polled.order.id))?.backendOrderRef).toMatch(/^OCC-ORD-/);
    await app.close();
  });

  it("resets to open with a recoverable error if async placeOrder fails, allowing retry", async () => {
    const occBackend = new OccBackend({ baseUrl: occUrl, siteId: "powertools", tokenFor: async () => "occ-token-acme" });
    let fail = true;
    const flakyBackend: CommerceBackend = {
      searchProducts: (q) => occBackend.searchProducts(q),
      getProducts: (ids, acct) => occBackend.getProducts(ids, acct),
      placeOrder: async (req) => {
        if (fail) {
          fail = false;
          throw new Error("SAP ERP timeout");
        }
        return occBackend.placeOrder(req);
      },
    };
    const app = buildApp({
      backend: flakyBackend,
      accounts: new StaticAccountResolver({ "tok-acme": { account: { id: "acme_industrial", name: "Acme" }, scopes: [SCOPE_CHECKOUT_MANAGE, SCOPE_ORDER_READ] } }),
      publicOrigin: "https://agents.supplier.example",
      storefrontOrigin: "https://supplier.example",
      asyncPlaceOrder: true,
    });
    const created = (
      await app.inject({
        method: "POST",
        url: "/ucp/checkout-sessions",
        headers: HEADERS,
        payload: JSON.stringify({ line_items: [{ item: { id: "SG-220" }, quantity: 2 }] }),
      })
    ).json();

    const first = (await app.inject({ method: "POST", url: `/ucp/checkout-sessions/${created.id}/complete`, headers: HEADERS, payload: '{"payment":{}}' })).json();
    expect(first.status).toBe("complete_in_progress");

    let polled: Record<string, any> = first;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 10));
      polled = (await app.inject({ method: "GET", url: `/ucp/checkout-sessions/${created.id}`, headers: HEADERS })).json();
      if (polled.status !== "complete_in_progress") break;
    }
    expect(polled.status).toBe("ready_for_complete");
    expect(polled.messages?.[0]).toMatchObject({ code: "backend_unavailable", severity: "recoverable" });

    // Retry succeeds.
    await app.inject({ method: "POST", url: `/ucp/checkout-sessions/${created.id}/complete`, headers: HEADERS, payload: '{"payment":{}}' });
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 10));
      polled = (await app.inject({ method: "GET", url: `/ucp/checkout-sessions/${created.id}`, headers: HEADERS })).json();
      if (polled.status === "completed") break;
    }
    expect(polled.status).toBe("completed");
    await app.close();
  });
});
