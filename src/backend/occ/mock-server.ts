import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type { OccProduct, OccProductSearchPage } from "./types.js";

// A stand-in for an SAP Commerce 2205 B2B storefront's OCC API, until we have sandbox access.
// Prices depend on the B2B unit behind the bearer token, the way OCC prices a logged-in
// B2B customer's session.

interface MockItem {
  code: string;
  name: string;
  description: string;
  category: string;
  listPrice: number;
  stock: number;
  minOrderQuantity?: number;
  /** Volume breaks as [minQuantity, multiplier on the account's unit price]. */
  volumeBreaks?: [number, number][];
}

const ITEMS: MockItem[] = [
  { code: "HX-1040", name: "Hex Bolt M10 x 40, Zinc Plated (Box of 100)", description: "<p>DIN 933 hex bolt, <b>grade 8.8</b>, zinc plated.</p>", category: "Fasteners", listPrice: 24.9, stock: 1200, minOrderQuantity: 5, volumeBreaks: [[100, 0.95], [500, 0.9]] },
  { code: "HX-1060", name: "Hex Bolt M10 x 60, Zinc Plated (Box of 100)", description: "<p>DIN 933 hex bolt, grade 8.8, zinc plated.</p>", category: "Fasteners", listPrice: 31.5, stock: 40 },
  { code: "NW-10", name: "Hex Nut M10, Zinc Plated (Box of 200)", description: "<p>DIN 934 hex nut.</p>", category: "Fasteners", listPrice: 12.75, stock: 0 },
  { code: "SG-220", name: "Safety Gloves, Cut Level C, Size L (12 pairs)", description: "<p>EN 388 cut-resistant gloves.</p>", category: "Safety", listPrice: 48.0, stock: 300 },
];

/** Contract price multipliers per B2B unit; anything else gets list price. */
const CONTRACT_DISCOUNTS: Record<string, number> = { acme_industrial: 0.82, northwind_mro: 0.9 };

/** Demo OCC tokens: token -> B2B unit id. */
export const MOCK_OCC_TOKENS: Record<string, string> = {
  "occ-token-acme": "acme_industrial",
  "occ-token-northwind": "northwind_mro",
};

export function buildMockOcc(): FastifyInstance {
  const app = Fastify({ logger: false });
  const carts = new Map<string, { code: string; entries: { code: string; quantity: number }[]; costCenter?: string }>();
  const ordersByKey = new Map<string, { code: string; status: string; costCenter?: string; poNumber?: string }>();
  let seq = 1000;

  app.get<{ Params: { site: string }; Querystring: { query?: string; pageSize?: string } }>(
    "/occ/v2/:site/products/search",
    async (req) => {
      const factor = contractFactor(req);
      const terms = (req.query.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const pageSize = Math.min(Number(req.query.pageSize ?? 20) || 20, 100);
      const hits = ITEMS.filter((i) => terms.every((t) => `${i.name} ${i.category} ${i.code}`.toLowerCase().includes(t)));
      const page: OccProductSearchPage = {
        products: hits.slice(0, pageSize).map((i) => toOccProduct(i, factor, false)),
        pagination: { currentPage: 0, pageSize, totalResults: hits.length },
      };
      return page;
    },
  );

  app.get<{ Params: { site: string; code: string } }>("/occ/v2/:site/products/:code", async (req, reply) => {
    const item = ITEMS.find((i) => i.code === req.params.code);
    if (!item) {
      return reply.code(404).send({ errors: [{ type: "UnknownIdentifierError", message: `Product with code '${req.params.code}' not found!` }] });
    }
    return toOccProduct(item, contractFactor(req), true);
  });

  app.post("/occ/v2/:site/users/current/carts", async () => {
    const code = `occ-cart-${++seq}`;
    carts.set(code, { code, entries: [] });
    return { code, guid: code };
  });

  app.post<{ Params: { site: string; cartId: string }; Body: { product?: { code?: string }; quantity?: number } }>(
    "/occ/v2/:site/users/current/carts/:cartId/entries",
    async (req, reply) => {
      const cart = carts.get(req.params.cartId);
      if (!cart) return reply.code(404).send({ errors: [{ type: "CartError", message: "Cart not found" }] });
      const code = req.body?.product?.code ?? "";
      const quantity = req.body?.quantity ?? 0;
      cart.entries.push({ code, quantity });
      return { entry: { product: { code }, quantity } };
    },
  );

  app.put<{ Params: { site: string; cartId: string }; Querystring: { costCenterId?: string } }>(
    "/occ/v2/:site/users/current/carts/:cartId/costcenter",
    async (req, reply) => {
      const cart = carts.get(req.params.cartId);
      if (!cart) return reply.code(404).send({ errors: [{ type: "CartError", message: "Cart not found" }] });
      if (req.query.costCenterId) cart.costCenter = req.query.costCenterId;
      return { code: cart.code, costCenter: cart.costCenter };
    },
  );

  app.post<{ Params: { site: string }; Querystring: { cartId?: string; poNumber?: string } }>(
    "/occ/v2/:site/users/current/orders",
    async (req, reply) => {
      const idemKey = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined;
      if (idemKey && ordersByKey.has(idemKey)) return ordersByKey.get(idemKey)!;
      const cart = req.query.cartId ? carts.get(req.query.cartId) : undefined;
      if (!cart) return reply.code(404).send({ errors: [{ type: "CartError", message: "Cart not found" }] });
      const order = {
        code: `OCC-ORD-${++seq}`,
        status: "CREATED",
        ...(cart.costCenter ? { costCenter: cart.costCenter } : {}),
        ...(req.query.poNumber ? { poNumber: req.query.poNumber } : {}),
      };
      if (idemKey) ordersByKey.set(idemKey, order);
      return order;
    },
  );

  return app;
}

function contractFactor(req: FastifyRequest): number {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  const unit = token ? MOCK_OCC_TOKENS[token] : undefined;
  return unit ? CONTRACT_DISCOUNTS[unit] ?? 1 : 1;
}

// Rounded the way a price row would be stored; JSON numbers, as OCC returns them.
const round2 = (n: number) => Math.round(n * 100) / 100;

function toOccProduct(i: MockItem, factor: number, detail: boolean): OccProduct {
  const unit = round2(i.listPrice * factor);
  const product: OccProduct = {
    code: i.code,
    name: i.name,
    description: i.description,
    url: `/p/${i.code}`,
    price: { currencyIso: "USD", value: unit, priceType: "BUY" },
    stock: { stockLevelStatus: i.stock === 0 ? "outOfStock" : i.stock < 50 ? "lowStock" : "inStock", stockLevel: i.stock },
    categories: [{ code: i.category.toLowerCase(), name: i.category }],
  };
  if (i.minOrderQuantity) product.minOrderQuantity = i.minOrderQuantity;
  if (detail && i.volumeBreaks) {
    product.volumePrices = [[1, 1] as [number, number], ...i.volumeBreaks].map(([minQuantity, m]) => ({
      currencyIso: "USD",
      value: round2(unit * m),
      priceType: "BUY",
      minQuantity,
    }));
  }
  return product;
}
