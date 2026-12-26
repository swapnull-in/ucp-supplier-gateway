import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type BeginResult, IDEMPOTENCY_TTL_MS, type IdempotencyStore } from "../idempotency.js";
import type { LineRequest, PricedLine } from "../pricing.js";
import type { Cart, CartStore } from "../ucp/cart.js";
import type { Checkout, CheckoutState, CheckoutStore, Order, OrderFulfillmentEvent, OrderStore, PaymentTerm, Total } from "../ucp/checkout.js";
import type { ExternalQuote, QuoteState } from "../ucp/quote.js";
import type { QuoteBook } from "../ucp/quote-book.js";
import type { QuoteSignature } from "../ucp/quote-signing.js";

// Minimal structural interface satisfied by `pg.Pool`, `pg.Client`, and compatible drivers,
// so the gateway keeps zero forced database runtime dependencies.
export interface SqlClient {
  query<R = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<{ rows: R[] }>;
}

const SCHEMA_PATH = fileURLToPath(new URL("./schema.sql", import.meta.url));

/** Runs the idempotent schema DDL in `src/store/schema.sql`. */
export async function migratePostgres(client: SqlClient): Promise<void> {
  const ddl = readFileSync(SCHEMA_PATH, "utf8");
  await client.query(ddl);
}

/** Restores `Date` fields inside a persisted JSONB `QuoteState`. */
export function deserializeQuoteState(raw: unknown): QuoteState {
  if (!raw || typeof raw !== "object") return {};
  const obj = { ...(raw as Record<string, unknown>) };
  if (typeof obj.expiresAt === "string") obj.expiresAt = new Date(obj.expiresAt);
  return obj as QuoteState;
}

/** Serializes a `QuoteState` for JSONB storage with ISO string timestamps. */
export function serializeQuoteState(quote: QuoteState): Record<string, unknown> {
  const out: Record<string, unknown> = { ...quote };
  if (quote.expiresAt instanceof Date) out.expiresAt = quote.expiresAt.toISOString();
  return out;
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

interface CartRow {
  id: string;
  owner: string;
  quotable: boolean;
  lines: LineRequest[];
  quote: Record<string, unknown>;
  created_at: Date | string;
  expires_at: Date | string;
}

export class PostgresCartStore implements CartStore {
  constructor(private readonly db: SqlClient) {}

  async create(cart: Omit<Cart, "id">): Promise<Cart> {
    const id = `cart_${randomUUID()}`;
    await this.db.query(
      `INSERT INTO carts (id, owner, quotable, lines, quote, created_at, expires_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7)`,
      [id, cart.owner, cart.quotable, JSON.stringify(cart.lines), JSON.stringify(serializeQuoteState(cart.quote)), cart.createdAt.toISOString(), cart.expiresAt.toISOString()],
    );
    return { ...cart, id };
  }

  async get(id: string): Promise<Cart | undefined> {
    const { rows } = await this.db.query<CartRow>(`SELECT * FROM carts WHERE id = $1`, [id]);
    const r = rows[0];
    if (!r) return undefined;
    return {
      id: r.id,
      owner: r.owner,
      quotable: r.quotable,
      lines: r.lines,
      quote: deserializeQuoteState(r.quote),
      createdAt: toDate(r.created_at),
      expiresAt: toDate(r.expires_at),
    };
  }

  async save(cart: Cart): Promise<void> {
    await this.db.query(
      `UPDATE carts SET lines = $2::jsonb, quote = $3::jsonb, expires_at = $4 WHERE id = $1`,
      [cart.id, JSON.stringify(cart.lines), JSON.stringify(serializeQuoteState(cart.quote)), cart.expiresAt.toISOString()],
    );
  }

  async delete(id: string): Promise<void> {
    await this.db.query(`DELETE FROM carts WHERE id = $1`, [id]);
  }
}

interface CheckoutRow {
  id: string;
  owner: string;
  quotable: boolean;
  cart_id: string | null;
  lines: LineRequest[];
  quote: Record<string, unknown>;
  state: CheckoutState;
  selected_term_id: string;
  reported_term_total: number | string | null;
  order_id: string | null;
  final: Record<string, unknown> | null;
  created_at: Date | string;
  expires_at: Date | string;
}

function rowToCheckout(r: CheckoutRow): Checkout {
  return {
    id: r.id,
    owner: r.owner,
    quotable: r.quotable,
    ...(r.cart_id !== null ? { cartId: r.cart_id } : {}),
    lines: r.lines,
    quote: deserializeQuoteState(r.quote),
    state: r.state,
    selectedTermId: r.selected_term_id,
    ...(r.reported_term_total !== null ? { reportedTermTotal: Number(r.reported_term_total) } : {}),
    ...(r.order_id !== null ? { orderId: r.order_id } : {}),
    ...(r.final !== null ? { final: r.final } : {}),
    createdAt: toDate(r.created_at),
    expiresAt: toDate(r.expires_at),
  };
}

export class PostgresCheckoutStore implements CheckoutStore {
  constructor(private readonly db: SqlClient) {}

  async create(checkout: Omit<Checkout, "id">): Promise<Checkout> {
    const id = `chk_${randomUUID()}`;
    await this.db.query(
      `INSERT INTO checkouts (id, owner, quotable, cart_id, lines, quote, state, selected_term_id, reported_term_total, order_id, final, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11::jsonb, $12, $13)`,
      [
        id,
        checkout.owner,
        checkout.quotable,
        checkout.cartId ?? null,
        JSON.stringify(checkout.lines),
        JSON.stringify(serializeQuoteState(checkout.quote)),
        checkout.state,
        checkout.selectedTermId,
        checkout.reportedTermTotal ?? null,
        checkout.orderId ?? null,
        checkout.final ? JSON.stringify(checkout.final) : null,
        checkout.createdAt.toISOString(),
        checkout.expiresAt.toISOString(),
      ],
    );
    return { ...checkout, id };
  }

  async get(id: string): Promise<Checkout | undefined> {
    const { rows } = await this.db.query<CheckoutRow>(`SELECT * FROM checkouts WHERE id = $1`, [id]);
    return rows[0] ? rowToCheckout(rows[0]) : undefined;
  }

  async openForCart(cartId: string): Promise<Checkout | undefined> {
    const { rows } = await this.db.query<CheckoutRow>(
      `SELECT * FROM checkouts WHERE cart_id = $1 AND state = 'open' LIMIT 1`,
      [cartId],
    );
    return rows[0] ? rowToCheckout(rows[0]) : undefined;
  }

  async save(checkout: Checkout): Promise<void> {
    await this.db.query(
      `UPDATE checkouts
       SET lines = $2::jsonb, quote = $3::jsonb, state = $4, selected_term_id = $5,
           reported_term_total = $6, order_id = $7, final = $8::jsonb, expires_at = $9
       WHERE id = $1`,
      [
        checkout.id,
        JSON.stringify(checkout.lines),
        JSON.stringify(serializeQuoteState(checkout.quote)),
        checkout.state,
        checkout.selectedTermId,
        checkout.reportedTermTotal ?? null,
        checkout.orderId ?? null,
        checkout.final ? JSON.stringify(checkout.final) : null,
        checkout.expiresAt.toISOString(),
      ],
    );
  }
}

interface OrderRow {
  id: string;
  owner: string;
  checkout_id: string;
  currency: string;
  lines: PricedLine[];
  totals: Total[];
  quote: { id: string; subtotal: number } | null;
  accepted_term: PaymentTerm;
  backend_order_ref?: string | null;
  fulfillment_events?: OrderFulfillmentEvent[];
  created_at: Date | string;
}

export class PostgresOrderStore implements OrderStore {
  constructor(private readonly db: SqlClient) {}

  async create(order: Omit<Order, "id">): Promise<Order> {
    const id = `ord_${randomUUID()}`;
    await this.db.query(
      `INSERT INTO orders (id, owner, checkout_id, currency, lines, totals, quote, accepted_term, backend_order_ref, fulfillment_events, created_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10::jsonb, $11)`,
      [
        id,
        order.owner,
        order.checkoutId,
        order.currency,
        JSON.stringify(order.lines),
        JSON.stringify(order.totals),
        order.quote ? JSON.stringify(order.quote) : null,
        JSON.stringify(order.acceptedTerm),
        order.backendOrderRef ?? null,
        JSON.stringify(order.fulfillmentEvents ?? []),
        order.createdAt.toISOString(),
      ],
    );
    return { ...order, id };
  }

  async get(id: string): Promise<Order | undefined> {
    const { rows } = await this.db.query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [id]);
    const r = rows[0];
    if (!r) return undefined;
    return {
      id: r.id,
      owner: r.owner,
      checkoutId: r.checkout_id,
      currency: r.currency,
      lines: r.lines,
      totals: r.totals,
      ...(r.quote !== null ? { quote: r.quote } : {}),
      acceptedTerm: r.accepted_term,
      ...(r.backend_order_ref ? { backendOrderRef: r.backend_order_ref } : {}),
      ...(r.fulfillment_events && r.fulfillment_events.length > 0 ? { fulfillmentEvents: r.fulfillment_events } : {}),
      createdAt: toDate(r.created_at),
    };
  }

  async save(order: Order): Promise<void> {
    await this.db.query(
      `UPDATE orders SET fulfillment_events = $2::jsonb, backend_order_ref = $3 WHERE id = $1`,
      [order.id, JSON.stringify(order.fulfillmentEvents ?? []), order.backendOrderRef ?? null],
    );
  }
}

interface ExternalQuoteRow {
  id: string;
  account_id: string;
  binding: string;
  subtotal: number | string;
  list_subtotal: number | string;
  expires_at: Date | string;
  signature: QuoteSignature | null;
}

export class PostgresQuoteBook implements QuoteBook {
  constructor(private readonly db: SqlClient) {}

  async issue(quote: Omit<ExternalQuote, "id"> & { id?: string }): Promise<ExternalQuote> {
    const id = quote.id ?? `qt_${randomUUID()}`;
    await this.db.query(
      `INSERT INTO external_quotes (id, account_id, binding, subtotal, list_subtotal, expires_at, signature)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        id,
        quote.accountId,
        quote.binding,
        quote.subtotal,
        quote.listSubtotal,
        quote.expiresAt.toISOString(),
        quote.signature ? JSON.stringify(quote.signature) : null,
      ],
    );
    return { ...quote, id };
  }

  async get(id: string): Promise<ExternalQuote | undefined> {
    const { rows } = await this.db.query<ExternalQuoteRow>(`SELECT * FROM external_quotes WHERE id = $1`, [id]);
    const r = rows[0];
    if (!r) return undefined;
    return {
      id: r.id,
      accountId: r.account_id,
      binding: r.binding,
      subtotal: Number(r.subtotal),
      listSubtotal: Number(r.list_subtotal),
      expiresAt: toDate(r.expires_at),
      ...(r.signature !== null ? { signature: r.signature } : {}),
    };
  }
}

interface IdempotencyRow {
  fingerprint: string;
  status_code: number | null;
  body: unknown;
  expires_at: Date | string;
}

/**
 * Postgres-backed UCP idempotency store. Uses a unique `(scope, key)` claim row;
 * errors propagate so `idempotent()` fails closed with HTTP 503 per UCP spec.
 */
export class PostgresIdempotencyStore implements IdempotencyStore {
  constructor(
    private readonly db: SqlClient,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = IDEMPOTENCY_TTL_MS,
  ) {}

  async begin(scope: string, key: string, fp: string): Promise<BeginResult> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + this.ttlMs).toISOString();

    await this.db.query(`DELETE FROM idempotency_keys WHERE scope = $1 AND key = $2 AND expires_at <= $3`, [scope, key, nowIso]);
    const inserted = await this.db.query<{ scope: string }>(
      `INSERT INTO idempotency_keys (scope, key, fingerprint, expires_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (scope, key) DO NOTHING
       RETURNING scope`,
      [scope, key, fp, expiresIso],
    );
    if (inserted.rows.length > 0) return { state: "new" };

    const { rows } = await this.db.query<IdempotencyRow>(
      `SELECT fingerprint, status_code, body, expires_at FROM idempotency_keys WHERE scope = $1 AND key = $2`,
      [scope, key],
    );
    const existing = rows[0];
    if (!existing) return { state: "in_flight" };
    if (existing.fingerprint !== fp) return { state: "conflict" };
    if (existing.status_code === null) return { state: "in_flight" };
    return { state: "replay", statusCode: existing.status_code, body: existing.body };
  }

  async complete(scope: string, key: string, statusCode: number, body: unknown): Promise<void> {
    await this.db.query(
      `UPDATE idempotency_keys SET status_code = $3, body = $4::jsonb WHERE scope = $1 AND key = $2`,
      [scope, key, statusCode, JSON.stringify(body)],
    );
  }

  async release(scope: string, key: string): Promise<void> {
    await this.db.query(`DELETE FROM idempotency_keys WHERE scope = $1 AND key = $2`, [scope, key]);
  }
}

export interface PersistedOAuthCode {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  account: { id: string; name: string };
  scopes: string[];
  expiresAt: number;
}

export interface PersistedOAuthToken {
  token: string;
  kind: "access" | "refresh";
  clientId: string;
  account: { id: string; name: string };
  scopes: string[];
  pairToken?: string;
  expiresAt: number;
}

/** Durable store for OAuth 2.0 authorization codes and access/refresh tokens. */
export interface OAuthStore {
  putCode(rec: PersistedOAuthCode): Promise<void>;
  consumeCode(code: string): Promise<PersistedOAuthCode | undefined>;
  putToken(rec: PersistedOAuthToken): Promise<void>;
  getToken(token: string, kind: "access" | "refresh"): Promise<PersistedOAuthToken | undefined>;
  deleteToken(token: string): Promise<void>;
}

export class PostgresOAuthStore implements OAuthStore {
  constructor(private readonly db: SqlClient) {}

  async putCode(rec: PersistedOAuthCode): Promise<void> {
    await this.db.query(
      `INSERT INTO oauth_codes (code, client_id, redirect_uri, code_challenge, account, scopes, expires_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)`,
      [rec.code, rec.clientId, rec.redirectUri, rec.codeChallenge, JSON.stringify(rec.account), JSON.stringify(rec.scopes), new Date(rec.expiresAt).toISOString()],
    );
  }

  async consumeCode(code: string): Promise<PersistedOAuthCode | undefined> {
    const { rows } = await this.db.query<{
      code: string; client_id: string; redirect_uri: string; code_challenge: string;
      account: { id: string; name: string }; scopes: string[]; expires_at: Date | string;
    }>(`DELETE FROM oauth_codes WHERE code = $1 RETURNING *`, [code]);
    const r = rows[0];
    if (!r) return undefined;
    return {
      code: r.code, clientId: r.client_id, redirectUri: r.redirect_uri,
      codeChallenge: r.code_challenge, account: r.account, scopes: r.scopes,
      expiresAt: toDate(r.expires_at).getTime(),
    };
  }

  async putToken(rec: PersistedOAuthToken): Promise<void> {
    await this.db.query(
      `INSERT INTO oauth_tokens (token, kind, client_id, account, scopes, pair_token, expires_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7)`,
      [rec.token, rec.kind, rec.clientId, JSON.stringify(rec.account), JSON.stringify(rec.scopes), rec.pairToken ?? null, new Date(rec.expiresAt).toISOString()],
    );
  }

  async getToken(token: string, kind: "access" | "refresh"): Promise<PersistedOAuthToken | undefined> {
    const { rows } = await this.db.query<{
      token: string; kind: "access" | "refresh"; client_id: string;
      account: { id: string; name: string }; scopes: string[]; pair_token: string | null; expires_at: Date | string;
    }>(`SELECT * FROM oauth_tokens WHERE token = $1 AND kind = $2`, [token, kind]);
    const r = rows[0];
    if (!r) return undefined;
    return {
      token: r.token, kind: r.kind, clientId: r.client_id, account: r.account, scopes: r.scopes,
      ...(r.pair_token !== null ? { pairToken: r.pair_token } : {}),
      expiresAt: toDate(r.expires_at).getTime(),
    };
  }

  async deleteToken(token: string): Promise<void> {
    await this.db.query(`DELETE FROM oauth_tokens WHERE token = $1`, [token]);
  }
}

/** Creates all durable stores backed by one `SqlClient` (e.g. a `pg.Pool`). */
export function createPostgresStores(client: SqlClient, now: () => number = Date.now) {
  return {
    carts: new PostgresCartStore(client),
    checkouts: new PostgresCheckoutStore(client),
    orders: new PostgresOrderStore(client),
    quoteBook: new PostgresQuoteBook(client),
    idempotency: new PostgresIdempotencyStore(client, now),
    oauth: new PostgresOAuthStore(client),
  };
}
