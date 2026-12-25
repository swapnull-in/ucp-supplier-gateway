import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { OccBackend } from "../src/backend/occ/client.js";
import { buildMockOcc } from "../src/backend/occ/mock-server.js";
import { SCOPE_CART_MANAGE, SCOPE_CATALOG_SEARCH, StaticAccountResolver } from "../src/ucp/accounts.js";
import { OAuthIdentityServer, pkceChallengeS256 } from "../src/ucp/oauth.js";
import { UcpSchemas } from "../src/ucp/schemas.js";

const ORIGIN = "https://agents.supplier.example";
const REDIRECT = "https://platform.example/oauth/callback";
const schemas = new UcpSchemas();

describe("OAuth 2.0 identity linking server", () => {
  let occ: ReturnType<typeof buildMockOcc>;
  let app: ReturnType<typeof buildApp>;
  let oauth: OAuthIdentityServer;

  beforeAll(async () => {
    occ = buildMockOcc();
    const occUrl = await occ.listen({ port: 0, host: "127.0.0.1" });
    oauth = new OAuthIdentityServer({
      issuer: ORIGIN,
      adminToken: "admin-secret",
      accounts: { acme_industrial: { id: "acme_industrial", name: "Acme Industrial" } },
      clients: [
        {
          clientId: "platform-client",
          clientSecret: "top-secret",
          redirectUris: [REDIRECT],
          allowedScopes: [SCOPE_CATALOG_SEARCH, SCOPE_CART_MANAGE],
        },
      ],
    });
    app = buildApp({
      backend: new OccBackend({ baseUrl: occUrl, siteId: "powertools", tokenFor: async () => "occ-token-acme" }),
      accounts: new StaticAccountResolver({}),
      publicOrigin: ORIGIN,
      storefrontOrigin: "https://supplier.example",
      oauthServer: oauth,
    });
  });

  afterAll(async () => {
    await app.close();
    await occ.close();
  });

  it("publishes RFC 8414 metadata and valid UCP profile with identity_linking", async () => {
    const meta = (await app.inject({ method: "GET", url: "/.well-known/oauth-authorization-server" })).json();
    expect(meta).toMatchObject({
      issuer: ORIGIN,
      code_challenge_methods_supported: ["S256"],
      token_endpoint: `${ORIGIN}/oauth/token`,
    });
    const profile = (await app.inject({ method: "GET", url: "/.well-known/ucp" })).json();
    expect(profile.ucp.capabilities["dev.ucp.common.identity_linking"]).toBeDefined();
    expect(schemas.validate("profile.json#/$defs/business_schema", profile).valid).toBe(true);
  });

  it("completes PKCE S256 code exchange, rotates refresh token, calls /ucp/carts, and revokes", async () => {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = pkceChallengeS256(verifier);

    // Rejects unregistered redirect_uri.
    const badRedir = await app.inject({
      method: "POST",
      url: "/oauth/authorize",
      headers: { "x-admin-token": "admin-secret", "content-type": "application/json" },
      payload: {
        client_id: "platform-client",
        redirect_uri: "https://evil.example/cb",
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
        account_id: "acme_industrial",
      },
    });
    expect(badRedir.statusCode).toBe(400);

    // Issue code.
    const authRes = await app.inject({
      method: "POST",
      url: "/oauth/authorize",
      headers: { "x-admin-token": "admin-secret", "content-type": "application/json" },
      payload: {
        client_id: "platform-client",
        redirect_uri: REDIRECT,
        response_type: "code",
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope: `${SCOPE_CATALOG_SEARCH} ${SCOPE_CART_MANAGE}`,
        state: "xyz",
        account_id: "acme_industrial",
      },
    });
    expect(authRes.statusCode).toBe(200);
    const { code, state } = authRes.json();
    expect(state).toBe("xyz");

    // Wrong verifier fails and consumes the single-use code.
    const badPkce = await app.inject({
      method: "POST",
      url: "/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: "platform-client",
        client_secret: "top-secret",
        code,
        redirect_uri: REDIRECT,
        code_verifier: "wrong-verifier-000000000000000000000000000000",
      }).toString(),
    });
    expect(badPkce.statusCode).toBe(400);

    // Fresh code for real exchange.
    const { code: code2 } = (
      await app.inject({
        method: "POST",
        url: "/oauth/authorize",
        headers: { "x-admin-token": "admin-secret", "content-type": "application/json" },
        payload: {
          client_id: "platform-client",
          redirect_uri: REDIRECT,
          response_type: "code",
          code_challenge: challenge,
          code_challenge_method: "S256",
          account_id: "acme_industrial",
        },
      })
    ).json();

    const tokRes = await app.inject({
      method: "POST",
      url: "/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: "platform-client",
        client_secret: "top-secret",
        code: code2,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tokRes.statusCode).toBe(200);
    const tokens1 = tokRes.json();
    expect(tokens1.token_type).toBe("Bearer");

    // Use access token to create a quotable Acme cart.
    const cartRes = await app.inject({
      method: "POST",
      url: "/ucp/carts",
      headers: {
        "ucp-agent": 'profile="https://platform.example/.well-known/ucp"',
        authorization: `Bearer ${tokens1.access_token}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify({ line_items: [{ item: { id: "SG-220" }, quantity: 2 }] }),
    });
    expect(cartRes.statusCode).toBe(201);
    expect(cartRes.json().quote).toEqual({});

    // Rotate refresh token.
    const rotRes = await app.inject({
      method: "POST",
      url: "/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: "platform-client",
        client_secret: "top-secret",
        refresh_token: tokens1.refresh_token,
      }).toString(),
    });
    expect(rotRes.statusCode).toBe(200);
    const tokens2 = rotRes.json();
    expect(tokens2.access_token).not.toBe(tokens1.access_token);

    // Old refresh token can no longer be reused.
    const reused = await app.inject({
      method: "POST",
      url: "/oauth/token",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: "platform-client",
        client_secret: "top-secret",
        refresh_token: tokens1.refresh_token,
      }).toString(),
    });
    expect(reused.statusCode).toBe(400);

    // Revoke new access token -> /ucp/carts returns 401.
    await app.inject({
      method: "POST",
      url: "/oauth/revoke",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({ token: tokens2.access_token }).toString(),
    });
    const afterRevoke = await app.inject({
      method: "POST",
      url: "/ucp/carts",
      headers: {
        "ucp-agent": 'profile="https://platform.example/.well-known/ucp"',
        authorization: `Bearer ${tokens2.access_token}`,
        "content-type": "application/json",
      },
      payload: JSON.stringify({ line_items: [{ item: { id: "SG-220" }, quantity: 2 }] }),
    });
    expect(afterRevoke.statusCode).toBe(401);
  });
});
