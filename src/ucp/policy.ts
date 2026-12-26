// Supplier-controlled agent access policy (hypothesis B3 from research/04-b2b-deep-dive.md):
// - Per-caller sliding-window rate limits (protects slow ERPs from agent probing/flooding).
// - Quote-only mode (blocks checkout creation/completion when a supplier only wants to quote).
// - SKU allowlist / denylist and optional order spend cap.
// - Structured audit callback for every policy decision and order/quote event.

export interface AuditEvent {
  timestamp: string;
  caller: string;
  method: string;
  path: string;
  decision: "allow" | "deny";
  reason?: string;
}

export interface AgentPolicyOptions {
  /** Max requests per window per caller (account id or platform profile). */
  maxRequestsPerMinute?: number;
  /** When true, blocks checkout creation and completion (catalog + cart + quote only). */
  quoteOnly?: boolean;
  /** When non-empty, only these SKU ids may be requested. */
  allowedSkus?: readonly string[];
  /** SKU ids blocked for agent requests. */
  deniedSkus?: readonly string[];
  /** Maximum allowed order total (minor units) on checkout completion. */
  maxOrderTotal?: number;
  /** Structured audit sink (e.g. logger or Postgres audit table). */
  onAudit?: (event: AuditEvent) => void;
  now?: () => number;
}

export type PolicyDecision =
  | { allowed: true }
  | { allowed: false; status: 403 | 429; code: "policy_denied" | "rate_limited"; message: string; retryAfterSeconds?: number };

export class AgentPolicy {
  readonly #buckets = new Map<string, number[]>();
  readonly #allowed?: ReadonlySet<string>;
  readonly #denied?: ReadonlySet<string>;
  readonly #now: () => number;

  constructor(readonly opts: AgentPolicyOptions = {}) {
    if (opts.allowedSkus && opts.allowedSkus.length > 0) this.#allowed = new Set(opts.allowedSkus);
    if (opts.deniedSkus && opts.deniedSkus.length > 0) this.#denied = new Set(opts.deniedSkus);
    this.#now = opts.now ?? Date.now;
  }

  /** Checks rate limit, quote-only mode, and optional SKU rules for an incoming request. */
  checkRequest(input: { caller: string; method: string; path: string; body?: unknown }): PolicyDecision {
    const deny = (status: 403 | 429, code: "policy_denied" | "rate_limited", message: string, retryAfterSeconds?: number): PolicyDecision => {
      this.audit({ caller: input.caller, method: input.method, path: input.path, decision: "deny", reason: message });
      return { allowed: false, status, code, message, ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) };
    };

    if (this.opts.maxRequestsPerMinute !== undefined && this.opts.maxRequestsPerMinute > 0) {
      const now = this.#now();
      const windowStart = now - 60_000;
      const hits = (this.#buckets.get(input.caller) ?? []).filter((t) => t > windowStart);
      if (hits.length >= this.opts.maxRequestsPerMinute) {
        const retryAfter = Math.max(1, Math.ceil((hits[0]! + 60_000 - now) / 1000));
        this.#buckets.set(input.caller, hits);
        return deny(429, "rate_limited", `Rate limit exceeded (${this.opts.maxRequestsPerMinute}/min)`, retryAfter);
      }
      hits.push(now);
      this.#buckets.set(input.caller, hits);
    }

    if (this.opts.quoteOnly && input.path.startsWith("/ucp/checkout-sessions")) {
      return deny(403, "policy_denied", "This supplier is in quote-only mode; checkout is disabled.");
    }

    if (this.#allowed || this.#denied) {
      const skus = extractSkus(input.body);
      for (const sku of skus) {
        if (this.#denied?.has(sku)) return deny(403, "policy_denied", `SKU ${sku} is not enabled for agent ordering.`);
        if (this.#allowed && !this.#allowed.has(sku)) return deny(403, "policy_denied", `SKU ${sku} is not in the allowed catalog.`);
      }
    }

    this.audit({ caller: input.caller, method: input.method, path: input.path, decision: "allow" });
    return { allowed: true };
  }

  /** Checks optional spend cap before placing an order. */
  checkOrderTotal(totalMinorUnits: number, caller: string): PolicyDecision {
    if (this.opts.maxOrderTotal !== undefined && totalMinorUnits > this.opts.maxOrderTotal) {
      const msg = `Order total ${totalMinorUnits} exceeds agent spend cap ${this.opts.maxOrderTotal}.`;
      this.audit({ caller, method: "POST", path: "/ucp/checkout-sessions/complete", decision: "deny", reason: msg });
      return { allowed: false, status: 403, code: "policy_denied", message: msg };
    }
    return { allowed: true };
  }

  audit(event: Omit<AuditEvent, "timestamp">) {
    this.opts.onAudit?.({ timestamp: new Date(this.#now()).toISOString(), ...event });
  }
}

function extractSkus(body: unknown): string[] {
  if (!body || typeof body !== "object") return [];
  const obj = body as { ids?: unknown; line_items?: unknown };
  const out: string[] = [];
  if (Array.isArray(obj.ids)) {
    for (const id of obj.ids) if (typeof id === "string") out.push(id);
  }
  if (Array.isArray(obj.line_items)) {
    for (const li of obj.line_items) {
      const id = (li as { item?: { id?: unknown } })?.item?.id;
      if (typeof id === "string") out.push(id);
    }
  }
  return out;
}
