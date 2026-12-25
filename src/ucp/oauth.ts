import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { BuyerAccount } from "../backend/types.js";
import {
  type AccountGrant,
  type AccountResolver,
  SCOPE_CART_MANAGE,
  SCOPE_CATALOG_LOOKUP,
  SCOPE_CATALOG_SEARCH,
  SCOPE_CHECKOUT_MANAGE,
  SCOPE_ORDER_READ,
} from "./accounts.js";

// OAuth 2.0 Identity Linking authorization server for UCP (`dev.ucp.common.identity_linking`):
// - RFC 8414 metadata at /.well-known/oauth-authorization-server
// - Mandatory PKCE (S256) authorization code grant with single-use codes
// - Refresh token rotation and RFC 7009 revocation
// - Zero new runtime dependencies (`node:crypto`)

export const IDENTITY_LINKING_CAPABILITY = "dev.ucp.common.identity_linking";

export const ALL_SCOPES: readonly string[] = [
  SCOPE_CATALOG_SEARCH,
  SCOPE_CATALOG_LOOKUP,
  SCOPE_CART_MANAGE,
  SCOPE_CHECKOUT_MANAGE,
  SCOPE_ORDER_READ,
];

export interface OAuthClient {
  clientId: string;
  /** Omit for public clients (PKCE only). */
  clientSecret?: string;
  /** Exact allowed redirect URIs (no wildcards). */
  redirectUris: readonly string[];
  allowedScopes?: readonly string[];
}

export interface OAuthServerOptions {
  /** Issuer URL (typically the gateway's public origin, no trailing slash). */
  issuer: string;
  clients: readonly OAuthClient[];
  /** Buyer accounts eligible for linking in demo/admin approval flow. */
  accounts?: Readonly<Record<string, BuyerAccount>>;
  /** Optional admin token required to approve POST /oauth/authorize in non-interactive mode. */
  adminToken?: string;
  codeTtlMs?: number;
  accessTokenTtlMs?: number;
  refreshTokenTtlMs?: number;
  now?: () => Date;
}

interface AuthCodeRecord {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  account: BuyerAccount;
  scopes: string[];
  expiresAt: number;
}

interface TokenRecord {
  clientId: string;
  account: BuyerAccount;
  scopes: string[];
  expiresAt: number;
  pairedRefreshToken?: string;
  pairedAccessToken?: string;
}

export class OAuthIdentityServer implements AccountResolver {
  readonly #clients = new Map<string, OAuthClient>();
  readonly #codes = new Map<string, AuthCodeRecord>();
  readonly #accessTokens = new Map<string, TokenRecord>();
  readonly #refreshTokens = new Map<string, TokenRecord>();
  readonly #now: () => Date;
  readonly #codeTtlMs: number;
  readonly #accessTtlMs: number;
  readonly #refreshTtlMs: number;

  constructor(readonly opts: OAuthServerOptions) {
    for (const c of opts.clients) this.#clients.set(c.clientId, c);
    this.#now = opts.now ?? (() => new Date());
    this.#codeTtlMs = opts.codeTtlMs ?? 5 * 60_000;
    this.#accessTtlMs = opts.accessTokenTtlMs ?? 3600_000;
    this.#refreshTtlMs = opts.refreshTokenTtlMs ?? 30 * 24 * 3600_000;
  }

  /** RFC 8414 Authorization Server Metadata document. */
  metadata() {
    return {
      issuer: this.opts.issuer,
      authorization_endpoint: `${this.opts.issuer}/oauth/authorize`,
      token_endpoint: `${this.opts.issuer}/oauth/token`,
      revocation_endpoint: `${this.opts.issuer}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: [...ALL_SCOPES],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    };
  }

  /** Resolves an OAuth-issued bearer token for UCP requests. */
  async resolve(bearerToken: string): Promise<AccountGrant | undefined> {
    const rec = this.#accessTokens.get(bearerToken);
    if (!rec) return undefined;
    if (this.#now().getTime() >= rec.expiresAt) {
      this.#accessTokens.delete(bearerToken);
      return undefined;
    }
    return { account: rec.account, scopes: [...rec.scopes] };
  }

  /** Issues a single-use authorization code after validating client, redirect URI, scopes and PKCE. */
  authorize(input: {
    clientId: string;
    redirectUri: string;
    responseType: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    scope?: string;
    account: BuyerAccount;
  }): { ok: true; code: string; scopes: string[] } | { ok: false; error: string; description: string } {
    const client = this.#clients.get(input.clientId);
    if (!client) return { ok: false, error: "invalid_client", description: "Unknown client_id" };
    if (!client.redirectUris.includes(input.redirectUri)) {
      return { ok: false, error: "invalid_request", description: "redirect_uri is not registered for this client" };
    }
    if (input.responseType !== "code") {
      return { ok: false, error: "unsupported_response_type", description: 'Only response_type="code" is supported' };
    }
    if (input.codeChallengeMethod !== "S256" || !input.codeChallenge || input.codeChallenge.length < 43) {
      return { ok: false, error: "invalid_request", description: "PKCE with code_challenge_method=S256 is required" };
    }
    const allowed = new Set(client.allowedScopes ?? ALL_SCOPES);
    const requested = input.scope ? input.scope.split(/\s+/).filter(Boolean) : [...allowed];
    const invalid = requested.filter((s) => !allowed.has(s));
    if (requested.length === 0 || invalid.length > 0) {
      return { ok: false, error: "invalid_scope", description: `Unsupported scope(s): ${invalid.join(", ") || "empty"}` };
    }
    const code = `code_${randomBytes(24).toString("base64url")}`;
    this.#codes.set(code, {
      clientId: client.clientId,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      account: input.account,
      scopes: requested,
      expiresAt: this.#now().getTime() + this.#codeTtlMs,
    });
    return { ok: true, code, scopes: requested };
  }

  /** Exchanges a single-use authorization code (with PKCE S256 verification) for tokens. */
  exchangeCode(input: {
    clientId: string;
    clientSecret?: string;
    code: string;
    redirectUri: string;
    codeVerifier: string;
  }): { ok: true; tokens: TokenResponse } | { ok: false; status: number; error: string; description: string } {
    const authErr = this.#verifyClient(input.clientId, input.clientSecret);
    if (authErr) return authErr;

    const record = this.#codes.get(input.code);
    // Single-use: consume immediately so replays always fail.
    this.#codes.delete(input.code);
    if (!record) return { ok: false, status: 400, error: "invalid_grant", description: "Unknown or already-used authorization code" };
    if (this.#now().getTime() >= record.expiresAt) return { ok: false, status: 400, error: "invalid_grant", description: "Authorization code expired" };
    if (record.clientId !== input.clientId || record.redirectUri !== input.redirectUri) {
      return { ok: false, status: 400, error: "invalid_grant", description: "client_id or redirect_uri mismatch" };
    }
    if (!input.codeVerifier || !verifyPkceS256(input.codeVerifier, record.codeChallenge)) {
      return { ok: false, status: 400, error: "invalid_grant", description: "PKCE code_verifier mismatch" };
    }
    return { ok: true, tokens: this.#mintPair(input.clientId, record.account, record.scopes) };
  }

  /** Rotates a refresh token: invalidates the old pair and issues a new access + refresh token. */
  refresh(input: {
    clientId: string;
    clientSecret?: string;
    refreshToken: string;
  }): { ok: true; tokens: TokenResponse } | { ok: false; status: number; error: string; description: string } {
    const authErr = this.#verifyClient(input.clientId, input.clientSecret);
    if (authErr) return authErr;

    const record = this.#refreshTokens.get(input.refreshToken);
    if (!record) return { ok: false, status: 400, error: "invalid_grant", description: "Unknown or revoked refresh token" };
    if (this.#now().getTime() >= record.expiresAt) {
      this.#refreshTokens.delete(input.refreshToken);
      return { ok: false, status: 400, error: "invalid_grant", description: "Refresh token expired" };
    }
    if (record.clientId !== input.clientId) {
      return { ok: false, status: 400, error: "invalid_grant", description: "Refresh token belongs to another client" };
    }
    // Rotate: revoke previous refresh and paired access token.
    this.#refreshTokens.delete(input.refreshToken);
    if (record.pairedAccessToken) this.#accessTokens.delete(record.pairedAccessToken);
    return { ok: true, tokens: this.#mintPair(input.clientId, record.account, record.scopes) };
  }

  /** RFC 7009 token revocation (idempotent). */
  revoke(token: string): void {
    const access = this.#accessTokens.get(token);
    if (access) {
      this.#accessTokens.delete(token);
      if (access.pairedRefreshToken) this.#refreshTokens.delete(access.pairedRefreshToken);
    }
    const refresh = this.#refreshTokens.get(token);
    if (refresh) {
      this.#refreshTokens.delete(token);
      if (refresh.pairedAccessToken) this.#accessTokens.delete(refresh.pairedAccessToken);
    }
  }

  #verifyClient(clientId: string, clientSecret?: string): { ok: false; status: number; error: string; description: string } | undefined {
    const client = this.#clients.get(clientId);
    if (!client) return { ok: false, status: 401, error: "invalid_client", description: "Unknown client_id" };
    if (client.clientSecret !== undefined && !safeEqual(client.clientSecret, clientSecret ?? "")) {
      return { ok: false, status: 401, error: "invalid_client", description: "Invalid client_secret" };
    }
    return undefined;
  }

  #mintPair(clientId: string, account: BuyerAccount, scopes: string[]): TokenResponse {
    const nowMs = this.#now().getTime();
    const accessToken = `at_${randomBytes(32).toString("base64url")}`;
    const refreshToken = `rt_${randomBytes(32).toString("base64url")}`;
    this.#accessTokens.set(accessToken, {
      clientId,
      account,
      scopes,
      expiresAt: nowMs + this.#accessTtlMs,
      pairedRefreshToken: refreshToken,
    });
    this.#refreshTokens.set(refreshToken, {
      clientId,
      account,
      scopes,
      expiresAt: nowMs + this.#refreshTtlMs,
      pairedAccessToken: accessToken,
    });
    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: Math.floor(this.#accessTtlMs / 1000),
      refresh_token: refreshToken,
      scope: scopes.join(" "),
    };
  }
}

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

/** Checks OAuth tokens first, then falls back to another resolver (e.g. static demo tokens). */
export class CompositeAccountResolver implements AccountResolver {
  constructor(private readonly resolvers: readonly AccountResolver[]) {}

  async resolve(bearerToken: string): Promise<AccountGrant | undefined> {
    for (const r of this.resolvers) {
      const grant = await r.resolve(bearerToken);
      if (grant) return grant;
    }
    return undefined;
  }
}

export function pkceChallengeS256(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

function verifyPkceS256(verifier: string, challenge: string): boolean {
  return safeEqual(pkceChallengeS256(verifier), challenge);
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function extractClientAuth(req: FastifyRequest, body: Record<string, string>): { clientId: string; clientSecret?: string } {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Basic ")) {
    const decoded = Buffer.from(auth.slice(6), "base64").toString("utf8");
    const idx = decoded.indexOf(":");
    if (idx !== -1) return { clientId: decoded.slice(0, idx), clientSecret: decoded.slice(idx + 1) };
  }
  return {
    clientId: body.client_id ?? "",
    ...(body.client_secret !== undefined ? { clientSecret: body.client_secret } : {}),
  };
}

/** Registers RFC 8414 metadata and OAuth 2.0 endpoints on the Fastify instance. */
export function registerOAuthRoutes(app: FastifyInstance, server: OAuthIdentityServer) {
  // Accept application/x-www-form-urlencoded for standard OAuth token/revocation clients.
  if (!app.hasContentTypeParser("application/x-www-form-urlencoded")) {
    app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => {
      const params = new URLSearchParams(body as string);
      done(null, Object.fromEntries(params.entries()));
    });
  }

  app.get("/.well-known/oauth-authorization-server", async (_req, reply) => {
    reply.header("cache-control", "public, max-age=300");
    return server.metadata();
  });

  app.post<{ Body: Record<string, string> }>("/oauth/authorize", async (req, reply) => {
    if (server.opts.adminToken && req.headers["x-admin-token"] !== server.opts.adminToken) {
      return reply.code(401).send({ error: "access_denied", error_description: "Approval token required" });
    }
    const b = req.body ?? {};
    const account = b.account_id ? server.opts.accounts?.[b.account_id] : undefined;
    if (!account) {
      return reply.code(400).send({ error: "invalid_request", error_description: "Valid account_id is required" });
    }
    const res = server.authorize({
      clientId: b.client_id ?? "",
      redirectUri: b.redirect_uri ?? "",
      responseType: b.response_type ?? "",
      codeChallenge: b.code_challenge ?? "",
      codeChallengeMethod: b.code_challenge_method ?? "",
      ...(b.scope ? { scope: b.scope } : {}),
      account,
    });
    if (!res.ok) return reply.code(400).send({ error: res.error, error_description: res.description });
    const redirect = new URL(b.redirect_uri!);
    redirect.searchParams.set("code", res.code);
    if (b.state) redirect.searchParams.set("state", b.state);
    return reply.code(200).send({ code: res.code, scope: res.scopes.join(" "), redirect_uri: redirect.toString(), ...(b.state ? { state: b.state } : {}) });
  });

  app.post<{ Body: Record<string, string> }>("/oauth/token", async (req, reply) => {
    const b = req.body ?? {};
    const { clientId, clientSecret } = extractClientAuth(req, b);
    const grantType = b.grant_type;
    if (grantType === "authorization_code") {
      const res = server.exchangeCode({
        clientId,
        ...(clientSecret !== undefined ? { clientSecret } : {}),
        code: b.code ?? "",
        redirectUri: b.redirect_uri ?? "",
        codeVerifier: b.code_verifier ?? "",
      });
      if (!res.ok) return reply.code(res.status).send({ error: res.error, error_description: res.description });
      return reply.header("cache-control", "no-store").code(200).send(res.tokens);
    }
    if (grantType === "refresh_token") {
      const res = server.refresh({
        clientId,
        ...(clientSecret !== undefined ? { clientSecret } : {}),
        refreshToken: b.refresh_token ?? "",
      });
      if (!res.ok) return reply.code(res.status).send({ error: res.error, error_description: res.description });
      return reply.header("cache-control", "no-store").code(200).send(res.tokens);
    }
    return reply.code(400).send({ error: "unsupported_grant_type", error_description: "Supported: authorization_code, refresh_token" });
  });

  app.post<{ Body: Record<string, string> }>("/oauth/revoke", async (req, reply) => {
    const token = req.body?.token;
    if (typeof token === "string" && token.length > 0) server.revoke(token);
    return reply.code(200).send({});
  });
}
