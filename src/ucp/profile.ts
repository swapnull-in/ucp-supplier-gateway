import { TERMS_CAPABILITY } from "./checkout.js";
import type { PublicJwk } from "./quote-signing.js";
import { UCP_VERSION } from "./schemas.js";

export interface ProfileOptions {
  /** Public origin of the gateway, without trailing slash. */
  publicOrigin: string;
  /** Path prefix of the UCP shopping service. */
  shoppingBase: string;
  /** Name of the quote extension capability (vendor-namespaced until #929 is released). */
  quoteCapability: string;
  quoteSchemaUrl: string;
  /** Public JWKs published at top-level `keys[]` (2026-08-25 canonical field). */
  keys?: readonly PublicJwk[];
  /** Distinct `kid`s of keys used to sign quotations (per #929 Dec 2026 consensus). */
  quoteSigningKids?: readonly string[];
  /** When OAuth identity linking is enabled, advertise `dev.ucp.common.identity_linking`. */
  identityLinking?: boolean;
}

const SPEC = `https://ucp.dev/${UCP_VERSION}/specification`;
const SCHEMAS = `https://ucp.dev/${UCP_VERSION}/schemas`;

/** The business profile served at /.well-known/ucp. */
export function businessProfile({ publicOrigin, shoppingBase, quoteCapability, quoteSchemaUrl, keys, quoteSigningKids, identityLinking }: ProfileOptions) {
  const quoteEntry: Record<string, unknown> = {
    version: UCP_VERSION,
    spec: "https://github.com/Universal-Commerce-Protocol/ucp/issues/929",
    schema: quoteSchemaUrl,
    extends: ["dev.ucp.shopping.cart", "dev.ucp.shopping.checkout", "dev.ucp.shopping.order"],
  };
  if (quoteSigningKids && quoteSigningKids.length > 0) {
    quoteEntry.config = { quote_signing_kids: [...quoteSigningKids] };
  }
  const profile: Record<string, unknown> = {
    ucp: {
      version: UCP_VERSION,
      services: {
        "dev.ucp.shopping": [
          // MCP first: some clients take the first entry without checking its transport.
          {
            version: UCP_VERSION,
            spec: `${SPEC}/overview`,
            transport: "mcp",
            schema: `https://ucp.dev/${UCP_VERSION}/services/shopping/mcp.openrpc.json`,
            endpoint: `${publicOrigin}${shoppingBase}/mcp`,
          },
          {
            version: UCP_VERSION,
            spec: `${SPEC}/overview`,
            transport: "rest",
            schema: `https://ucp.dev/${UCP_VERSION}/services/shopping/rest.openapi.json`,
            endpoint: `${publicOrigin}${shoppingBase}`,
          },
        ],
      },
      capabilities: {
        "dev.ucp.shopping.catalog.search": [
          { version: UCP_VERSION, spec: `${SPEC}/shopping/catalog/search`, schema: `${SCHEMAS}/shopping/catalog_search.json` },
        ],
        "dev.ucp.shopping.catalog.lookup": [
          { version: UCP_VERSION, spec: `${SPEC}/shopping/catalog/lookup`, schema: `${SCHEMAS}/shopping/catalog_lookup.json` },
        ],
        "dev.ucp.shopping.cart": [
          { version: UCP_VERSION, spec: `${SPEC}/shopping/cart`, schema: `${SCHEMAS}/shopping/cart.json` },
        ],
        "dev.ucp.shopping.checkout": [
          { version: UCP_VERSION, spec: `${SPEC}/shopping/checkout`, schema: `${SCHEMAS}/shopping/checkout.json` },
        ],
        "dev.ucp.shopping.order": [
          { version: UCP_VERSION, spec: `${SPEC}/shopping/order`, schema: `${SCHEMAS}/shopping/order.json` },
        ],
        [TERMS_CAPABILITY]: [
          {
            version: UCP_VERSION,
            spec: `${SPEC}/payment/extensions/terms`,
            schema: `${SCHEMAS}/common/payment_terms.json`,
            extends: ["dev.ucp.shopping.checkout", "dev.ucp.shopping.order"],
          },
        ],
        [quoteCapability]: [quoteEntry],
        ...(identityLinking
          ? {
              "dev.ucp.common.identity_linking": [
                {
                  version: UCP_VERSION,
                  spec: `${SPEC}/common/identity-linking`,
                  schema: `${SCHEMAS}/common/identity_linking.json`,
                },
              ],
            }
          : {}),
      },
      // Account buyers pay on invoice under payment terms, so no payment handlers are offered.
      payment_handlers: {},
    },
  };
  if (keys && keys.length > 0) profile.keys = [...keys];
  return profile;
}
