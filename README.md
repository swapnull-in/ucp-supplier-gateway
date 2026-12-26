# ucp-supplier-gateway

**A reference supplier-side endpoint for the [Universal Commerce Protocol (UCP)](https://ucp.dev),
over REST and MCP, in front of a B2B commerce backend.**

It lets AI agents and procurement platforms search a supplier's catalog, build carts, and
request or negotiate **quotes**, all at the **linked buyer account's contract and volume prices**,
without changing the backend. The first backend adapter targets **SAP Commerce (OCC v2)**,
including on-premise 2205 systems that won't get native agent support.

> **Status: reference implementation, not production-ready.** The SAP backend is a mock built
> from SAP's OCC documentation, buyer identity uses static demo tokens, and stores are
> in-memory. See [Limitations](#limitations).

## Why

B2B buying is quote-led and account-priced: the same item has a different price for every
customer, volume breaks, minimum order quantities, and "call for quote". UCP's B2B work (the
[B2B Procurement charter, #947](https://github.com/Universal-Commerce-Protocol/ucp/issues/947),
and the [quote proposal, #929](https://github.com/Universal-Commerce-Protocol/ucp/issues/929))
is just starting. This project shows, in working and tested code, what the supplier side of
that looks like against a legacy ERP-backed storefront.

## What it implements

| UCP capability | REST | MCP tool | Notes |
|---|---|---|---|
| Discovery | `GET /.well-known/ucp` | — | Business profile advertising REST and MCP services |
| `dev.ucp.shopping.catalog.search` | `POST /ucp/catalog/search` | `search_catalog` | Account pricing with identity linking |
| `dev.ucp.shopping.catalog.lookup` | `POST /ucp/catalog/lookup` | `lookup_catalog` | Batch lookup with `inputs` correlation and `not_found` messages |
| `dev.ucp.shopping.cart` | `POST/GET/PUT /ucp/carts…`, `POST …/cancel` | `create_cart`, `get_cart`, `update_cart`, `cancel_cart` | Contract and volume pricing, MOQ and stock messages, expiry |
| `dev.ucp.shopping.checkout` | `POST/GET/PUT /ucp/checkout-sessions…`, `POST …/complete`, `POST …/cancel` | `create_checkout`, `get_checkout`, `update_checkout`, `complete_checkout`, `cancel_checkout` | From a cart via `cart_id` (one open checkout per cart, changes reflected back) or from line items |
| `dev.ucp.shopping.order` | `GET /ucp/orders/:id` | `get_order` | Placed on complete; carries the accepted quotation and payment term |
| `dev.ucp.common.payment.terms` | `payment` on checkout and order | same tools | Net 30 (default) and Net 60 with a 1.5% fee, paid on account by invoice |
| Quote extension ([#929](https://github.com/Universal-Commerce-Protocol/ucp/issues/929), draft) | `quote` on cart, checkout and order | same tools | Firm quotes, price proposals, pending review, accept by id, invalidation, Cart to Checkout to Order |

Protocol behaviour that's implemented and tested:
- **Conformance:** every response is validated in tests against the **official UCP JSON
  Schemas** (vendored from release `2026-08-25`) and the **draft quote schema** from PR #930.
- **Idempotency** per UCP: SHA-256 of the raw request body, `409` on key reuse with a different
  body, replay with `Idempotent-Replayed: true`, and server errors aren't stored, so retries
  work after recovery. Also honoured for MCP via `meta["idempotency-key"]`.
- **Two-layer errors:** transport errors as HTTP status (REST) or JSON-RPC `-32000` (MCP);
  business outcomes as UCP `messages` with severity and JSONPath `path`.
- **Access control:** carts and quotes are scoped to the buyer account; other accounts get
  `not_found`. Quoting requires a linked account (`identity_required` otherwise).
- **Money** is always integer minor units; decimal backend prices convert without float maths.
- **Quote signing (`quote.signature`):** JWS JSON General Serialization over RFC 8785 canonical JSON, keys published in `/.well-known/ucp` `keys[]`, selected by (`kid`, `alg`), binding `profile_urls` (configured via `QUOTE_SIGNING_JWK`, `QUOTE_SIGNING_ALG`, and `PROFILE_URLS`).
- **RFC 9421 request signature verification:** verifies `Signature-Input`, `Signature`, and RFC 9530 `Content-Digest` (`ES256`, `ES384`, `EdDSA`, plus WBA `signature-agent;key="<label>"`) whenever signature headers are present, and rejects unsigned requests with `401` when `REQUIRE_SIGNATURES=1`.
- **Postgres-ready stores (`src/store/`):** `PostgresCartStore`, `PostgresCheckoutStore`, `PostgresOrderStore`, `PostgresQuoteBook`, and `PostgresIdempotencyStore` with `src/store/schema.sql` (including fail-closed `503` when the idempotency store fails).
- **OCC order placement & async completion:** `OccBackend.placeOrder()` calls OCC v2 carts/entries/costcenter/orders with idempotency keys; set `ASYNC_PLACE_ORDER=1` to return `complete_in_progress` (without `order`) while backend placement finishes.
- **Signed outbound order webhooks (`src/ucp/order-webhooks.ts`):** `POST /admin/orders/:id/events` appends fulfillment events, updates line `fulfilled` / `status`, and pushes full-snapshot RFC 9421-signed webhooks with `Webhook-Id`, `Webhook-Timestamp`, and retry backoff.
- **OAuth 2.0 identity linking (`src/ucp/oauth.ts`):** RFC 8414 metadata at `/.well-known/oauth-authorization-server`, mandatory PKCE S256 authorization code flow, refresh token rotation, and RFC 7009 revocation (enabled via `OAUTH_CLIENTS_JSON`, durable via `PostgresOAuthStore`).
- **Supplier policy & controls (`src/ucp/policy.ts`):** per-caller rate limits (`429`), quote-only mode (`403`), SKU allow/deny list, spend cap, and structured audit callback.
- **Deterministic B2B shipping & tax (`src/ucp/shipping.ts`):** optional `fulfillment` (with free-shipping threshold) and `tax` totals on Checkout.
- **Second backend adapter (`src/backend/json-catalog/adapter.ts`):** ERP JSON catalog export with account price overrides and idempotent `placeOrder` (`JSON_CATALOG_PATH`).
- **Self-hosting:** `Dockerfile`, `docker-compose.yml` (Postgres 17 + gateway), and `.env.example`.

## Quick start

Requires Node.js 22+ and pnpm.

```bash
pnpm install
pnpm test          # 156 tests, including schema conformance, quote signing, RFC 9421, OAuth, webhooks, policy, shipping/tax, JSON catalog, Postgres, async checkout and MCP
pnpm start         # mock SAP OCC on :9002, gateway on :8080
```

### REST

```bash
H='UCP-Agent: profile="https://agent.example/profile.json"'
A='authorization: Bearer demo-token-acme'     # a linked buyer account (demo token)
J='content-type: application/json'

# Same search, anonymous vs. Acme's contract prices
curl -s -X POST localhost:8080/ucp/catalog/search -H "$H" -H "$J" -d '{"query":"hex bolt"}'
curl -s -X POST localhost:8080/ucp/catalog/search -H "$H" -H "$A" -H "$J" -d '{"query":"hex bolt"}'

# Cart for 500 boxes (volume break) and ask for a firm quote
curl -s -X POST localhost:8080/ucp/carts -H "$H" -H "$A" -H "$J" -H 'idempotency-key: demo-1' \
  -d '{"line_items":[{"item":{"id":"HX-1040"},"quantity":500}],"quote":{"proposal":{}}}'

# Accept it: PUT the same line items with quote.accepted_id = the returned quote.id

# Check out on account: the accepted quotation carries over, Net 30 is selected by default
curl -s -X POST localhost:8080/ucp/checkout-sessions -H "$H" -H "$A" -H "$J" -H 'idempotency-key: demo-2' \
  -d '{"cart_id":"cart_…","line_items":[]}'
curl -s -X POST localhost:8080/ucp/checkout-sessions/chk_…/complete -H "$H" -H "$A" -H "$J" -H 'idempotency-key: demo-3' \
  -d '{"payment":{}}'
curl -s localhost:8080/ucp/orders/ord_… -H "$H" -H "$A"
```

### MCP

Point any MCP client at `http://localhost:8080/ucp/mcp` (streamable HTTP). Send the buyer's
token as an `Authorization: Bearer` header, and include UCP metadata in every call:

```json
{ "name": "search_catalog",
  "arguments": { "meta": { "ucp-agent": { "profile": "https://agent.example/profile.json" } },
                 "catalog": { "query": "hex bolt" } } }
```

### Quotes, end to end

| Buyer sends (`cart.quote`) | Default policy answers | Result |
|---|---|---|
| `{ "proposal": {} }` | Firm quotation at the current account price | `quoted` with `id` and `expires_at` (a price lock) |
| `{ "proposal": { "subtotal": … } }` within 3% below current | Accept | `accepted`; totals carry one signed `quote` entry |
| … within 10% below | Send to a person | `pending` until a person answers (see the admin routes below) |
| … lower | Decline | `declined` |
| `{ "accepted_id": "qt_…" }` | Accept that quotation if it's current | `accepted`, or `quote_changed` if stale |
| `{ "accepted_id": "qt_…" }` for a quotation issued **outside the cart** | Accept if it's for this account, the same items and quantities (any order), and unexpired | `accepted`, or `quote_changed` |
| Line items or quantities change | — | Quotation invalidated, `quote_changed` warning |
| *(Business withdraws a `quoted` or `accepted` quotation)* | — | `withdrawn`, id and subtotal kept, price removed, `quote_changed` reported once |
| *(The account price for the same lines falls below a quotation and its list price at issue)* | — | Re-issued as `quoted` at the lower price under a new id, `quote_changed`; the Buyer accepts the new id |

The policy is a pluggable interface (`QuotePolicy`), so rules, a model or a sales desk can decide.
`new ThresholdQuotePolicy(0.03, 0.1, false)` answers `{}` with `quote_unavailable` instead of a
quotation, for a Business whose answer would reveal its floor (the MAY discussed on #929).

### Checkout and orders

Account buyers check out **on account**: there are no payment handlers, and the Checkout offers
two [payment terms](https://ucp.dev/2026-08-25/specification/payment/extensions/terms), Net 30
(the default) and Net 60 with a 1.5% fee, which appears as its own `fee` totals entry. The
selected term's invoice amount always equals the Checkout `total`. Complete takes `payment: {}`.

- **Cart to Checkout:** `cart_id` carries the cart's lines and quote state forward with the same
  ids; a `quote` sent with it is ignored. Converting the same cart again returns the open
  Checkout. While both exist, changes on the Checkout are reflected back to the Cart, and the
  Cart is cleared when the order is placed.
- **Quote on Checkout:** propose and accept on the Checkout with Update, exactly as on a Cart.
  Completing while `quoted` or `pending` pays the totals as they stand, and the Order carries no
  quote; only an accepted quotation reaches the Order, as `{id, subtotal}`.
- **`payment_term_changed`** is reported whenever the amount due under the selected term changes
  between responses, including when a quotation is accepted, as #929 requires.
- **No surprise totals at completion.** Complete reprices first. If that changes what the buyer
  pays (a re-issued quotation, a new term amount), the Checkout comes back with the warnings and
  no order, so the buyer can review it; the next Complete places the order at the new total.
- **Without a linked account** there is nothing to pay with, so the Checkout is
  `requires_escalation` with a `continue_url` to the storefront.
- The **Order** carries the line items, totals, the accepted quotation and the accepted term
  (`payment.accepted_term`), now with the invoice's `due_at`. A completed Checkout is immutable.

With `ADMIN_TOKEN` set, two routes stand in for a sales desk:

| Route | Does |
|---|---|
| `POST /admin/carts/:id/quote` | `{"status":"quoted","subtotal":…}` or `{"status":"declined"}` answers a pending proposal; `{"status":"withdrawn"}` revokes a quotation |
| `POST /admin/quotes` | Issues a quotation outside any cart: `{"account_id","currency","subtotal","line_items"}`; the Buyer accepts it on a cart by id |

## Conformance runner for the quote extension (#929)

A black-box checker for **any** UCP Business that advertises the #929 quote extension on Cart.
It discovers the Business through `/.well-known/ucp`, runs the extension's lifecycle over REST,
and reports each vector against the #929 section it checks. If the Business also advertises
Checkout, it checks the Cart to Checkout to Order projection too.

Run it without cloning anything, as a single dependency-free file:

```bash
npx ucp-quote-conformance --origin https://business.example --token <buyer access token> --item SKU-1:10
```

or in CI, as a GitHub Action:

```yaml
- uses: swapnull-in/ucp-supplier-gateway@v0.5.0
  with:
    origin: https://business.example
    token: ${{ secrets.UCP_TEST_BUYER_TOKEN }}
    items: SKU-1:10 SKU-2:20
```

From a checkout of this repo:

```bash
pnpm conformance --origin https://business.example --token <buyer access token> \
  --item SKU-1:10 --item SKU-2:20          # orderable test items; the second enables extra-line checks
  [--proposal 12345]                       # if the Business answers {} with quote_unavailable
  [--admin-token … --account-id …]         # this gateway's admin routes, for withdraw and out-of-band vectors
  [--place-orders]                         # complete test checkouts to check the Order: places REAL orders
  [--json]
```

| Vectors | What they check |
|---|---|
| `DISCOVERY`, `SCHEMA` | Cart and the extension are advertised; every cart response validates against the #930 draft schema |
| `Q-IDLE`, `Q-QUOTED`, `Q-ACCEPT`, `Q-REPEAT`, `Q-IMMUT` | Idle `{}`; quotation shape; accept by id with exactly one signed `quote` totals entry; repeat is a no-op; ids are immutable |
| `Q-INVAL`, `Q-REUSE`, `Q-STALE`, `Q-BOTH` | Quantity changes invalidate; invalidated or unknown ids fail closed with `quote_changed`; proposal plus `accepted_id` gets `quote_unavailable` |
| `Q-SIG`, `Q-SIG-IMMUT` | Optional signed quotes (`#929` Dec 2026 thread): JWS JSON General Serialization over RFC 8785 JCS, keys from profile `keys[]` selected by (`kid`, `alg`), `profile_urls` binding, required `quote_signing_kids`, and unchanged signature across `quoted` → `accepted` → `GET` (skips cleanly if unsigned) |
| `Q-WITHDRAW`, `Q-OOB` | Withdrawal keeps id and subtotal; out-of-band quotations bind by items, quantities and currency (needs Business hooks) |
| `Q-CO` | Cart to Checkout keeps a quoted and an accepted quotation's id and status, with one `quote` totals entry (needs Checkout; the test checkouts are canceled afterwards) |
| `Q-ORDER`, `Q-DONE` | The Order carries only the accepted quotation's `{id, subtotal}`; completing while quoted leaves no Order quote (needs `--place-orders`) |

The test token needs `dev.ucp.shopping.checkout:manage` (and `dev.ucp.shopping.order:read` for
the Order vectors); without it the checkout vectors are skipped, not failed. Vectors that can't be
observed from outside (expiry over time, currency or unit changes, Platform behaviour) are
reported **N/A with the reason**, never as passes. It exits non-zero on any failure, so it can gate
CI. Against this gateway with `--place-orders`: 18 passed, 0 failed, 6 not observable.
The runner is tested against deliberately broken Businesses (silent invalidation, duplicate totals
entries, quote state leaking onto the Order, a missing capability) to make sure it fails them.

## Architecture

```
 AI agent / procurement platform
        │ UCP over REST            │ UCP over MCP (streamable HTTP)
        ▼                          ▼
 ┌──────────── ucp-supplier-gateway ─────────────┐
 │ profile · catalog · cart · quote extension     │  MCP tools are translated onto the
 │ identity → account · idempotency · validation  │  REST routes in-process: one implementation
 │ pricing: contract · volume breaks · MOQ · stock│
 └────────────────────┬───────────────────────────┘
                      │ CommerceBackend port (swappable)
                      ▼
          SAP Commerce OCC v2  (mock included)
```

| Path | What |
|---|---|
| `src/backend/types.ts` | Canonical catalog model and the `CommerceBackend` port |
| `src/backend/occ/` | SAP Commerce OCC v2 adapter, plus a mock B2B storefront |
| `src/pricing.ts` | Pure line pricing: volume breaks, MOQ, stock, currency checks |
| `src/ucp/` | Profile, catalog and cart routes, quote state machine, schemas |
| `src/mcp.ts` | UCP MCP binding (official MCP TypeScript SDK) |
| `src/idempotency.ts` | UCP replay protection |
| `conformance/` | Black-box conformance runner for the #929 quote extension; `package/` is the published single-file CLI |
| `vendor/` | Official UCP schemas (Apache-2.0) and the draft quote schema |

Run against a real OCC system by setting `OCC_BASE_URL` and `OCC_SITE_ID`. In production,
set `PUBLIC_ORIGIN`. The quote extension's namespace is derived from it, so its served schema
passes UCP authority binding.

## Limitations

- **No real SAP system tested yet.** OCC field names follow SAP's documentation and still need
  checking against a 2205 sandbox.
- **Identity linking is stubbed:** static tokens map to buyer accounts. Production needs a UCP
  identity-linking OAuth server.
- **Quote signing uses an ephemeral key by default in the demo.** Set `QUOTE_SIGNING_JWK` in production so keys persist across restarts.
- **RFC 9421 request signatures are verified when present, and opt-in enforced.** Set `REQUIRE_SIGNATURES=1` to reject unsigned requests; `/.well-known/ucp` stays public.
- **Optional Postgres persistence via `DATABASE_URL`.** Install `pg` in deployment; otherwise stores default to in-memory for local demos.
- **Optional OAuth 2.0 identity linking via `OAUTH_CLIENTS_JSON`.** Static demo tokens remain enabled alongside OAuth for local testing.
- **On-account payment only.** No payment handlers; a complete that sends a payment instrument is
  refused with `payment_failed` rather than invoiced. No tax or shipping calculation
  (they go on the invoice), no fulfillment selection, and orders aren't sent to the backend yet.
  No confirmation email, which UCP requires of a production Business.
- **The quote extension follows a draft** (#929 / PR #930) and will change with it. It is served
  under the gateway's own namespace until `dev.ucp.common.quote` is released.
- **Price falls under a quotation: our own rule, pending the spec.** If the account price for the
  same lines falls below both a `quoted` or `accepted` quotation and the list price when it was
  issued, the gateway re-issues it at the lower price under a new id (a subtotal never changes for
  an id) and reports `quote_changed`, so the buyer never pays more than today's price. The new
  quotation is `quoted`, even if the old one was accepted: accepting is the Buyer's act, so the
  Buyer accepts the new id. A rise leaves the quotation alone, and so does a quotation set above
  list on purpose, until the price falls below list. Every quotation records the account's
  subtotal for its lines when it's issued, including one issued by the desk outside the cart, and
  the rule also runs when an `accepted_id` is accepted, so a stale desk quotation isn't kept as a
  premium. The draft spec doesn't settle this yet; see
  the discussion on
  [#929](https://github.com/Universal-Commerce-Protocol/ucp/issues/929#issuecomment-7151328635).

## Open design questions

1. **Backend credentials per buyer account.** OCC prices a B2B customer's *session*, so account
   pricing needs an OCC token per buyer organisation (a technical customer per unit, token
   exchange, or price rows via the Integration API).
2. **Slow ERP pricing.** Customer prices often come from the ERP (ECC/S/4HANA) in real time.
   The likely answer is caching with short TTLs, and `pending` or async responses when pricing is slow.

## Roadmap

- Postgres stores; RFC 9421 signature verification; real identity linking
- Track #929 / #877 / #969 as they evolve; per-line quoted prices if the spec adds them
- Orders placed in the backend (OCC `placeOrder` with the B2B cost center), with async
  completion (`complete_in_progress`) for slow backends; fulfillment and tax
- A second backend adapter

## Contributing

Issues and pull requests are welcome, especially from people running SAP Commerce or other
B2B backends who can test against real systems. Please run `pnpm test` and `pnpm typecheck`
before opening a PR.

## License

[Apache-2.0](LICENSE). Includes UCP schemas under Apache-2.0; see [NOTICE](NOTICE).
