import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { OccBackend } from "../src/backend/occ/client.js";
import { buildMockOcc } from "../src/backend/occ/mock-server.js";
import { SCOPE_CART_MANAGE, SCOPE_CHECKOUT_MANAGE, SCOPE_ORDER_READ, StaticAccountResolver } from "../src/ucp/accounts.js";
import { verifyHttpRequestSignature } from "../src/ucp/http-signatures.js";
import { generateWebhookSigner, sendOrderWebhook } from "../src/ucp/order-webhooks.js";
import { UcpSchemas } from "../src/ucp/schemas.js";

const schemas = new UcpSchemas();
const HEADERS = {
  "ucp-agent": 'profile="https://agent.example/.well-known/ucp"',
  authorization: "Bearer tok-acme",
  "content-type": "application/json",
};

describe("RFC 9421 signed order event webhooks", () => {
  it("signs outbound order webhooks verifiable with verifyHttpRequestSignature and retries transient 503", async () => {
    const signer = generateWebhookSigner("ES256");
    const seenIds: string[] = [];
    let attempt = 0;
    let verified = false;

    const fakeFetch: typeof fetch = async (input, init) => {
      attempt++;
      const url = new URL(input.toString());
      const headers = init?.headers as Record<string, string>;
      seenIds.push(headers["webhook-id"]!);
      const rawBody = init?.body as Buffer;
      const check = verifyHttpRequestSignature(
        { method: "POST", url: `${url.pathname}${url.search}`, headers: { ...headers, host: url.host }, rawBody },
        [signer.publicJwk],
      );
      expect(check.ok).toBe(true);
      expect(headers["ucp-agent"]).toBe('profile="https://agents.supplier.example/.well-known/ucp"');
      verified = check.ok;
      return new Response(null, { status: attempt === 1 ? 503 : 200 });
    };

    const result = await sendOrderWebhook({
      webhookUrl: "https://platform.example.com/webhooks/ucp/orders",
      businessProfileUrl: "https://agents.supplier.example/.well-known/ucp",
      order: { id: "ord_1" },
      signer,
      baseDelayMs: 1,
      fetch: fakeFetch,
    });
    expect(result).toMatchObject({ ok: true, attempts: 2, status: 200 });
    expect(verified).toBe(true);
    // Same Webhook-Id across retries so receiver can deduplicate.
    expect(seenIds[0]).toBe(seenIds[1]);
  });

  it("refuses non-HTTPS webhook URLs by default", async () => {
    const signer = generateWebhookSigner("EdDSA");
    const res = await sendOrderWebhook({
      webhookUrl: "http://evil.example/hook",
      businessProfileUrl: "https://agents.supplier.example/.well-known/ucp",
      order: { id: "ord_1" },
      signer,
    });
    expect(res).toMatchObject({ ok: false, attempts: 0 });
    expect(res.error).toContain("HTTPS");
  });

  describe("POST /admin/orders/:id/events integration", () => {
    let occ: ReturnType<typeof buildMockOcc>;
    let app: ReturnType<typeof buildApp>;
    let receiver: FastifyInstance;
    let receiverUrl: string;
    const webhookSigner = generateWebhookSigner("ES256");
    let received: { headers: Record<string, string>; rawBody: Buffer; url: string } | undefined;

    beforeAll(async () => {
      occ = buildMockOcc();
      const occUrl = await occ.listen({ port: 0, host: "127.0.0.1" });
      receiver = Fastify();
      receiver.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
        req.rawBody = body as Buffer;
        done(null, JSON.parse((body as Buffer).toString("utf8")));
      });
      receiver.post("/hooks/orders", async (req) => {
        received = {
          headers: req.headers as Record<string, string>,
          rawBody: req.rawBody!,
          url: req.url,
        };
        return { ok: true };
      });
      receiverUrl = await receiver.listen({ port: 0, host: "127.0.0.1" });

      app = buildApp({
        backend: new OccBackend({ baseUrl: occUrl, siteId: "powertools", tokenFor: async () => "occ-token-acme" }),
        accounts: new StaticAccountResolver({
          "tok-acme": { account: { id: "acme_industrial", name: "Acme" }, scopes: [SCOPE_CART_MANAGE, SCOPE_CHECKOUT_MANAGE, SCOPE_ORDER_READ] },
        }),
        publicOrigin: "https://agents.supplier.example",
        storefrontOrigin: "https://supplier.example",
        adminToken: "admin-secret",
        webhookSigner,
        allowInsecureWebhookHttp: true,
      });
    });

    afterAll(async () => {
      await app.close();
      await receiver.close();
      await occ.close();
    });

    it("records a shipped event, updates line status, validates schema, and pushes a signed webhook", async () => {
      const created = (
        await app.inject({
          method: "POST",
          url: "/ucp/checkout-sessions",
          headers: HEADERS,
          payload: JSON.stringify({ line_items: [{ item: { id: "SG-220" }, quantity: 2 }] }),
        })
      ).json();
      const done = (
        await app.inject({
          method: "POST",
          url: `/ucp/checkout-sessions/${created.id}/complete`,
          headers: HEADERS,
          payload: '{"payment":{}}',
        })
      ).json();
      const orderId = done.order.id as string;
      const lineId = created.line_items[0].id as string;

      const evtRes = await app.inject({
        method: "POST",
        url: `/admin/orders/${orderId}/events`,
        headers: { "x-admin-token": "admin-secret", "content-type": "application/json" },
        payload: JSON.stringify({
          type: "shipped",
          line_items: [{ id: lineId, quantity: 2 }],
          description: "Dispatched from warehouse A",
          webhook_url: `${receiverUrl}/hooks/orders`,
        }),
      });
      expect(evtRes.statusCode).toBe(200);
      const body = evtRes.json();
      expect(body.webhook).toMatchObject({ ok: true, attempts: 1, status: 200 });
      expect(body.order.line_items[0].status).toBe("fulfilled");
      expect(body.order.line_items[0].quantity.fulfilled).toBe(2);
      expect(schemas.validate("shopping/order.json", body.order).valid).toBe(true);

      // Verify the delivered webhook passed RFC 9421 with the exact raw bytes.
      expect(received).toBeDefined();
      const check = verifyHttpRequestSignature(
        { method: "POST", url: received!.url, headers: received!.headers, rawBody: received!.rawBody },
        [webhookSigner.publicJwk],
      );
      expect(check).toMatchObject({ ok: true, alg: "ES256", keyid: webhookSigner.keyid });
    });
  });
});
