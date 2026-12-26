import { readFileSync } from "node:fs";
import type { BuyerAccount, CatalogProduct, CommerceBackend, PlaceOrderRequest, PlaceOrderResult, SearchQuery } from "../types.js";

// Second CommerceBackend adapter: serves a B2B catalog from a JSON ERP export file (or in-memory array),
// demonstrating that the gateway is backend-agnostic and not tied to SAP Commerce OCC.

export interface JsonCatalogItem extends CatalogProduct {
  /** Optional per-account contract price overrides (minor units). */
  accountPrices?: Record<string, number>;
}

export class JsonCatalogBackend implements CommerceBackend {
  readonly #items: readonly JsonCatalogItem[];
  readonly #orders = new Map<string, PlaceOrderResult>();
  #seq = 1000;

  constructor(items: readonly JsonCatalogItem[]) {
    this.#items = items;
  }

  /** Loads catalog items from a JSON file produced by an ERP export. */
  static fromFile(path: string): JsonCatalogBackend {
    const raw = JSON.parse(readFileSync(path, "utf8")) as JsonCatalogItem[];
    if (!Array.isArray(raw)) throw new Error("JSON catalog must be an array of items");
    return new JsonCatalogBackend(raw);
  }

  async searchProducts(query: SearchQuery): Promise<CatalogProduct[]> {
    const terms = query.text.toLowerCase().split(/\s+/).filter(Boolean);
    return this.#items
      .filter((i) => terms.every((t) => `${i.id} ${i.title} ${i.description} ${i.categories.join(" ")}`.toLowerCase().includes(t)))
      .slice(0, query.limit)
      .map((i) => this.#priceFor(i, query.account));
  }

  async getProducts(ids: string[], account?: BuyerAccount): Promise<CatalogProduct[]> {
    const byId = new Map(this.#items.map((i) => [i.id, i]));
    const out: CatalogProduct[] = [];
    for (const id of ids) {
      const item = byId.get(id);
      if (item) out.push(this.#priceFor(item, account));
    }
    return out;
  }

  async placeOrder(req: PlaceOrderRequest): Promise<PlaceOrderResult> {
    const existing = this.#orders.get(req.idempotencyKey);
    if (existing) return existing;
    const result: PlaceOrderResult = { orderRef: `ERP-ORD-${++this.#seq}`, status: "CREATED" };
    this.#orders.set(req.idempotencyKey, result);
    return result;
  }

  #priceFor(item: JsonCatalogItem, account?: BuyerAccount): CatalogProduct {
    const { accountPrices, ...base } = item;
    const override = account ? accountPrices?.[account.id] : undefined;
    if (override === undefined) return base;
    return {
      ...base,
      price: { amount: override, currency: base.price.currency },
      listPrice: base.price,
    };
  }
}
