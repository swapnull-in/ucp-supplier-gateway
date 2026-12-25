import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { buildMockOcc } from "../src/backend/occ/mock-server.js";
import { OccBackend } from "../src/backend/occ/client.js";
import type { BeginResult, IdempotencyStore } from "../src/idempotency.js";
import {
  type SqlClient,
  createPostgresStores,
  deserializeQuoteState,
  serializeQuoteState,
} from "../src/store/postgres.js";
import { SCOPE_CART_MANAGE, StaticAccountResolver } from "../src/ucp/accounts.js";

/** Lightweight in-process fake matching the exact SQL statements used by Postgres*Store. */
function createFakePg(): SqlClient {
  const carts = new Map<string, Record<string, any>>();
  const checkouts = new Map<string, Record<string, any>>();
  const orders = new Map<string, Record<string, any>>();
  const quotes = new Map<string, Record<string, any>>();
  const idem = new Map<string, Record<string, any>>();

  const parseJson = (v: unknown) => (typeof v === "string" ? JSON.parse(v) : v);

  return {
    async query<R = Record<string, unknown>>(text: string, params: readonly unknown[] = []): Promise<{ rows: R[] }> {
      const q = text.replace(/\s+/g, " ").trim();
      if (q.startsWith("INSERT INTO carts")) {
        carts.set(params[0] as string, {
          id: params[0], owner: params[1], quotable: params[2], lines: parseJson(params[3]),
          quote: parseJson(params[4]), created_at: params[5], expires_at: params[6],
        });
        return { rows: [] };
      }
      if (q.startsWith("SELECT * FROM carts WHERE id =")) {
        const row = carts.get(params[0] as string);
        return { rows: row ? [row as R] : [] };
      }
      if (q.startsWith("UPDATE carts")) {
        const row = carts.get(params[0] as string);
        if (row) Object.assign(row, { lines: parseJson(params[1]), quote: parseJson(params[2]), expires_at: params[3] });
        return { rows: [] };
      }
      if (q.startsWith("DELETE FROM carts")) {
        carts.delete(params[0] as string);
        return { rows: [] };
      }
      if (q.startsWith("INSERT INTO checkouts")) {
        checkouts.set(params[0] as string, {
          id: params[0], owner: params[1], quotable: params[2], cart_id: params[3],
          lines: parseJson(params[4]), quote: parseJson(params[5]), state: params[6],
          selected_term_id: params[7], reported_term_total: params[8], order_id: params[9],
          final: params[10] ? parseJson(params[10]) : null, created_at: params[11], expires_at: params[12],
        });
        return { rows: [] };
      }
      if (q.startsWith("SELECT * FROM checkouts WHERE id =")) {
        const row = checkouts.get(params[0] as string);
        return { rows: row ? [row as R] : [] };
      }
      if (q.startsWith("SELECT * FROM checkouts WHERE cart_id =")) {
        for (const r of checkouts.values()) if (r.cart_id === params[0] && r.state === "open") return { rows: [r as R] };
        return { rows: [] };
      }
      if (q.startsWith("UPDATE checkouts")) {
        const row = checkouts.get(params[0] as string);
        if (row) {
          Object.assign(row, {
            lines: parseJson(params[1]), quote: parseJson(params[2]), state: params[3],
            selected_term_id: params[4], reported_term_total: params[5], order_id: params[6],
            final: params[7] ? parseJson(params[7]) : null, expires_at: params[8],
          });
        }
        return { rows: [] };
      }
      if (q.startsWith("INSERT INTO orders")) {
        orders.set(params[0] as string, {
          id: params[0], owner: params[1], checkout_id: params[2], currency: params[3],
          lines: parseJson(params[4]), totals: parseJson(params[5]), quote: params[6] ? parseJson(params[6]) : null,
          accepted_term: parseJson(params[7]), backend_order_ref: params[8], created_at: params[9],
        });
        return { rows: [] };
      }
      if (q.startsWith("SELECT * FROM orders WHERE id =")) {
        const row = orders.get(params[0] as string);
        return { rows: row ? [row as R] : [] };
      }
      if (q.startsWith("INSERT INTO external_quotes")) {
        quotes.set(params[0] as string, {
          id: params[0], account_id: params[1], binding: params[2], subtotal: String(params[3]),
          list_subtotal: String(params[4]), expires_at: params[5], signature: params[6] ? parseJson(params[6]) : null,
        });
        return { rows: [] };
      }
      if (q.startsWith("SELECT * FROM external_quotes WHERE id =")) {
        const row = quotes.get(params[0] as string);
        return { rows: row ? [row as R] : [] };
      }
      if (q.startsWith("DELETE FROM idempotency_keys WHERE scope = $1 AND key = $2 AND expires_at")) {
        const k = `${params[0]}\0${params[1]}`;
        const row = idem.get(k);
        if (row && Date.parse(row.expires_at) <= Date.parse(params[2] as string)) idem.delete(k);
        return { rows: [] };
      }
      if (q.startsWith("INSERT INTO idempotency_keys")) {
        const k = `${params[0]}\0${params[1]}`;
        if (idem.has(k)) return { rows: [] };
        idem.set(k, { scope: params[0], key: params[1], fingerprint: params[2], status_code: null, body: null, expires_at: params[3] });
        return { rows: [{ scope: params[0] } as R] };
      }
      if (q.startsWith("SELECT fingerprint, status_code, body, expires_at FROM idempotency_keys")) {
        const row = idem.get(`${params[0]}\0${params[1]}`);
        return { rows: row ? [row as R] : [] };
      }
      if (q.startsWith("UPDATE idempotency_keys")) {
        const row = idem.get(`${params[0]}\0${params[1]}`);
        if (row) Object.assign(row, { status_code: params[2], body: parseJson(params[3]) });
        return { rows: [] };
      }
      if (q.startsWith("DELETE FROM idempotency_keys")) {
        idem.delete(`${params[0]}\0${params[1]}`);
        return { rows: [] };
      }
      throw new Error(`Unhandled SQL in fake: ${q}`);
    },
  };
}

describe("Postgres stores contract", () => {
  it("round-trips Date fields in QuoteState", () => {
    const exp = new Date("2026-12-31T00:00:00.000Z");
    const serialized = serializeQuoteState({ status: "quoted", id: "qt_1", subtotal: 100, expiresAt: exp });
    expect(serialized.expiresAt).toBe(exp.toISOString());
    const restored = deserializeQuoteState(serialized);
    expect(restored.expiresAt).toBeInstanceOf(Date);
    expect(restored.expiresAt!.toISOString()).toBe(exp.toISOString());
  });

  it("persists carts, checkouts (openForCart), orders, external quotes, and idempotency keys", async () => {
    let nowMs = Date.parse("2026-12-25T10:00:00Z");
    const stores = createPostgresStores(createFakePg(), () => nowMs);
    const createdAt = new Date(nowMs);
    const expiresAt = new Date(nowMs + 3600_000);

    const cart = await stores.carts.create({
      owner: "acct:acme", quotable: true, lines: [{ itemId: "SG-220", quantity: 5 }],
      quote: { status: "quoted", id: "qt_1", subtotal: 5000, expiresAt }, createdAt, expiresAt,
    });
    const loadedCart = await stores.carts.get(cart.id);
    expect(loadedCart?.quote.expiresAt).toBeInstanceOf(Date);
    expect(loadedCart?.quote.id).toBe("qt_1");

    const chk = await stores.checkouts.create({
      owner: "acct:acme", quotable: true, cartId: cart.id, lines: cart.lines, quote: cart.quote,
      state: "open", selectedTermId: "net_30", reportedTermTotal: 5000, createdAt, expiresAt,
    });
    expect((await stores.checkouts.openForCart(cart.id))?.id).toBe(chk.id);
    chk.state = "completed";
    await stores.checkouts.save(chk);
    expect(await stores.checkouts.openForCart(cart.id)).toBeUndefined();

    const ord = await stores.orders.create({
      owner: "acct:acme", checkoutId: chk.id, currency: "USD", lines: [], totals: [{ type: "total", amount: 5000 }],
      quote: { id: "qt_1", subtotal: 5000 }, acceptedTerm: { id: "net_30", title: "Net 30", schedules: [] }, createdAt,
    });
    expect((await stores.orders.get(ord.id))?.quote).toEqual({ id: "qt_1", subtotal: 5000 });

    const eq = await stores.quoteBook.issue({
      id: "qt_ext", accountId: "acme", binding: "b", subtotal: 4500, listSubtotal: 5000, expiresAt,
    });
    expect((await stores.quoteBook.get(eq.id))?.subtotal).toBe(4500);

    // Idempotency lifecycle: new -> in_flight -> replay -> conflict -> expired -> new
    expect(await stores.idempotency.begin("s", "k1", "fpA")).toEqual({ state: "new" });
    expect(await stores.idempotency.begin("s", "k1", "fpA")).toEqual({ state: "in_flight" });
    expect(await stores.idempotency.begin("s", "k1", "fpB")).toEqual({ state: "conflict" });
    await stores.idempotency.complete("s", "k1", 201, { id: "cart_1" });
    expect(await stores.idempotency.begin("s", "k1", "fpA")).toEqual({ state: "replay", statusCode: 201, body: { id: "cart_1" } });
    nowMs += 49 * 3600_000;
    expect(await stores.idempotency.begin("s", "k1", "fpB")).toEqual({ state: "new" });
    await stores.idempotency.release("s", "k1");
    expect(await stores.idempotency.begin("s", "k1", "fpB")).toEqual({ state: "new" });
  });

  it("fails closed with 503 when idempotency store throws", async () => {
    const occ = buildMockOcc();
    const occUrl = await occ.listen({ port: 0, host: "127.0.0.1" });
    const brokenIdem: IdempotencyStore = {
      async begin(): Promise<BeginResult> {
        throw new Error("db down");
      },
      async complete() {},
      async release() {},
    };
    const app = buildApp({
      backend: new OccBackend({ baseUrl: occUrl, siteId: "powertools", tokenFor: async () => "occ-token-acme" }),
      accounts: new StaticAccountResolver({ "tok-acme": { account: { id: "acme_industrial", name: "Acme" }, scopes: [SCOPE_CART_MANAGE] } }),
      publicOrigin: "https://agents.supplier.example",
      storefrontOrigin: "https://supplier.example",
      idempotency: brokenIdem,
    });
    const res = await app.inject({
      method: "POST",
      url: "/ucp/carts",
      headers: { "ucp-agent": 'profile="https://agent.example/.well-known/ucp"', authorization: "Bearer tok-acme", "idempotency-key": "k-down", "content-type": "application/json" },
      payload: JSON.stringify({ line_items: [{ item: { id: "SG-220" }, quantity: 1 }] }),
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().messages[0].code).toBe("backend_unavailable");
    await app.close();
    await occ.close();
  });
});
