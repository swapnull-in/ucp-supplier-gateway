-- UCP Supplier Gateway PostgreSQL schema.
-- Apply with migratePostgres(client) or psql -f src/store/schema.sql.

CREATE TABLE IF NOT EXISTS carts (
  id         TEXT PRIMARY KEY,
  owner      TEXT NOT NULL,
  quotable   BOOLEAN NOT NULL,
  lines      JSONB NOT NULL,
  quote      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS carts_owner_idx ON carts (owner);
CREATE INDEX IF NOT EXISTS carts_expires_at_idx ON carts (expires_at);

CREATE TABLE IF NOT EXISTS checkouts (
  id                  TEXT PRIMARY KEY,
  owner               TEXT NOT NULL,
  quotable            BOOLEAN NOT NULL,
  cart_id             TEXT,
  lines               JSONB NOT NULL,
  quote               JSONB NOT NULL DEFAULT '{}'::jsonb,
  state               TEXT NOT NULL CHECK (state IN ('open', 'completed', 'canceled')),
  selected_term_id    TEXT NOT NULL,
  reported_term_total BIGINT,
  order_id            TEXT,
  final               JSONB,
  created_at          TIMESTAMPTZ NOT NULL,
  expires_at          TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS checkouts_owner_idx ON checkouts (owner);
-- Enforces at most one open Checkout per Cart across concurrent gateway instances.
CREATE UNIQUE INDEX IF NOT EXISTS checkouts_open_cart_uidx
  ON checkouts (cart_id)
  WHERE state = 'open' AND cart_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS orders (
  id                TEXT PRIMARY KEY,
  owner             TEXT NOT NULL,
  checkout_id       TEXT NOT NULL,
  currency          TEXT NOT NULL,
  lines             JSONB NOT NULL,
  totals            JSONB NOT NULL,
  quote             JSONB,
  accepted_term      JSONB NOT NULL,
  backend_order_ref  TEXT,
  fulfillment_events JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at         TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS orders_owner_idx ON orders (owner);
CREATE UNIQUE INDEX IF NOT EXISTS orders_checkout_uidx ON orders (checkout_id);

CREATE TABLE IF NOT EXISTS external_quotes (
  id            TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL,
  binding       TEXT NOT NULL,
  subtotal      BIGINT NOT NULL,
  list_subtotal BIGINT NOT NULL,
  expires_at    TIMESTAMPTZ NOT NULL,
  signature     JSONB
);
CREATE INDEX IF NOT EXISTS external_quotes_account_idx ON external_quotes (account_id);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  scope       TEXT NOT NULL,
  key         TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  status_code INTEGER,
  body        JSONB,
  expires_at  TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (scope, key)
);
CREATE INDEX IF NOT EXISTS idempotency_keys_expires_at_idx ON idempotency_keys (expires_at);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code           TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  account        JSONB NOT NULL,
  scopes         JSONB NOT NULL,
  expires_at     TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  token      TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  client_id  TEXT NOT NULL,
  account    JSONB NOT NULL,
  scopes     JSONB NOT NULL,
  pair_token TEXT,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_tokens_expires_at_idx ON oauth_tokens (expires_at);
