import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The quote extension schema from UCP PR #930 (proposal #929), vendored unchanged. It is
// registered for validation under its own $id (https://ucp.dev/schemas/common/quote.json) and
// served from the gateway under our namespace until UCP releases it.

const DRAFT_PATH = fileURLToPath(new URL("../../vendor/ucp-drafts/quote-pr930.json", import.meta.url));
export const DRAFT_QUOTE_ID = "https://ucp.dev/schemas/common/quote.json";

export function loadDraftQuoteSchema(): { $id: string } & Record<string, unknown> {
  return JSON.parse(readFileSync(DRAFT_PATH, "utf8"));
}

/** The copy we publish: our $id and name, with relative refs made absolute to ucp.dev and optional quote.signature. */
export function servedQuoteSchema(schemaUrl: string, capabilityName: string) {
  const draft = loadDraftQuoteSchema();
  const absolutize = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(absolutize);
    if (node && typeof node === "object") {
      return Object.fromEntries(
        Object.entries(node).map(([k, v]) => [k, k === "$ref" && typeof v === "string" && !v.startsWith("#") ? new URL(v, DRAFT_QUOTE_ID).toString() : absolutize(v)]),
      );
    }
    return node;
  };
  const schema: Record<string, any> = { ...(absolutize(draft) as Record<string, any>), $id: schemaUrl, name: capabilityName };
  // Pilot extension field from the #929 Dec 2026 thread; vendor/ucp-drafts/quote-pr930.json stays verbatim.
  if (schema.$defs?.quote?.properties) {
    schema.$defs.quote.properties.signature = {
      type: "object",
      description: "Optional JWS JSON General Serialization (RFC 7515 §7.2.1) over the RFC 8785 canonical quote statement (id, account_id, currency, subtotal, line_items, expires_at, profile_urls). Keys resolve exclusively from the Business profile keys[].",
      ucp_request: "omit",
      required: ["payload", "signatures"],
      properties: {
        payload: { type: "string", description: "Base64url-encoded RFC 8785 canonical JSON statement." },
        signatures: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["protected", "signature"],
            properties: {
              protected: { type: "string", description: "Base64url-encoded JWS protected header carrying alg and kid." },
              signature: { type: "string", description: "Base64url-encoded signature bytes." },
            },
          },
        },
      },
    };
  }
  return schema;
}
