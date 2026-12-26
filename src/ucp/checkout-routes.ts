import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { priceLines } from "../pricing.js";
import { SCOPE_CHECKOUT_MANAGE, SCOPE_ORDER_READ } from "./accounts.js";
import { type CartDeps, type Caller, identify, idempotent, lookupExternal, parseCartBody, quoteContext } from "./cart-routes.js";
import {
  type Checkout,
  type CheckoutStore,
  DEFAULT_TERM_ID,
  type OrderFulfillmentEvent,
  type OrderStore,
  TERM_OFFERS,
  paymentTerm,
  priceCheckout,
  toUcpCheckout,
  toUcpOrder,
} from "./checkout.js";
import { errorResponse } from "./catalog.js";
import { type WebhookSigner, sendOrderWebhook } from "./order-webhooks.js";
import type { AgentPolicy } from "./policy.js";
import { type QuoteRequest, advanceQuote } from "./quote.js";
import type { CheckoutChargesConfig } from "./shipping.js";

export interface CheckoutDeps extends CartDeps {
  checkouts: CheckoutStore;
  orders: OrderStore;
  storefrontOrigin: string;
  checkoutTtlMs: number;
  /** When true and `backend.placeOrder` exists, Complete returns `complete_in_progress` and finishes asynchronously. */
  asyncPlaceOrder?: boolean;
  /** Optional supplier-controlled agent policy (checked for order spend caps). */
  agentPolicy?: AgentPolicy;
  /** Optional deterministic shipping & tax calculation for Checkout totals. */
  checkoutCharges?: CheckoutChargesConfig;
  /** Optional signer for RFC 9421 outbound order event webhooks. */
  webhookSigner?: WebhookSigner;
  /** Business profile URL advertised in webhook `UCP-Agent` headers. */
  businessProfileUrl?: string;
  /** Test-only override for sending webhooks to local http:// receivers. */
  webhookFetch?: typeof fetch;
  allowInsecureWebhookHttp?: boolean;
}

interface CheckoutBody {
  cart_id?: unknown;
  line_items?: unknown;
  quote?: unknown;
  payment?: { selected_term_id?: unknown; instruments?: unknown };
}

/** Changes the Buyer didn't ask for: completing over one would charge a total they haven't seen. */
const UNSEEN_CHANGES = new Set(["quote_changed", "payment_term_changed"]);

export function registerCheckoutRoutes(app: FastifyInstance, base: string, deps: CheckoutDeps) {
  const rendering = { quoteCapability: deps.quoteCapability, storefrontOrigin: deps.storefrontOrigin };

  /** Reprices the Checkout, advances its quote, applies a term selection, saves, and renders it. */
  async function render(checkout: Checkout, caller: Caller, quote?: QuoteRequest, selection?: string) {
    const products = await deps.backend.getProducts(checkout.lines.map((l) => l.itemId), caller.account);
    const priced = priceLines(checkout.lines, products);
    const external = await lookupExternal(deps, quote);
    const step = advanceQuote(checkout.quote, quote, quoteContext(deps, priced, caller, deps.now(), external));
    checkout.quote = step.state;
    const result = priceCheckout(checkout, priced, selection, deps.checkoutCharges);
    if (checkout.quotable) checkout.reportedTermTotal = result.termTotal;
    await deps.checkouts.save(checkout);
    await syncCart(checkout);
    const messages = [...step.messages];
    if (checkout.lastCompletionError) {
      messages.push({ type: "error", code: "backend_unavailable", severity: "recoverable", content: checkout.lastCompletionError });
      delete checkout.lastCompletionError;
      await deps.checkouts.save(checkout);
    }
    return { priced, result, messages, body: toUcpCheckout(checkout, priced, result, messages, rendering) };
  }

  /** While a Cart and its Checkout are linked, the Checkout's lines and quote are reflected back (#929 §9). */
  async function syncCart(checkout: Checkout) {
    if (!checkout.cartId) return;
    const cart = await deps.carts.get(checkout.cartId);
    if (!cart) return;
    cart.lines = checkout.lines;
    cart.quote = checkout.quote;
    await deps.carts.save(cart);
  }

  async function ownCheckout(id: string, owner: string): Promise<Checkout | undefined> {
    const checkout = await deps.checkouts.get(id);
    if (!checkout || checkout.owner !== owner) return undefined;
    if (checkout.state === "open" && deps.now() >= checkout.expiresAt) return undefined;
    return checkout;
  }

  app.post<{ Body: CheckoutBody }>(`${base}/checkout-sessions`, async (req, reply) => {
    const caller = await identify(req, reply, deps, SCOPE_CHECKOUT_MANAGE);
    if (!caller) return reply;
    const cartId = req.body?.cart_id;
    if (cartId !== undefined && (typeof cartId !== "string" || cartId.length === 0)) {
      return reply.code(400).send(errorResponse("invalid_request", "cart_id must be a string"));
    }
    // With cart_id the Cart's contents are used and overlapping fields are ignored (cart/index.md).
    const input = cartId === undefined ? parseCartBody(req.body, caller.account !== undefined) : undefined;
    if (input && "error" in input) return reply.code(400).send(errorResponse("invalid_request", input.error));

    return idempotent(req, reply, deps, `${caller.owner}|checkout.create`, async () => {
      const now = deps.now();
      const fresh = { state: "open" as const, selectedTermId: DEFAULT_TERM_ID, createdAt: now, expiresAt: new Date(now.getTime() + deps.checkoutTtlMs) };
      if (cartId !== undefined) {
        const cart = await deps.carts.get(cartId);
        if (!cart || cart.owner !== caller.owner || now >= cart.expiresAt) return { statusCode: 404, body: errorResponse("not_found", "Cart not found") };
        // One open Checkout per Cart: converting again returns it.
        const existing = await deps.checkouts.openForCart(cart.id);
        if (existing && now < existing.expiresAt) return { statusCode: 200, body: (await render(existing, caller)).body };
        const checkout = await deps.checkouts.create({ ...fresh, owner: caller.owner, quotable: cart.quotable, cartId: cart.id, lines: cart.lines, quote: cart.quote });
        return { statusCode: 201, body: (await render(checkout, caller)).body };
      }
      const { lines, quote } = input as { lines: Checkout["lines"]; quote?: QuoteRequest };
      const checkout = await deps.checkouts.create({ ...fresh, owner: caller.owner, quotable: caller.account !== undefined, lines, quote: {} });
      return { statusCode: 201, body: (await render(checkout, caller, quote)).body };
    });
  });

  app.get<{ Params: { id: string } }>(`${base}/checkout-sessions/:id`, async (req, reply) => {
    const caller = await identify(req, reply, deps, SCOPE_CHECKOUT_MANAGE);
    if (!caller) return reply;
    const checkout = await ownCheckout(req.params.id, caller.owner);
    if (!checkout) return reply.code(404).send(errorResponse("not_found", "Checkout not found"));
    if (checkout.final) return checkout.final;
    if (checkout.state === "complete_in_progress") {
      const current = await render(checkout, caller);
      return toUcpCheckout(checkout, current.priced, { ...current.result, status: "complete_in_progress", messages: [] }, [], rendering);
    }
    return (await render(checkout, caller)).body;
  });

  app.put<{ Params: { id: string }; Body: CheckoutBody }>(`${base}/checkout-sessions/:id`, async (req, reply) => {
    const caller = await identify(req, reply, deps, SCOPE_CHECKOUT_MANAGE);
    if (!caller) return reply;
    const input = parseCartBody(req.body, caller.account !== undefined);
    if ("error" in input) return reply.code(400).send(errorResponse("invalid_request", input.error));
    const selection = req.body?.payment?.selected_term_id;
    if (selection !== undefined && typeof selection !== "string") {
      return reply.code(400).send(errorResponse("invalid_request", "payment.selected_term_id must be a string"));
    }

    return idempotent(req, reply, deps, `${caller.owner}|checkout.update:${req.params.id}`, async () => {
      const checkout = await ownCheckout(req.params.id, caller.owner);
      if (!checkout) return { statusCode: 404, body: errorResponse("not_found", "Checkout not found") };
      if (checkout.final) return { statusCode: 409, body: errorResponse("invalid_state", `Checkout is ${checkout.state} and can't be changed`) };
      if (checkout.state === "complete_in_progress") return { statusCode: 409, body: errorResponse("invalid_state", "Checkout completion is in progress and can't be changed") };
      // Update is a full replacement of the line items (checkout/index.md, Update Checkout).
      checkout.lines = input.lines;
      return { statusCode: 200, body: (await render(checkout, caller, input.quote, selection)).body };
    });
  });

  app.post<{ Params: { id: string }; Body: CheckoutBody }>(`${base}/checkout-sessions/:id/complete`, async (req, reply) => {
    const caller = await identify(req, reply, deps, SCOPE_CHECKOUT_MANAGE);
    if (!caller) return reply;
    if (typeof req.body?.payment !== "object" || req.body.payment === null) {
      return reply.code(400).send(errorResponse("invalid_request", "payment is required on complete"));
    }
    const instruments = req.body.payment.instruments ?? [];
    if (!Array.isArray(instruments)) return reply.code(400).send(errorResponse("invalid_request", "payment.instruments must be an array"));

    return idempotent(req, reply, deps, `${caller.owner}|checkout.complete:${req.params.id}`, async () => {
      const checkout = await ownCheckout(req.params.id, caller.owner);
      if (!checkout) return { statusCode: 404, body: errorResponse("not_found", "Checkout not found") };
      if (checkout.state === "completed") return { statusCode: 200, body: checkout.final! };
      if (checkout.state === "canceled") return { statusCode: 409, body: errorResponse("invalid_state", "Checkout is canceled") };
      if (checkout.state === "complete_in_progress") {
        const current = await render(checkout, caller);
        return { statusCode: 200, body: toUcpCheckout(checkout, current.priced, { ...current.result, status: "complete_in_progress", messages: [] }, [], rendering) };
      }

      // Reprice first. If that changed what the Buyer pays, return the new state instead of
      // completing, so the order is placed only at a total the Buyer has seen.
      const current = await render(checkout, caller);
      // No payment handlers are offered: orders are paid on account under the selected term. An
      // instrument means the Platform expects to pay some other way, so placing the order would
      // charge the Buyer in a way they didn't authorize.
      if (instruments.length > 0) {
        const unsupported = {
          type: "error", code: "payment_failed", severity: "recoverable", path: "$.payment.instruments",
          content: "This supplier takes no payment instruments: orders are invoiced to the account under the selected payment term. Complete with no instruments to order on account.",
        };
        const messages = [...((current.body.messages as unknown[]) ?? []), unsupported];
        return { statusCode: 200, body: { ...current.body, messages } };
      }
      const unseen =[...current.messages, ...current.result.messages].some((m) => UNSEEN_CHANGES.has(m.code));
      if (current.result.status !== "ready_for_complete" || unseen) return { statusCode: 200, body: current.body };
      if (deps.agentPolicy) {
        const cap = deps.agentPolicy.checkOrderTotal(current.result.termTotal, caller.owner);
        if (!cap.allowed) return { statusCode: cap.status, body: errorResponse(cap.code, cap.message) };
      }

      const now = deps.now();
      const offer = TERM_OFFERS.find((t) => t.id === checkout.selectedTermId)!;
      const q = checkout.quote;
      const acceptedQuote = q.status === "accepted" && q.id && q.subtotal !== undefined ? { id: q.id, subtotal: q.subtotal } : undefined;

      const finalizeOrder = async (backendOrderRef?: string) => {
        const order = await deps.orders.create({
          owner: checkout.owner,
          checkoutId: checkout.id,
          currency: current.priced.currency,
          lines: current.priced.lines,
          totals: current.result.totals,
          // Completing while quoted or pending closes the cycle; only an accepted quotation reaches the Order (#929 §8).
          ...(acceptedQuote ? { quote: acceptedQuote } : {}),
          acceptedTerm: paymentTerm(offer, current.result.base, now),
          ...(backendOrderRef ? { backendOrderRef } : {}),
          createdAt: now,
        });
        checkout.state = "completed";
        checkout.orderId = order.id;
        const done = { ...current.result, status: "completed" as const, messages: [] };
        checkout.final = toUcpCheckout(checkout, current.priced, done, [], rendering);
        await deps.checkouts.save(checkout);
        // The Cart has served its purpose (cart/index.md, Cart lifecycle after conversion).
        if (checkout.cartId) await deps.carts.delete(checkout.cartId);
        return checkout.final;
      };

      const placeInBackend = () =>
        deps.backend.placeOrder!({
          idempotencyKey: checkout.id,
          account: caller.account!,
          currency: current.priced.currency,
          lines: current.priced.lines.map((l) => ({ itemId: l.itemId, quantity: l.quantity })),
          ...(acceptedQuote ? { quote: acceptedQuote } : {}),
        });

      // Async completion (UCP "Accepted completion"): absorbs slow ERP order placement without blocking the agent.
      if (deps.asyncPlaceOrder && deps.backend.placeOrder && caller.account) {
        checkout.state = "complete_in_progress";
        await deps.checkouts.save(checkout);
        const inProgress = toUcpCheckout(checkout, current.priced, { ...current.result, status: "complete_in_progress", messages: [] }, [], rendering);
        // Ensure `order` is never present while complete_in_progress.
        delete inProgress.order;
        setImmediate(() => {
          void placeInBackend()
            .then((res) => finalizeOrder(res.orderRef))
            .catch(async (err) => {
              checkout.state = "open";
              checkout.lastCompletionError = `Order placement failed: ${(err as Error).message}; retry Complete.`;
              await deps.checkouts.save(checkout);
            });
        });
        return { statusCode: 200, body: inProgress };
      }

      const placed = deps.backend.placeOrder && caller.account ? await placeInBackend() : undefined;
      return { statusCode: 200, body: await finalizeOrder(placed?.orderRef) };
    });
  });

  app.post<{ Params: { id: string } }>(`${base}/checkout-sessions/:id/cancel`, async (req, reply) => {
    const caller = await identify(req, reply, deps, SCOPE_CHECKOUT_MANAGE);
    if (!caller) return reply;
    return idempotent(req, reply, deps, `${caller.owner}|checkout.cancel:${req.params.id}`, async () => {
      const checkout = await ownCheckout(req.params.id, caller.owner);
      if (!checkout) return { statusCode: 404, body: errorResponse("not_found", "Checkout not found") };
      if (checkout.final) return { statusCode: 409, body: errorResponse("invalid_state", `Checkout is already ${checkout.state}`) };
      const current = await render(checkout, caller);
      checkout.state = "canceled";
      checkout.final = toUcpCheckout(checkout, current.priced, { ...current.result, status: "canceled", messages: [] }, [], rendering);
      await deps.checkouts.save(checkout);
      return { statusCode: 200, body: checkout.final };
    });
  });

  app.get<{ Params: { id: string } }>(`${base}/orders/:id`, async (req, reply) => {
    const caller = await identify(req, reply, deps, SCOPE_ORDER_READ);
    if (!caller) return reply;
    const order = await deps.orders.get(req.params.id);
    if (!order || order.owner !== caller.owner) return reply.code(404).send(errorResponse("not_found", "Order not found"));
    return toUcpOrder(order, rendering);
  });

  if (deps.adminToken) {
    // Stands in for SAP webhookservices notifications: appends a fulfillment event, updates the
    // order snapshot, and optionally pushes an RFC 9421-signed full-snapshot webhook.
    app.post<{
      Params: { id: string };
      Body: { type?: unknown; line_items?: unknown; description?: unknown; webhook_url?: unknown };
    }>(`/admin/orders/:id/events`, async (req, reply) => {
      if (req.headers["x-admin-token"] !== deps.adminToken) return reply.code(401).send(errorResponse("unauthorized", "Admin token required"));
      const order = await deps.orders.get(req.params.id);
      if (!order) return reply.code(404).send(errorResponse("not_found", "Order not found"));
      const { type, line_items, description, webhook_url } = req.body ?? {};
      if (typeof type !== "string" || type.length === 0 || !Array.isArray(line_items)) {
        return reply.code(400).send(errorResponse("invalid_request", "type and line_items[] are required"));
      }
      const event: OrderFulfillmentEvent = {
        id: `evt_${randomUUID()}`,
        occurred_at: deps.now().toISOString(),
        type,
        line_items: line_items as { id: string; quantity: number }[],
        ...(typeof description === "string" ? { description } : {}),
      };
      order.fulfillmentEvents = [...(order.fulfillmentEvents ?? []), event];
      if (deps.orders.save) await deps.orders.save(order);
      const snapshot = toUcpOrder(order, rendering);

      let webhook;
      if (typeof webhook_url === "string" && deps.webhookSigner && deps.businessProfileUrl) {
        webhook = await sendOrderWebhook({
          webhookUrl: webhook_url,
          businessProfileUrl: deps.businessProfileUrl,
          order: snapshot,
          signer: deps.webhookSigner,
          eventId: event.id,
          now: deps.now(),
          ...(deps.webhookFetch ? { fetch: deps.webhookFetch } : {}),
          ...(deps.allowInsecureWebhookHttp ? { allowInsecureHttp: true } : {}),
        });
      }
      return reply.code(200).send({ order: snapshot, event, ...(webhook ? { webhook } : {}) });
    });
  }
}
