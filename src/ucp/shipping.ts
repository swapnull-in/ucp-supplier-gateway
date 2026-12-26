// Optional deterministic shipping and tax calculation for B2B Checkout totals.
// When unconfigured, shipping and tax remain deferred to the invoice (existing default behavior).

export interface ShippingOption {
  id: string;
  title: string;
  /** Flat fee in ISO 4217 minor units. */
  amount: number;
  /** Free shipping threshold (minor units of subtotal after quote adjustment). */
  freeAbove?: number;
}

export interface CheckoutChargesConfig {
  shippingOptions?: readonly ShippingOption[];
  defaultShippingId?: string;
  /** Tax rate in basis points (e.g. 825 = 8.25%). Applied to (base + shipping). */
  taxRateBps?: number;
}

export interface ComputedCharges {
  shipping?: { id: string; title: string; amount: number };
  tax: number;
  options: readonly ShippingOption[];
}

export const DEFAULT_B2B_SHIPPING: readonly ShippingOption[] = [
  { id: "freight_ground", title: "Standard B2B Ground Freight", amount: 2500, freeAbove: 50_000 },
  { id: "freight_expedited", title: "Expedited Air Freight", amount: 7500 },
];

export function computeCheckoutCharges(base: number, config: CheckoutChargesConfig, selectedShippingId?: string): ComputedCharges {
  const options = config.shippingOptions ?? [];
  let shipping: ComputedCharges["shipping"];
  if (options.length > 0) {
    const chosen =
      options.find((o) => o.id === selectedShippingId) ??
      options.find((o) => o.id === config.defaultShippingId) ??
      options[0]!;
    const amount = chosen.freeAbove !== undefined && base >= chosen.freeAbove ? 0 : chosen.amount;
    shipping = { id: chosen.id, title: chosen.title, amount };
  }
  const taxable = base + (shipping?.amount ?? 0);
  const tax = config.taxRateBps && config.taxRateBps > 0 ? Math.round((taxable * config.taxRateBps) / 10_000) : 0;
  return { ...(shipping ? { shipping } : {}), tax, options };
}
