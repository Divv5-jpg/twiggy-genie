-- ============================================================================
-- LEGACY SCHEMA — DO NOT USE TO INITIALIZE A NEW DATABASE.
-- This file describes an old denormalized layout (for example users.mcp_token,
-- users.diet, users.city). The current application uses the normalized schema.
-- The authoritative database setup is db/migrations/001_initial_schema.sql.
-- Keep this file only as a historical reference.
-- ============================================================================
-- Twiggy Genie schema (Postgres). Idempotent: safe to run on every boot / setup.

CREATE TABLE IF NOT EXISTS users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name          TEXT,
  diet          TEXT NOT NULL DEFAULT 'nonveg',
  allergens     TEXT[] NOT NULL DEFAULT '{}',
  city          TEXT NOT NULL DEFAULT 'Bengaluru',
  address       TEXT NOT NULL DEFAULT '',
  lat           DOUBLE PRECISION,
  lng           DOUBLE PRECISION,
  budget        INTEGER NOT NULL DEFAULT 500,
  mcp_token     TEXT NOT NULL UNIQUE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurants (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  city        TEXT NOT NULL,
  cuisine     TEXT NOT NULL,
  description TEXT NOT NULL,
  lat         DOUBLE PRECISION NOT NULL,
  lng         DOUBLE PRECISION NOT NULL,
  rating      DOUBLE PRECISION NOT NULL,
  open_hours  TEXT NOT NULL,
  is_open     BOOLEAN NOT NULL,
  price_band  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dishes (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  veg_type      TEXT NOT NULL,
  jain_friendly BOOLEAN NOT NULL,
  spice_level   INTEGER NOT NULL,
  allergens     TEXT[] NOT NULL DEFAULT '{}',
  price         INTEGER NOT NULL,
  prep_minutes  INTEGER NOT NULL,
  rating        DOUBLE PRECISION NOT NULL
);
CREATE INDEX IF NOT EXISTS dishes_restaurant_idx ON dishes(restaurant_id);

CREATE TABLE IF NOT EXISTS carts (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT REFERENCES restaurants(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cart_items (
  id        TEXT PRIMARY KEY,
  cart_id   TEXT NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  dish_id   TEXT NOT NULL REFERENCES dishes(id),
  quantity  INTEGER NOT NULL CHECK (quantity > 0),
  UNIQUE (cart_id, dish_id)
);

CREATE TABLE IF NOT EXISTS confirmations (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash     TEXT NOT NULL,
  restaurant_id TEXT NOT NULL,
  subtotal      INTEGER NOT NULL,
  delivery_fee  INTEGER NOT NULL,
  total         INTEGER NOT NULL,
  over_2000     BOOLEAN NOT NULL DEFAULT false,
  acknowledged_over_2000 BOOLEAN NOT NULL DEFAULT false,
  expires_at    TIMESTAMPTZ NOT NULL,
  used_at       TIMESTAMPTZ,
  order_id      TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS confirmations_user_idx ON confirmations(user_id);

CREATE TABLE IF NOT EXISTS orders (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id),
  status        TEXT NOT NULL,
  subtotal      INTEGER NOT NULL,
  delivery_fee  INTEGER NOT NULL,
  total         INTEGER NOT NULL,
  address       TEXT NOT NULL,
  eta_minutes   INTEGER NOT NULL,
  placed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  cancelled_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS orders_user_idx ON orders(user_id, placed_at DESC);

CREATE TABLE IF NOT EXISTS order_items (
  id            TEXT PRIMARY KEY,
  order_id      TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  dish_id       TEXT NOT NULL,
  name          TEXT NOT NULL,
  quantity      INTEGER NOT NULL,
  unit_price    INTEGER NOT NULL,
  allergens     TEXT[] NOT NULL DEFAULT '{}',
  veg_type      TEXT NOT NULL,
  jain_friendly BOOLEAN NOT NULL
);
CREATE INDEX IF NOT EXISTS order_items_order_idx ON order_items(order_id);

CREATE TABLE IF NOT EXISTS order_events (
  id       TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status   TEXT NOT NULL,
  at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order_idx ON order_events(order_id);
