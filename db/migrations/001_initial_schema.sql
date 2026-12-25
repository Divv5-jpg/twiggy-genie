-- Twiggy Genie — initial normalized PostgreSQL 18 schema (Neon branch br-curly-paper-bi5094l9)
-- Target database: neondb, schema: public (currently empty).
-- NOT EXECUTED YET. Apply with: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f db/migrations/001_initial_schema.sql
-- Do not paste the whole file into a single-statement runner. Use psql.
--
-- Security corrections included:
--  * Closed restaurants cannot receive orders (orders_before_write, FOR SHARE on restaurant).
--  * Confirmation expiry uses clock_timestamp() and a maximum TTL check (11 minutes).
--  * Status transitions move one step only; cancellation is handled separately.
--  * confirmation_items snapshots the exact cart lines approved by preview_order.
--  * Cart row locked during checkout; cart_items triggers take the same lock.
--  * New/old confirmations for one cart are serialised and the cart is cleared on order.
--  * order_events is written only by order status trigger functions (SECURITY DEFINER).
--    The runtime role has no INSERT, UPDATE or DELETE privilege on order_events.
--  * An order_events row must match the current orders.status, so history cannot advance alone.
--  * confirmation_items of a used confirmation cannot be inserted, updated or deleted.
--  * User identity is derived from the verified bearer token (token hash lookup in mcp_tokens).
--    The application must never accept user_id from the client. The database checks ownership
--    relations between rows; it cannot authenticate a bearer token by itself.
--  * OUT_FOR_DELIVERY -> DELIVERED is allowed; terminal states and skipping are rejected.
--  * Every table-accessing trigger/helper function pins search_path explicitly with pg_temp last.
--  * PUBLIC EXECUTE is revoked on orders_after_insert(), orders_log_status(),
--    orders_before_write() and snapshot_order_item_allergens().
--  * order_item_allergens is snapshotted by a SECURITY DEFINER trigger; the
--    runtime role has no INSERT, UPDATE or DELETE privilege on it.
--  * order_items cannot be updated or deleted after placement.
--  * confirmations_before_insert recomputes cart hash and amounts from the cart.
--  * confirmation_items checks lock the parent confirmation row before reading used_at.
--  * order_items snapshot columns are copied from dishes on INSERT and protected on UPDATE.
--  * Dietary and allergen guards use structured dish_allergens + user_allergens.
--    Keyword rules from src/lib/policy.ts remain in application code.
--
-- Design notes:
--  * Money is NUMERIC(12,2) (rupees, 2 decimals). The API layer must convert to numbers before JSON output.
--  * The app code (src/lib/auth.ts, src/lib/commerce.ts, scripts/seed.ts) still uses the old
--    denormalized column names and must be updated after this migration is approved and applied.
--  * The application must not insert order_events directly. The triggers below write history.
--
-- User identity boundary (application code vs PostgreSQL):
--  Application code (required, not enforced by this schema):
--   1. Read the raw token from "Authorization: Bearer twg_...".
--   2. Compute sha256(raw token) as 64 lowercase hex characters.
--   3. Look up mcp_tokens WHERE token_hash = $1 AND revoked_at IS NULL.
--   4. Use the found user_id as the only identity for all queries and writes.
--   5. Reject missing, unknown, revoked or malformed tokens.
--   6. Ignore or reject any user_id sent in request bodies, query strings or MCP tool arguments.
--   7. Pass user_id only from the verified auth context to commerce/auth functions.
--  PostgreSQL (enforced by this schema):
--   1. users.id is the row owner; carts.user_id is unique (one cart per user).
--   2. confirmations_before_insert requires cart.user_id = NEW.user_id.
--   3. orders_before_write requires confirmation.user_id = NEW.user_id and uses the cart
--      owned by NEW.user_id; orders.confirmation_id is UNIQUE (one order per confirmation).
--   4. order_items_profile_guard and assert_dish_allowed use the order/cart owner from the
--      database rows, never a client argument.
--   5. No database constraint can prove which human is behind a bearer token. Only mcp_tokens
--      hash matching in the application can do that.
--  Every operation that accepts user_id:
--   - users / user_profiles / user_allergens / mcp_tokens / carts: runtime writes only rows
--     for the authenticated user id taken from the token lookup.
--   - confirmations: user_id must equal the cart owner (trigger check).
--   - orders: user_id must equal the confirmation owner (trigger check).
--   - assert_dish_allowed(p_user_id, p_dish_id): internal helper; triggers pass the owner id
--     read from carts/orders/confirmations, not a value from the client.

BEGIN;

/* ============================================================= enums */

CREATE TYPE user_diet AS ENUM ('veg', 'jain', 'eggetarian', 'nonveg');
CREATE TYPE dish_veg_type AS ENUM ('veg', 'egg', 'nonveg');
CREATE TYPE order_status AS ENUM (
  'PLACED',
  'ACCEPTED',
  'PREPARING',
  'OUT_FOR_DELIVERY',
  'DELIVERED',
  'CANCELLED'
);

/* ========================================================== allergens */

CREATE TABLE allergens (
  code         TEXT PRIMARY KEY,
  display_name TEXT NOT NULL
);

-- Reference data: the 7 allergen codes used by the dataset and app policy.
INSERT INTO allergens (code, display_name) VALUES
  ('peanut',    'Peanut'),
  ('tree_nut',  'Tree nut'),
  ('dairy',     'Dairy'),
  ('gluten',    'Gluten'),
  ('soy',       'Soy'),
  ('egg',       'Egg'),
  ('shellfish', 'Shellfish')
ON CONFLICT (code) DO NOTHING;

/* ================================================= users and auth */

CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name          TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT users_email_lower_check CHECK (email = lower(email)),
  CONSTRAINT users_email_format_check CHECK (email ~ '^[^\s@]+@[^\s@]+\.[^\s@]+$'),
  CONSTRAINT users_email_len_check CHECK (char_length(email) <= 320)
);

-- MCP bearer tokens. Only a SHA-256 hash is stored, never the raw token.
-- The API/MCP contract is unchanged: clients still send "Authorization: Bearer twg_...".
CREATE TABLE mcp_tokens (
  token_hash   TEXT PRIMARY KEY,              -- sha256 hex of the raw bearer token
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_prefix TEXT NOT NULL,                 -- first characters for admin display only
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ,
  CONSTRAINT mcp_tokens_hash_check CHECK (token_hash ~ '^[0-9a-f]{64}$')
);
CREATE INDEX mcp_tokens_user_idx ON mcp_tokens (user_id);

/* ==================================================== user profiles */

CREATE TABLE user_profiles (
  user_id        TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  diet           user_diet NOT NULL DEFAULT 'nonveg',
  city           TEXT NOT NULL DEFAULT 'Bengaluru',
  address        TEXT NOT NULL DEFAULT '',
  lat            DOUBLE PRECISION,
  lng            DOUBLE PRECISION,
  default_budget NUMERIC(12,2) NOT NULL DEFAULT 500.00,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT user_profiles_city_check CHECK (city IN ('Bengaluru','Mumbai','Delhi','Hyderabad','Chennai','Pune')),
  CONSTRAINT user_profiles_budget_check CHECK (default_budget >= 0),
  CONSTRAINT user_profiles_lat_check CHECK (lat IS NULL OR (lat BETWEEN -90 AND 90)),
  CONSTRAINT user_profiles_lng_check CHECK (lng IS NULL OR (lng BETWEEN -180 AND 180))
);
CREATE INDEX user_profiles_city_idx ON user_profiles (city);

CREATE TABLE user_allergens (
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  allergen_code TEXT NOT NULL REFERENCES allergens(code) ON DELETE RESTRICT,
  PRIMARY KEY (user_id, allergen_code)
);
CREATE INDEX user_allergens_code_idx ON user_allergens (allergen_code);

/* ====================================================== restaurants */

CREATE TABLE restaurants (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  city        TEXT NOT NULL,
  cuisine     TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  lat         DOUBLE PRECISION NOT NULL,
  lng         DOUBLE PRECISION NOT NULL,
  rating      NUMERIC(2,1) NOT NULL,
  open_hours  TEXT NOT NULL,
  is_open     BOOLEAN NOT NULL DEFAULT true,
  price_band  SMALLINT NOT NULL,
  CONSTRAINT restaurants_city_check CHECK (city IN ('Bengaluru','Mumbai','Delhi','Hyderabad','Chennai','Pune')),
  CONSTRAINT restaurants_rating_check CHECK (rating BETWEEN 0 AND 5),
  CONSTRAINT restaurants_price_band_check CHECK (price_band BETWEEN 1 AND 4),
  CONSTRAINT restaurants_lat_check CHECK (lat BETWEEN -90 AND 90),
  CONSTRAINT restaurants_lng_check CHECK (lng BETWEEN -180 AND 180),
  CONSTRAINT restaurants_open_hours_check CHECK (open_hours ~ '^[0-2][0-9]:[0-5][0-9]-[0-2][0-9]:[0-5][0-9]$')
);
CREATE INDEX restaurants_city_open_idx ON restaurants (city, is_open);
CREATE INDEX restaurants_cuisine_idx ON restaurants (lower(cuisine));
CREATE INDEX restaurants_rating_idx ON restaurants (rating DESC);

/* ============================================================ dishes */

CREATE TABLE dishes (
  id            TEXT PRIMARY KEY,
  restaurant_id TEXT NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  veg_type      dish_veg_type NOT NULL,
  jain_friendly BOOLEAN NOT NULL DEFAULT false,
  spice_level   SMALLINT NOT NULL,
  price         NUMERIC(12,2) NOT NULL,
  prep_minutes  SMALLINT NOT NULL,
  rating        NUMERIC(2,1) NOT NULL,
  CONSTRAINT dishes_spice_level_check CHECK (spice_level BETWEEN 0 AND 5), -- dataset contains 0..5
  CONSTRAINT dishes_price_check CHECK (price >= 0),
  CONSTRAINT dishes_prep_minutes_check CHECK (prep_minutes > 0),
  CONSTRAINT dishes_rating_check CHECK (rating BETWEEN 0 AND 5),
  -- A Jain-friendly dish must be vegetarian.
  CONSTRAINT dishes_jain_veg_check CHECK (NOT jain_friendly OR veg_type = 'veg'),
  -- Needed for composite FKs (cart items, confirmation items).
  CONSTRAINT dishes_id_restaurant_key UNIQUE (id, restaurant_id)
);
CREATE INDEX dishes_restaurant_price_idx ON dishes (restaurant_id, price);
CREATE INDEX dishes_restaurant_spice_idx ON dishes (restaurant_id, spice_level);
CREATE INDEX dishes_jain_idx ON dishes (restaurant_id) WHERE jain_friendly = true;
CREATE INDEX dishes_rating_idx ON dishes (rating DESC);

CREATE TABLE dish_allergens (
  dish_id       TEXT NOT NULL REFERENCES dishes(id) ON DELETE CASCADE,
  allergen_code TEXT NOT NULL REFERENCES allergens(code) ON DELETE RESTRICT,
  PRIMARY KEY (dish_id, allergen_code)
);
CREATE INDEX dish_allergens_code_idx ON dish_allergens (allergen_code, dish_id);

/* ===================================================== carts & items */

CREATE TABLE carts (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id TEXT REFERENCES restaurants(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Composite key used by cart_items to enforce "all items from the cart's restaurant".
  CONSTRAINT carts_id_restaurant_key UNIQUE (id, restaurant_id)
);
CREATE INDEX carts_restaurant_idx ON carts (restaurant_id);

CREATE TABLE cart_items (
  id            TEXT PRIMARY KEY,
  cart_id       TEXT NOT NULL,
  restaurant_id TEXT NOT NULL,
  dish_id       TEXT NOT NULL,
  quantity      INTEGER NOT NULL,
  CONSTRAINT cart_items_quantity_check CHECK (quantity BETWEEN 1 AND 50), -- MAX_LINE_QUANTITY = 50
  CONSTRAINT cart_items_cart_dish_key UNIQUE (cart_id, dish_id),
  -- The cart must currently be bound to this restaurant.
  CONSTRAINT cart_items_cart_fk
    FOREIGN KEY (cart_id, restaurant_id) REFERENCES carts(id, restaurant_id)
    ON DELETE CASCADE,
  -- The dish must belong to the same restaurant (no mixed-restaurant carts).
  CONSTRAINT cart_items_dish_fk
    FOREIGN KEY (dish_id, restaurant_id) REFERENCES dishes(id, restaurant_id)
    ON DELETE RESTRICT
);
CREATE INDEX cart_items_dish_restaurant_idx ON cart_items (dish_id, restaurant_id);
CREATE INDEX cart_items_cart_restaurant_idx ON cart_items (cart_id, restaurant_id);

/* ==================================================== confirmations */

-- A confirmation is a short-lived, single-use record tied to one cart and to the
-- exact cart lines saved in confirmation_items.
CREATE TABLE confirmations (
  id                       TEXT PRIMARY KEY,
  user_id                  TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_id                  TEXT NOT NULL REFERENCES carts(id) ON DELETE CASCADE,
  cart_hash                TEXT NOT NULL,
  restaurant_id            TEXT NOT NULL REFERENCES restaurants(id) ON DELETE RESTRICT,
  subtotal                 NUMERIC(12,2) NOT NULL,
  delivery_fee             NUMERIC(12,2) NOT NULL,
  total                    NUMERIC(12,2) NOT NULL,
  over_2000                BOOLEAN NOT NULL DEFAULT false,
  acknowledged_over_2000   BOOLEAN NOT NULL DEFAULT false,
  expires_at               TIMESTAMPTZ NOT NULL,
  used_at                  TIMESTAMPTZ,
  order_id                 TEXT,  -- FK added after orders exists (circular reference)
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT confirmations_amounts_check
    CHECK (subtotal >= 0 AND delivery_fee >= 0 AND total >= 0 AND total = subtotal + delivery_fee),
  CONSTRAINT confirmations_over_2000_check CHECK (over_2000 = (total > 2000)),
  -- Orders above ₹2000 need an explicit acknowledgement before a confirmation is issued.
  CONSTRAINT confirmations_over_2000_ack_check CHECK (NOT over_2000 OR acknowledged_over_2000),
  CONSTRAINT confirmations_expiry_check CHECK (expires_at > created_at),
  -- Maximum TTL. 11 minutes gives a small tolerance above the 10-minute app TTL.
  CONSTRAINT confirmations_ttl_check CHECK (expires_at <= created_at + interval '11 minutes'),
  CONSTRAINT confirmations_cart_hash_check CHECK (cart_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT confirmations_used_pair_check
    CHECK ((used_at IS NULL AND order_id IS NULL) OR (used_at IS NOT NULL AND order_id IS NOT NULL)),
  -- Needed for the composite FK from confirmation_items.
  CONSTRAINT confirmations_id_restaurant_key UNIQUE (id, restaurant_id)
);
CREATE INDEX confirmations_user_expiry_idx ON confirmations (user_id, expires_at DESC);
CREATE INDEX confirmations_active_idx ON confirmations (user_id) WHERE used_at IS NULL;
CREATE INDEX confirmations_order_idx ON confirmations (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX confirmations_restaurant_idx ON confirmations (restaurant_id);
CREATE INDEX confirmations_cart_idx ON confirmations (cart_id);

-- Snapshot of the exact cart lines approved by preview_order.
CREATE TABLE confirmation_items (
  confirmation_id TEXT NOT NULL,
  restaurant_id   TEXT NOT NULL,
  dish_id         TEXT NOT NULL,
  quantity        INTEGER NOT NULL,
  unit_price      NUMERIC(12,2) NOT NULL,
  CONSTRAINT confirmation_items_quantity_check CHECK (quantity BETWEEN 1 AND 50),
  CONSTRAINT confirmation_items_unit_price_check CHECK (unit_price >= 0),
  CONSTRAINT confirmation_items_pk PRIMARY KEY (confirmation_id, dish_id),
  -- Confirmation must belong to the same restaurant.
  CONSTRAINT confirmation_items_confirmation_fk
    FOREIGN KEY (confirmation_id, restaurant_id) REFERENCES confirmations(id, restaurant_id)
    ON DELETE CASCADE,
  -- Dish must belong to the same restaurant.
  CONSTRAINT confirmation_items_dish_fk
    FOREIGN KEY (dish_id, restaurant_id) REFERENCES dishes(id, restaurant_id)
    ON DELETE RESTRICT
);
CREATE INDEX confirmation_items_dish_restaurant_idx ON confirmation_items (dish_id, restaurant_id);

/* ======================================================= orders */

CREATE TABLE orders (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  restaurant_id   TEXT NOT NULL REFERENCES restaurants(id) ON DELETE RESTRICT,
  -- NOT NULL + UNIQUE + FK: an order needs a confirmation, and a confirmation makes one order.
  confirmation_id TEXT NOT NULL UNIQUE REFERENCES confirmations(id) ON DELETE RESTRICT,
  status          order_status NOT NULL DEFAULT 'PLACED',
  subtotal        NUMERIC(12,2) NOT NULL,
  delivery_fee    NUMERIC(12,2) NOT NULL,
  total           NUMERIC(12,2) NOT NULL,
  address         TEXT NOT NULL,
  eta_minutes     INTEGER NOT NULL,
  placed_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  cancelled_at    TIMESTAMPTZ,
  CONSTRAINT orders_amounts_check CHECK (subtotal >= 0 AND delivery_fee >= 0 AND total = subtotal + delivery_fee),
  CONSTRAINT orders_eta_check CHECK (eta_minutes >= 0),
  CONSTRAINT orders_cancelled_check CHECK ((status = 'CANCELLED') = (cancelled_at IS NOT NULL))
);
CREATE INDEX orders_user_placed_idx ON orders (user_id, placed_at DESC);
CREATE INDEX orders_restaurant_idx ON orders (restaurant_id);
CREATE INDEX orders_status_idx ON orders (status);

ALTER TABLE confirmations
  ADD CONSTRAINT confirmations_order_fk
  FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE RESTRICT;

/* =================================================== order items */
-- Database-enforced order/order_items guards:
--  * order_items_profile_guard fills name, unit_price, veg_type and jain_friendly from the
--    dish row on INSERT (client values are ignored). On UPDATE, snapshot columns cannot
--    change unless dish_id changes; then they are copied from the new dish.
--  * It also checks the order user's structured diet/allergen profile.
--  * check_order_totals (deferred to COMMIT) checks item count, subtotal, restaurant match,
--    and exact match against confirmation_items for both old and new order ids on UPDATE.
-- Application responsibilities:
--  * Build confirmation_items to match the cart exactly, with current dish prices.
--  * Insert the order and all order_items in one transaction.
--  * Insert one order_items row for every confirmed line with the confirmed quantity.

CREATE TABLE order_items (
  id            TEXT PRIMARY KEY,
  order_id      TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  dish_id       TEXT NOT NULL REFERENCES dishes(id) ON DELETE RESTRICT,
  name          TEXT NOT NULL,                  -- snapshot at order time
  quantity      INTEGER NOT NULL,
  unit_price    NUMERIC(12,2) NOT NULL,         -- snapshot at order time
  veg_type      dish_veg_type NOT NULL,         -- snapshot at order time
  jain_friendly BOOLEAN NOT NULL,               -- snapshot at order time
  CONSTRAINT order_items_quantity_check CHECK (quantity BETWEEN 1 AND 50),
  CONSTRAINT order_items_unit_price_check CHECK (unit_price >= 0),
  CONSTRAINT order_items_order_dish_key UNIQUE (order_id, dish_id)
);
CREATE INDEX order_items_order_idx ON order_items (order_id);
CREATE INDEX order_items_dish_idx ON order_items (dish_id);

CREATE TABLE order_item_allergens (
  order_item_id TEXT NOT NULL REFERENCES order_items(id) ON DELETE CASCADE,
  allergen_code TEXT NOT NULL REFERENCES allergens(code) ON DELETE RESTRICT,
  PRIMARY KEY (order_item_id, allergen_code)
);
CREATE INDEX order_item_allergens_code_idx ON order_item_allergens (allergen_code);

/* ============================================ order status history */

CREATE TABLE order_events (
  id       TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status   order_status NOT NULL,
  at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT order_events_order_status_key UNIQUE (order_id, status)
);
CREATE INDEX order_events_order_at_idx ON order_events (order_id, at);

/* ====================================================== functions */

CREATE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- Shared structured dietary and allergen guard.
-- It uses only database tables. The app keeps its name-keyword heuristics.
CREATE FUNCTION assert_dish_allowed(p_user_id TEXT, p_dish_id TEXT) RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  d      dishes%ROWTYPE;
  v_diet user_diet;
BEGIN
  SELECT * INTO d FROM dishes WHERE id = p_dish_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: dish % not found', p_dish_id
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT diet INTO v_diet FROM user_profiles WHERE user_id = p_user_id;
  IF NOT FOUND THEN
    v_diet := 'nonveg';
  END IF;

  IF v_diet = 'veg' AND d.veg_type <> 'veg' THEN
    RAISE EXCEPTION 'DIET_VIOLATION: dish % is not vegetarian', p_dish_id
      USING ERRCODE = 'check_violation';
  ELSIF v_diet = 'jain' AND NOT (d.veg_type = 'veg' AND d.jain_friendly) THEN
    RAISE EXCEPTION 'DIET_VIOLATION: dish % is not Jain-friendly', p_dish_id
      USING ERRCODE = 'check_violation';
  ELSIF v_diet = 'eggetarian' AND d.veg_type = 'nonveg' THEN
    RAISE EXCEPTION 'DIET_VIOLATION: dish % contains meat', p_dish_id
      USING ERRCODE = 'check_violation';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM dish_allergens da
      JOIN user_allergens ua ON ua.allergen_code = da.allergen_code
     WHERE da.dish_id = p_dish_id
       AND ua.user_id = p_user_id
  ) THEN
    RAISE EXCEPTION 'ALLERGEN_CONFLICT: dish % contains an allergen in the user profile', p_dish_id
      USING ERRCODE = 'check_violation';
  END IF;
END;
$$;

-- --------------------------------------------------- confirmations guard
-- Confirmation business fields are immutable. Expiry may only be shortened.
-- A used confirmation cannot be changed or deleted.
CREATE FUNCTION confirmations_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.used_at IS NOT NULL THEN
      RAISE EXCEPTION 'CONFIRMATION_USED: a used confirmation cannot be deleted'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.used_at IS NOT NULL THEN
    IF NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.cart_id IS DISTINCT FROM OLD.cart_id
       OR NEW.cart_hash IS DISTINCT FROM OLD.cart_hash
       OR NEW.restaurant_id IS DISTINCT FROM OLD.restaurant_id
       OR NEW.subtotal IS DISTINCT FROM OLD.subtotal
       OR NEW.delivery_fee IS DISTINCT FROM OLD.delivery_fee
       OR NEW.total IS DISTINCT FROM OLD.total
       OR NEW.over_2000 IS DISTINCT FROM OLD.over_2000
       OR NEW.acknowledged_over_2000 IS DISTINCT FROM OLD.acknowledged_over_2000
       OR NEW.expires_at IS DISTINCT FROM OLD.expires_at
       OR NEW.used_at IS DISTINCT FROM OLD.used_at
       OR NEW.order_id IS DISTINCT FROM OLD.order_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'CONFIRMATION_USED: a used confirmation is read-only'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.cart_id IS DISTINCT FROM OLD.cart_id
     OR NEW.cart_hash IS DISTINCT FROM OLD.cart_hash
     OR NEW.restaurant_id IS DISTINCT FROM OLD.restaurant_id
     OR NEW.subtotal IS DISTINCT FROM OLD.subtotal
     OR NEW.delivery_fee IS DISTINCT FROM OLD.delivery_fee
     OR NEW.total IS DISTINCT FROM OLD.total
     OR NEW.over_2000 IS DISTINCT FROM OLD.over_2000
     OR NEW.acknowledged_over_2000 IS DISTINCT FROM OLD.acknowledged_over_2000
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'INVALID_CONFIRMATION: confirmation fields are immutable'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.expires_at > OLD.expires_at THEN
    RAISE EXCEPTION 'INVALID_CONFIRMATION: expiry can only be shortened'
      USING ERRCODE = 'check_violation';
  END IF;

  -- Only a consistent order row can consume a confirmation. The order must
  -- reference this confirmation, and both rows must agree on owner and restaurant.
  IF NEW.used_at IS DISTINCT FROM OLD.used_at
     OR NEW.order_id IS DISTINCT FROM OLD.order_id THEN
    IF NEW.used_at IS NULL OR NEW.order_id IS NULL THEN
      RAISE EXCEPTION 'INVALID_CONFIRMATION: used_at and order_id must be set together'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (
      SELECT 1
        FROM orders o
       WHERE o.id = NEW.order_id
         AND o.confirmation_id = NEW.id
         AND o.user_id = NEW.user_id
         AND o.restaurant_id = NEW.restaurant_id
    ) THEN
      RAISE EXCEPTION 'INVALID_CONFIRMATION: confirmation can only be consumed by its own order'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- A new confirmation locks the cart and expires older active confirmations for that cart.
-- This serialises preview_order calls for one cart and leaves only one active confirmation.
-- cart_hash, subtotal, delivery_fee and total are recomputed from the cart and current
-- dish prices. The delivery fee is fixed at 20.00 and must match src/lib/config.ts.
CREATE FUNCTION confirmations_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  cart_row        carts%ROWTYPE;
  v_line_count    INTEGER;
  v_matched_count INTEGER;
  v_items_json    TEXT;
  v_canonical     TEXT;
  v_cart_hash     TEXT;
  v_subtotal      NUMERIC(12,2);
  v_delivery_fee  CONSTANT NUMERIC(12,2) := 20.00;
  v_total         NUMERIC(12,2);
  v_over_2000     BOOLEAN;
BEGIN
  IF NEW.used_at IS NOT NULL OR NEW.order_id IS NOT NULL THEN
    RAISE EXCEPTION 'INVALID_CONFIRMATION: new confirmation cannot be pre-used'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT * INTO cart_row FROM carts WHERE id = NEW.cart_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVALID_CONFIRMATION: cart % not found', NEW.cart_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF cart_row.user_id <> NEW.user_id THEN
    RAISE EXCEPTION 'INVALID_CONFIRMATION: cart belongs to another user'
      USING ERRCODE = 'check_violation';
  END IF;
  IF cart_row.restaurant_id IS DISTINCT FROM NEW.restaurant_id THEN
    RAISE EXCEPTION 'CART_CHANGED: cart restaurant does not match the confirmation'
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT count(*)::int,
         count(d.id)::int,
         COALESCE(sum(ci.quantity * d.price), 0)::numeric(12,2),
         string_agg(
           '[' || to_json(ci.dish_id) || ',' || ci.quantity::text || ']',
           ',' ORDER BY ci.dish_id COLLATE "C"
         )
    INTO v_line_count, v_matched_count, v_subtotal, v_items_json
    FROM cart_items ci
    LEFT JOIN dishes d
      ON d.id = ci.dish_id
     AND d.restaurant_id = cart_row.restaurant_id
   WHERE ci.cart_id = NEW.cart_id;

  IF v_line_count = 0 THEN
    RAISE EXCEPTION 'CART_EMPTY: cart % has no items', NEW.cart_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_matched_count <> v_line_count THEN
    RAISE EXCEPTION 'CART_CHANGED: cart contains an unknown or foreign dish'
      USING ERRCODE = 'check_violation';
  END IF;

  v_canonical := '{"restaurantId":' || to_json(cart_row.restaurant_id) || ',"items":[' || v_items_json || ']}';
  v_cart_hash := encode(sha256(convert_to(v_canonical, 'UTF8')), 'hex');

  IF NEW.cart_hash IS DISTINCT FROM v_cart_hash THEN
    RAISE EXCEPTION 'CART_CHANGED: cart hash does not match the current cart'
      USING ERRCODE = 'check_violation';
  END IF;

  v_total := v_subtotal + v_delivery_fee;
  v_over_2000 := v_total > 2000.00;

  IF NEW.subtotal IS DISTINCT FROM v_subtotal
     OR NEW.delivery_fee IS DISTINCT FROM v_delivery_fee
     OR NEW.total IS DISTINCT FROM v_total THEN
    RAISE EXCEPTION 'CART_CHANGED: confirmation amounts do not match the current cart'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.over_2000 IS DISTINCT FROM v_over_2000 THEN
    RAISE EXCEPTION 'CART_CHANGED: over_2000 flag does not match the total'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_over_2000 AND NEW.acknowledged_over_2000 IS NOT TRUE THEN
    RAISE EXCEPTION 'OVER_2000: explicit acknowledgement is required'
      USING ERRCODE = 'check_violation';
  END IF;

  NEW.subtotal := v_subtotal;
  NEW.delivery_fee := v_delivery_fee;
  NEW.total := v_total;
  NEW.over_2000 := v_over_2000;

  UPDATE confirmations
     SET expires_at = GREATEST(created_at + interval '1 microsecond', clock_timestamp())
   WHERE cart_id = NEW.cart_id
     AND id <> NEW.id
     AND used_at IS NULL
     AND expires_at > clock_timestamp();

  RETURN NEW;
END;
$$;

-- Locks the parent cart on every cart_items change. This is compatible with the
-- FOR UPDATE lock taken by orders_before_write during checkout. cart_id cannot
-- change, so one cart is locked per statement and lock order stays fixed.
CREATE FUNCTION cart_items_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_user_id TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM 1 FROM carts WHERE id = OLD.cart_id FOR UPDATE;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' AND NEW.cart_id IS DISTINCT FROM OLD.cart_id THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: cart_items.cart_id is immutable'
      USING ERRCODE = 'check_violation';
  END IF;

  PERFORM 1 FROM carts WHERE id = NEW.cart_id FOR UPDATE;

  SELECT user_id INTO v_user_id FROM carts WHERE id = NEW.cart_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: cart % not found', NEW.cart_id
      USING ERRCODE = 'check_violation';
  END IF;

  PERFORM assert_dish_allowed(v_user_id, NEW.dish_id);
  RETURN NEW;
END;
$$;

-- Confirmation lines must pass the user's diet/allergen profile and use the
-- current dish price. A used confirmation snapshot is immutable: no inserts,
-- updates or deletes are allowed. Unused confirmations can be updated or deleted
-- (cleanup and FK cascade). The parent confirmation row is locked FOR SHARE
-- before every used_at read. This blocks against orders_before_write's FOR UPDATE
-- lock on the same row, so no item change can pass after checkout consumes it.
CREATE FUNCTION confirmation_items_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_user_id TEXT;
  v_used_at TIMESTAMPTZ;
BEGIN
  IF TG_OP = 'DELETE' THEN
    SELECT used_at INTO v_used_at
      FROM confirmations WHERE id = OLD.confirmation_id
      FOR SHARE;
    IF FOUND AND v_used_at IS NOT NULL THEN
      RAISE EXCEPTION 'CONFIRMATION_USED: items of a used confirmation cannot be deleted'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Parent not found: the parent was just deleted by an allowed cleanup cascade.
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    SELECT used_at INTO v_used_at
      FROM confirmations WHERE id = OLD.confirmation_id
      FOR SHARE;
    IF FOUND AND v_used_at IS NOT NULL THEN
      RAISE EXCEPTION 'CONFIRMATION_USED: items of a used confirmation are read-only'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.confirmation_id IS DISTINCT FROM OLD.confirmation_id
       OR NEW.dish_id IS DISTINCT FROM OLD.dish_id
       OR NEW.restaurant_id IS DISTINCT FROM OLD.restaurant_id THEN
      RAISE EXCEPTION 'INVALID_CONFIRMATION: snapshot item identity is immutable'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  SELECT user_id, used_at INTO v_user_id, v_used_at
    FROM confirmations WHERE id = NEW.confirmation_id
    FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'INVALID_CONFIRMATION: confirmation % not found', NEW.confirmation_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_used_at IS NOT NULL THEN
    RAISE EXCEPTION 'CONFIRMATION_USED: items cannot be added to a used confirmation'
      USING ERRCODE = 'check_violation';
  END IF;

  PERFORM assert_dish_allowed(v_user_id, NEW.dish_id);

  IF NOT EXISTS (
    SELECT 1 FROM dishes WHERE id = NEW.dish_id AND price = NEW.unit_price
  ) THEN
    RAISE EXCEPTION 'CART_CHANGED: unit price for dish % is not the current price', NEW.dish_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

-- ------------------------------------------------------- orders: insert
-- Refuses the insert unless the confirmation exists, belongs to the same user,
-- is unused, is not expired, matches the cart and confirmation_items, and the
-- restaurant is open.
-- SECURITY DEFINER: owner expectation is twiggy_owner. The restaurant FOR SHARE
-- lock runs as the migration owner, so twiggy_app does not need UPDATE on restaurants.
CREATE FUNCTION orders_before_write() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  c              confirmations%ROWTYPE;
  cart_row       carts%ROWTYPE;
  rest_open      BOOLEAN;
  items_subtotal NUMERIC(12,2);
  old_idx        INTEGER;
  new_idx        INTEGER;
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Lock the user's cart first. This matches the lock order used by cart_items_guard.
    SELECT * INTO cart_row FROM carts WHERE user_id = NEW.user_id FOR UPDATE;
    IF NOT FOUND OR cart_row.restaurant_id IS NULL THEN
      RAISE EXCEPTION 'CART_EMPTY: cart is empty'
        USING ERRCODE = 'check_violation';
    END IF;

    SELECT * INTO c FROM confirmations WHERE id = NEW.confirmation_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'INVALID_CONFIRMATION: unknown confirmation id %', NEW.confirmation_id
        USING ERRCODE = 'check_violation';
    END IF;
    IF c.user_id <> NEW.user_id THEN
      RAISE EXCEPTION 'INVALID_CONFIRMATION: confirmation belongs to another user'
        USING ERRCODE = 'check_violation';
    END IF;
    IF c.used_at IS NOT NULL OR c.order_id IS NOT NULL THEN
      RAISE EXCEPTION 'CONFIRMATION_USED: confirmation % was already used', c.id
        USING ERRCODE = 'check_violation';
    END IF;
    IF c.expires_at <= clock_timestamp() THEN
      RAISE EXCEPTION 'CONFIRMATION_EXPIRED: confirmation % expired at %', c.id, c.expires_at
        USING ERRCODE = 'check_violation';
    END IF;
    IF c.restaurant_id <> NEW.restaurant_id
       OR c.subtotal <> NEW.subtotal
       OR c.delivery_fee <> NEW.delivery_fee
       OR c.total <> NEW.total THEN
      RAISE EXCEPTION 'CART_CHANGED: order does not match the confirmed cart'
        USING ERRCODE = 'check_violation';
    END IF;
    IF c.cart_id <> cart_row.id THEN
      RAISE EXCEPTION 'CART_CHANGED: confirmation belongs to another cart'
        USING ERRCODE = 'check_violation';
    END IF;
    IF cart_row.restaurant_id <> NEW.restaurant_id THEN
      RAISE EXCEPTION 'CART_CHANGED: cart restaurant changed after preview_order'
        USING ERRCODE = 'check_violation';
    END IF;

    -- Closed restaurants cannot take orders. FOR SHARE blocks a concurrent close.
    SELECT is_open INTO rest_open FROM restaurants WHERE id = NEW.restaurant_id FOR SHARE;
    IF NOT FOUND OR rest_open IS NOT TRUE THEN
      RAISE EXCEPTION 'CLOSED_RESTAURANT: restaurant % is closed or missing', NEW.restaurant_id
        USING ERRCODE = 'check_violation';
    END IF;

    -- The current cart must match the confirmation snapshot exactly.
    IF NOT EXISTS (SELECT 1 FROM cart_items WHERE cart_id = cart_row.id) THEN
      RAISE EXCEPTION 'CART_EMPTY: cart has no items'
        USING ERRCODE = 'check_violation';
    END IF;

    IF EXISTS (
      SELECT 1
        FROM confirmation_items ci
        LEFT JOIN cart_items cti
          ON cti.cart_id = cart_row.id AND cti.dish_id = ci.dish_id
       WHERE ci.confirmation_id = c.id
         AND (cti.dish_id IS NULL OR cti.quantity <> ci.quantity)
    ) OR EXISTS (
      SELECT 1
        FROM cart_items cti
        LEFT JOIN confirmation_items ci
          ON ci.confirmation_id = c.id AND ci.dish_id = cti.dish_id
       WHERE cti.cart_id = cart_row.id
         AND ci.dish_id IS NULL
    ) THEN
      RAISE EXCEPTION 'CART_CHANGED: cart items differ from the confirmed cart'
        USING ERRCODE = 'check_violation';
    END IF;

    -- Dish price must not change between preview_order and place_order.
    IF EXISTS (
      SELECT 1
        FROM confirmation_items ci
        JOIN dishes d ON d.id = ci.dish_id AND d.restaurant_id = ci.restaurant_id
       WHERE ci.confirmation_id = c.id
         AND d.price <> ci.unit_price
    ) THEN
      RAISE EXCEPTION 'CART_CHANGED: a dish price changed after preview_order'
        USING ERRCODE = 'check_violation';
    END IF;

    SELECT COALESCE(sum(quantity * unit_price), 0) INTO items_subtotal
      FROM confirmation_items
     WHERE confirmation_id = c.id;
    IF items_subtotal <> NEW.subtotal THEN
      RAISE EXCEPTION 'CART_CHANGED: confirmed item total % does not match subtotal %',
        items_subtotal, NEW.subtotal
        USING ERRCODE = 'check_violation';
    END IF;

    -- Orders always start at PLACED. Use the database clock for history ordering.
    NEW.status := 'PLACED';
    NEW.cancelled_at := NULL;
    NEW.placed_at := clock_timestamp();
    RETURN NEW;
  END IF;

  -- UPDATE: key fields stay fixed.
  IF NEW.id <> OLD.id OR NEW.user_id <> OLD.user_id OR NEW.restaurant_id <> OLD.restaurant_id
     OR NEW.confirmation_id <> OLD.confirmation_id OR NEW.subtotal <> OLD.subtotal
     OR NEW.delivery_fee <> OLD.delivery_fee OR NEW.total <> OLD.total
     OR NEW.address <> OLD.address OR NEW.eta_minutes <> OLD.eta_minutes
     OR NEW.placed_at <> OLD.placed_at THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: order core fields are immutable'
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status IN ('DELIVERED', 'CANCELLED') THEN
      RAISE EXCEPTION 'ORDER_STATUS_INVALID: order is already %', OLD.status
        USING ERRCODE = 'check_violation';
    END IF;

    IF NEW.status = 'CANCELLED' THEN
      IF OLD.status NOT IN ('PLACED', 'ACCEPTED', 'PREPARING') THEN
        RAISE EXCEPTION 'ORDER_NOT_CANCELLABLE: order cannot be cancelled from %', OLD.status
          USING ERRCODE = 'check_violation';
      END IF;
      NEW.cancelled_at := clock_timestamp();
    ELSE
      old_idx := array_position(
        ARRAY['PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED']::text[], OLD.status::text);
      new_idx := array_position(
        ARRAY['PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED']::text[], NEW.status::text);
      -- Only the next forward state is allowed. Skipping a state is rejected.
      IF old_idx IS NULL OR new_idx IS NULL OR new_idx <> old_idx + 1 THEN
        RAISE EXCEPTION 'ORDER_STATUS_INVALID: cannot move from % to %', OLD.status, NEW.status
          USING ERRCODE = 'check_violation';
      END IF;
      NEW.cancelled_at := NULL;
    END IF;
  ELSE
    -- cancelled_at changes only together with a status change.
    NEW.cancelled_at := OLD.cancelled_at;
  END IF;

  RETURN NEW;
END;
$$;

-- Marks the confirmation as used, expires sibling confirmations for the cart,
-- clears the cart, and writes the first history event.
-- SECURITY DEFINER: the trigger runs as the migration/owner role, so the runtime
-- role does not need INSERT on order_events. search_path pins pg_temp last, so a
-- runtime temp table cannot shadow the public tables used here or in nested triggers.
CREATE FUNCTION orders_after_insert() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_cart_id TEXT;
BEGIN
  SELECT cart_id INTO v_cart_id FROM confirmations WHERE id = NEW.confirmation_id;

  UPDATE confirmations
     SET used_at = clock_timestamp(), order_id = NEW.id
   WHERE id = NEW.confirmation_id;

  UPDATE confirmations
     SET expires_at = GREATEST(created_at + interval '1 microsecond', clock_timestamp())
   WHERE cart_id = v_cart_id
     AND id <> NEW.confirmation_id
     AND used_at IS NULL
     AND expires_at > clock_timestamp();

  DELETE FROM cart_items WHERE cart_id = v_cart_id;
  UPDATE carts SET restaurant_id = NULL WHERE id = v_cart_id;

  INSERT INTO order_events (id, order_id, status, at)
  VALUES ('ev_' || replace(gen_random_uuid()::text, '-', ''), NEW.id, 'PLACED', NEW.placed_at);
  RETURN NULL;
END;
$$;

-- Writes a history event whenever orders.status changes.
-- SECURITY DEFINER: writes order_events as the migration/owner role.
CREATE FUNCTION orders_log_status() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  next_at TIMESTAMPTZ := clock_timestamp();
BEGIN
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF NEW.status = 'CANCELLED' AND NEW.cancelled_at IS NOT NULL THEN
      next_at := NEW.cancelled_at;
    END IF;
    INSERT INTO order_events (id, order_id, status, at)
    VALUES ('ev_' || replace(gen_random_uuid()::text, '-', ''), NEW.id, NEW.status, next_at)
    ON CONFLICT (order_id, status) DO NOTHING;
  END IF;
  RETURN NULL;
END;
$$;

-- The two SECURITY DEFINER history functions must not be executable by PUBLIC.
-- Their owner (the migration role) keeps owner privileges and can still create and
-- fire the triggers. Do not grant EXECUTE on these functions to the runtime role.
REVOKE EXECUTE ON FUNCTION orders_after_insert() FROM PUBLIC, twiggy_app;
REVOKE EXECUTE ON FUNCTION orders_log_status() FROM PUBLIC, twiggy_app;
REVOKE EXECUTE ON FUNCTION orders_before_write() FROM PUBLIC, twiggy_app;

-- ------------------------------------------------- order_events guard
-- First event must be PLACED. Forward events must move to the next state only.
-- CANCELLED is allowed only from PLACED / ACCEPTED / PREPARING. Nothing follows
-- DELIVERED or CANCELLED. Adjacent duplicate inserts are ignored.
-- An event must also match the current orders.status. This keeps history tied
-- to the order: no event can advance without the matching order status change.
-- Normal writes come from orders_after_insert and orders_log_status only.
CREATE FUNCTION order_events_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  o         orders%ROWTYPE;
  prev      order_events%ROWTYPE;
  prev_idx  INTEGER;
  new_idx   INTEGER;
BEGIN
  SELECT * INTO o FROM orders WHERE id = NEW.order_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: order % not found', NEW.order_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> o.status THEN
    RAISE EXCEPTION 'ORDER_STATUS_INVALID: event status % does not match order status %',
      NEW.status, o.status
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT * INTO prev
    FROM order_events
   WHERE order_id = NEW.order_id
   ORDER BY at DESC, id DESC
   LIMIT 1;

  IF NOT FOUND THEN
    IF NEW.status <> 'PLACED' THEN
      RAISE EXCEPTION 'ORDER_STATUS_INVALID: first event must be PLACED'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- Idempotent duplicate (same status as the latest event) is dropped.
  IF prev.status = NEW.status THEN
    RETURN NULL;
  END IF;

  IF prev.status IN ('DELIVERED', 'CANCELLED') THEN
    RAISE EXCEPTION 'ORDER_STATUS_INVALID: no events allowed after %', prev.status
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.status = 'CANCELLED' THEN
    IF prev.status NOT IN ('PLACED', 'ACCEPTED', 'PREPARING') THEN
      RAISE EXCEPTION 'ORDER_NOT_CANCELLABLE: order cannot be cancelled from %', prev.status
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  prev_idx := array_position(
    ARRAY['PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED']::text[], prev.status::text);
  new_idx := array_position(
    ARRAY['PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED']::text[], NEW.status::text);

  -- Only the next forward state is allowed. Skipping a state is rejected.
  IF prev_idx IS NULL OR new_idx IS NULL OR new_idx <> prev_idx + 1 THEN
    RAISE EXCEPTION 'ORDER_STATUS_INVALID: cannot move from % to %', prev.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

-- Order lines are checked against the order user's structured diet/allergen profile.
-- On INSERT, snapshot columns (name, unit_price, veg_type, jain_friendly) are copied
-- from the dish row and client values are ignored. On UPDATE, snapshot columns are
-- fixed unless dish_id changes; then they are copied from the new dish. Totals and
-- links to confirmation_items are checked by the deferred check_order_totals() trigger.
CREATE FUNCTION order_items_profile_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_user_id TEXT;
  d         dishes%ROWTYPE;
BEGIN
  SELECT user_id INTO v_user_id FROM orders WHERE id = NEW.order_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: order % not found', NEW.order_id
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT * INTO d FROM dishes WHERE id = NEW.dish_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: dish % not found', NEW.dish_id
      USING ERRCODE = 'check_violation';
  END IF;

  PERFORM assert_dish_allowed(v_user_id, NEW.dish_id);

  IF TG_OP = 'INSERT' THEN
    NEW.name := d.name;
    NEW.unit_price := d.price;
    NEW.veg_type := d.veg_type;
    NEW.jain_friendly := d.jain_friendly;
  ELSIF NEW.dish_id IS DISTINCT FROM OLD.dish_id THEN
    NEW.name := d.name;
    NEW.unit_price := d.price;
    NEW.veg_type := d.veg_type;
    NEW.jain_friendly := d.jain_friendly;
  ELSE
    IF NEW.name IS DISTINCT FROM OLD.name
       OR NEW.unit_price IS DISTINCT FROM OLD.unit_price
       OR NEW.veg_type IS DISTINCT FROM OLD.veg_type
       OR NEW.jain_friendly IS DISTINCT FROM OLD.jain_friendly THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: order item snapshot fields are immutable'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- Snapshot allergens from the dish into the order item. SECURITY DEFINER runs as
-- the migration/owner role; twiggy_app has no direct writes on order_item_allergens.
-- ON CONFLICT makes repeated or duplicate trigger execution harmless.
CREATE FUNCTION snapshot_order_item_allergens() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  INSERT INTO order_item_allergens (order_item_id, allergen_code)
  SELECT NEW.id, da.allergen_code
    FROM dish_allergens da
   WHERE da.dish_id = NEW.dish_id
  ON CONFLICT (order_item_id, allergen_code) DO NOTHING;
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION snapshot_order_item_allergens() FROM PUBLIC, twiggy_app;

-- order_items cannot be changed or removed after placement. INSERT stays available
-- for the order creation transaction; deferred totals still run at COMMIT.
CREATE FUNCTION order_items_immutable_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'ORDER_ITEM_IMMUTABLE: order items cannot be updated after placement'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ORDER_ITEM_IMMUTABLE: order items cannot be deleted after placement'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

-- Deferred check: order_items must exist, match confirmation_items, stay in the
-- order's restaurant, and sum to orders.subtotal. Deferring handles multi-row
-- inserts and the insert order (orders first, then order_items). On UPDATE of
-- order_items, both OLD.order_id and NEW.order_id are validated at COMMIT.
CREATE FUNCTION check_order_totals() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE
  v_order_id    TEXT;
  v_order_ids   TEXT[];
  o             orders%ROWTYPE;
  v_item_count  INTEGER;
  v_items_total NUMERIC(12,2);
BEGIN
  IF TG_TABLE_NAME = 'orders' THEN
    v_order_ids := ARRAY[NEW.id];
  ELSIF TG_OP = 'DELETE' THEN
    v_order_ids := ARRAY[OLD.order_id];
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.order_id IS DISTINCT FROM NEW.order_id THEN
      v_order_ids := ARRAY[OLD.order_id, NEW.order_id];
    ELSE
      v_order_ids := ARRAY[NEW.order_id];
    END IF;
  ELSE
    v_order_ids := ARRAY[NEW.order_id];
  END IF;

  FOREACH v_order_id IN ARRAY v_order_ids LOOP
    SELECT * INTO o FROM orders WHERE id = v_order_id;
    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    SELECT count(*)::int, COALESCE(sum(quantity * unit_price), 0)
      INTO v_item_count, v_items_total
      FROM order_items
     WHERE order_id = v_order_id;

    IF v_item_count = 0 THEN
      RAISE EXCEPTION 'CART_EMPTY: order % has no items', v_order_id
        USING ERRCODE = 'check_violation';
    END IF;

    IF v_items_total <> o.subtotal THEN
      RAISE EXCEPTION 'CART_CHANGED: order items total % does not match order subtotal %',
        v_items_total, o.subtotal
        USING ERRCODE = 'check_violation';
    END IF;

    IF EXISTS (
      SELECT 1
        FROM order_items oi
        JOIN dishes d ON d.id = oi.dish_id
       WHERE oi.order_id = v_order_id
         AND d.restaurant_id <> o.restaurant_id
    ) THEN
      RAISE EXCEPTION 'CART_RESTAURANT_CONFLICT: order item is from another restaurant'
        USING ERRCODE = 'check_violation';
    END IF;

    IF EXISTS (
      SELECT 1
        FROM confirmation_items ci
        LEFT JOIN order_items oi
          ON oi.order_id = v_order_id AND oi.dish_id = ci.dish_id
       WHERE ci.confirmation_id = o.confirmation_id
         AND (oi.dish_id IS NULL OR oi.quantity <> ci.quantity OR oi.unit_price <> ci.unit_price)
    ) OR EXISTS (
      SELECT 1
        FROM order_items oi
        LEFT JOIN confirmation_items ci
          ON ci.confirmation_id = o.confirmation_id AND ci.dish_id = oi.dish_id
       WHERE oi.order_id = v_order_id
         AND ci.dish_id IS NULL
    ) THEN
      RAISE EXCEPTION 'CART_CHANGED: order items do not match the confirmed cart'
        USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;

  RETURN NULL;
END;
$$;

/* ====================================================== triggers */

CREATE TRIGGER users_set_updated_at
  BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER user_profiles_set_updated_at
  BEFORE UPDATE ON user_profiles
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER carts_set_updated_at
  BEFORE UPDATE ON carts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TRIGGER confirmations_guard_row
  BEFORE UPDATE OR DELETE ON confirmations
  FOR EACH ROW EXECUTE FUNCTION confirmations_guard();

CREATE TRIGGER confirmations_before_insert_row
  BEFORE INSERT ON confirmations
  FOR EACH ROW EXECUTE FUNCTION confirmations_before_insert();

CREATE TRIGGER cart_items_guard_row
  BEFORE INSERT OR UPDATE OR DELETE ON cart_items
  FOR EACH ROW EXECUTE FUNCTION cart_items_guard();

CREATE TRIGGER confirmation_items_guard_row
  BEFORE INSERT OR UPDATE OR DELETE ON confirmation_items
  FOR EACH ROW EXECUTE FUNCTION confirmation_items_guard();

CREATE TRIGGER orders_before_write_row
  BEFORE INSERT OR UPDATE ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_before_write();

CREATE TRIGGER orders_after_insert_row
  AFTER INSERT ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_after_insert();

CREATE TRIGGER orders_log_status_row
  AFTER UPDATE OF status ON orders
  FOR EACH ROW EXECUTE FUNCTION orders_log_status();

CREATE TRIGGER order_events_before_insert_row
  BEFORE INSERT ON order_events
  FOR EACH ROW EXECUTE FUNCTION order_events_before_insert();

CREATE TRIGGER order_items_profile_guard_row
  BEFORE INSERT OR UPDATE ON order_items
  FOR EACH ROW EXECUTE FUNCTION order_items_profile_guard();

CREATE TRIGGER order_items_immutable_guard_row
  BEFORE UPDATE OR DELETE ON order_items
  FOR EACH ROW EXECUTE FUNCTION order_items_immutable_guard();

CREATE TRIGGER order_item_allergens_snapshot_row
  AFTER INSERT ON order_items
  FOR EACH ROW EXECUTE FUNCTION snapshot_order_item_allergens();

-- Deferred constraint triggers: checked at COMMIT. Multi-row order_items inserts work.
CREATE CONSTRAINT TRIGGER orders_check_totals_deferred
  AFTER INSERT ON orders
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_order_totals();

CREATE CONSTRAINT TRIGGER order_items_check_totals_deferred
  AFTER INSERT OR UPDATE OR DELETE ON order_items
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_order_totals();


/* ============================================ privilege guidance (comments only)
 *
 * Create twiggy_owner and twiggy_app before this migration. Run this migration,
 * seeds and future migrations as twiggy_owner. The migration owner owns tables
 * and SECURITY DEFINER functions (orders_before_write, orders_after_insert,
 * orders_log_status, snapshot_order_item_allergens). Do not run as twiggy_app.
 * Do not make twiggy_app the owner of tables or of those functions. Keep owner
 * credentials out of the application.
 *
 * twiggy_owner (migration/owner role):
 *   CREATE ROLE twiggy_owner LOGIN PASSWORD '...';
 *   GRANT CONNECT ON DATABASE neondb TO twiggy_owner;
 *   GRANT USAGE, CREATE ON SCHEMA public TO twiggy_owner;
 *
 * twiggy_app (runtime role):
 *   CREATE ROLE twiggy_app LOGIN PASSWORD '...';
 *   GRANT CONNECT ON DATABASE neondb TO twiggy_app;
 *   REVOKE CREATE ON SCHEMA public FROM PUBLIC;
 *   GRANT USAGE ON SCHEMA public TO twiggy_app;
 *   REVOKE TEMPORARY ON DATABASE neondb FROM PUBLIC;
 *   REVOKE TEMPORARY ON DATABASE neondb FROM twiggy_app;
 *
 * Remove any old broad grants before applying the matrix below:
 *   REVOKE ALL ON ALL TABLES IN SCHEMA public FROM twiggy_app;
 *
 * Read access:
 *   GRANT SELECT ON ALL TABLES IN SCHEMA public TO twiggy_app;
 *
 * Create rows:
 *   GRANT INSERT ON
 *     users, user_profiles, user_allergens, mcp_tokens,
 *     carts, cart_items, confirmations, confirmation_items,
 *     orders, order_items
 *     TO twiggy_app;
 *
 * Column-level updates:
 *   GRANT UPDATE (name) ON users TO twiggy_app;
 *   GRANT UPDATE (diet, city, address, lat, lng, default_budget) ON user_profiles TO twiggy_app;
 *   GRANT UPDATE (last_used_at, revoked_at) ON mcp_tokens TO twiggy_app;
 *   GRANT UPDATE (restaurant_id) ON carts TO twiggy_app;
 *   GRANT UPDATE (quantity) ON cart_items TO twiggy_app;
 *   GRANT UPDATE (expires_at) ON confirmations TO twiggy_app;
 *   GRANT UPDATE (status) ON orders TO twiggy_app;
 *
 * Deletes:
 *   GRANT DELETE ON user_allergens, cart_items TO twiggy_app;
 *
 * Helper function:
 *   GRANT EXECUTE ON FUNCTION assert_dish_allowed(text, text) TO twiggy_app;
 *
 * No writes:
 *   -- order_events: SELECT only. It is written by trigger functions.
 *   -- order_item_allergens: SELECT only. The snapshot trigger writes it.
 *   -- allergens, restaurants, dishes, dish_allergens: SELECT only.
 *   -- order_items: no UPDATE or DELETE. INSERT only.
 *   -- confirmations: no DELETE. Only expires_at can be updated.
 *   -- carts: only restaurant_id can be updated.
 *   -- orders: only status can be updated.
 *
 * History functions:
 *   -- PUBLIC and twiggy_app EXECUTE are revoked in this migration for
 *   -- orders_before_write(), orders_after_insert(), orders_log_status() and
 *   -- snapshot_order_item_allergens(). Do not grant EXECUTE on them.
 *
 * Safety notes:
 *   -- Never grant TRUNCATE, REFERENCES, TRIGGER or CREATE to twiggy_app.
 *   -- The application must not send INSERT, UPDATE or DELETE to order_events.
 *   -- The application must not send UPDATE or DELETE to order_items.
 *   -- Every trigger/helper function pins search_path = pg_catalog, public, pg_temp.
 *   -- The fixed delivery fee in confirmations_before_insert() is 20.00; it must
 *   -- match src/lib/config.ts.
 *   -- The cart hash canonical form is
 *   --   {"restaurantId":"...","items":[["dishId",quantity],...]}
 *   -- with dish IDs sorted by byte order. The application must compute the same
 *   -- SHA-256 hex value before calling preview_order.
 */
COMMIT;
