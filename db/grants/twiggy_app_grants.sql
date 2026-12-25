/* ============================================================================
 * Twiggy Genie - least-privilege grants for the runtime role twiggy_app
 * ============================================================================
 *
 * WHERE TO RUN
 *   Neon branch : twiggy_migration_test   (test branch only - never production)
 *   Database    : neondb
 *   Run as      : twiggy_owner            (migration/owner role, table owner)
 *   Do not run as twiggy_app. Do not run as neondb_owner.
 *
 *   Test branch host (use it from the test-branch connection string):
 *     <your-neon-host>
 *
 *   psql "postgresql://twiggy_owner@<your-neon-host>/neondb?sslmode=require" \
 *        -v ON_ERROR_STOP=1 -f db/grants/twiggy_app_grants.sql
 *
 * MANDATORY MANUAL PRECONDITION (the operator must do this)
 *   Before you run this script, check the connection hostname.
 *   It must be exactly:
 *     <your-neon-host>
 *   If the hostname is different, stop. Do not run the script.
 *
 *   PostgreSQL cannot read the Neon branch name. Neon SQL sessions return NULL
 *   for current_setting('neon.branch_name', true). So the script cannot prove
 *   that it is on the test branch. Only the hostname check proves that.
 *
 *   This script is NOT safe to run on production. It removes grants and
 *   changes the rights of twiggy_app. Run it on the test branch only.
 *
 * WHAT THIS SCRIPT DOES
 *   1. Removes all earlier broad grants from twiggy_app on schema public.
 *   2. Gives twiggy_app exactly the table, column and function rights that
 *      the TypeScript modules in src/lib need, and nothing more.
 *   3. Runs the verification queries at the end.
 *
 * WHAT THIS SCRIPT DOES NOT DO
 *   - It does not create, drop or alter any table, view, index or function.
 *   - It does not create or change any role, password or database setting.
 *   - It does not change application code.
 *   - It does not grant CREATE on schema public, nor TRUNCATE, REFERENCES or
 *     TRIGGER on any table.
 *   - It does not touch schema or database privileges. twiggy_owner is not the
 *     database owner, so those statements would fail here. The audit shows
 *     they are already correct; the commented block below is for neondb_owner
 *     if that ever changes.
 *
 * NOTES
 *   - Row locking: PostgreSQL needs UPDATE on at least one column of a table
 *     before SELECT ... FOR UPDATE works on it. The column grants below cover
 *     every locked table (carts, user_profiles, confirmations).
 *   - carts.user_id is NOT updatable. getOrCreateCart() now uses
 *     ON CONFLICT (user_id) DO NOTHING, so it needs no UPDATE on that column.
 *   - The four SECURITY DEFINER trigger functions stay without EXECUTE for
 *     twiggy_app. Trigger EXECUTE is checked when the trigger is created, not
 *     when it fires. Only assert_dish_allowed() is called from a trigger body,
 *     so only it needs a runtime EXECUTE grant.
 *   - assert_dish_allowed() is SECURITY INVOKER, so it reads dishes,
 *     user_profiles, dish_allergens and user_allergens with the caller's
 *     rights. The SELECT grants below cover that.
 *   - There are no sequences in this schema, so no sequence grants exist.
 *   - USAGE on the enum type user_diet stays with PUBLIC (default). The app
 *     casts $n::user_diet, so do not revoke it.
 * ========================================================================== */

-- ---------------------------------------------------------------- preflight
-- Hard stop if the session is not twiggy_owner or not on neondb.
-- The branch cannot be checked in SQL: Neon returns NULL for
-- neon.branch_name. If Neon does return a branch name, it must be
-- twiggy_migration_test. If it returns NULL, the script warns and continues;
-- in that case the hostname check above is the only branch proof.
DO $$
DECLARE
  v_branch TEXT;
BEGIN
  IF current_user <> 'twiggy_owner' THEN
    RAISE EXCEPTION 'Run this script as twiggy_owner, not %.', current_user;
  END IF;

  IF current_database() <> 'neondb' THEN
    RAISE EXCEPTION 'Run this script on database neondb, not %.', current_database();
  END IF;

  -- current_setting(..., true) returns NULL when the setting does not exist.
  -- NULL means "Neon does not expose the branch name", not "wrong branch".
  v_branch := current_setting('neon.branch_name', true);

  IF v_branch IS NOT NULL AND v_branch <> 'twiggy_migration_test' THEN
    RAISE EXCEPTION 'Refusing to run: Neon branch is "%", expected "twiggy_migration_test". Run this script on the test branch only.',
      v_branch;
  END IF;

  IF v_branch IS NULL THEN
    RAISE WARNING 'Neon does not expose neon.branch_name in this session, so the script cannot check the branch. STOP unless you already checked the connection hostname: <your-neon-host>';
  ELSE
    RAISE NOTICE 'Neon branch name check passed: %', v_branch;
  END IF;
END
$$;

BEGIN;

-- ------------------------------------------------- 1. remove old privileges
-- Makes the script repeatable and removes any old broad grants.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM twiggy_app;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM twiggy_app;

-- Schema and database privileges are NOT set here. Only the database owner
-- (neondb_owner) can change them, and the audit shows they are already right:
-- twiggy_app has USAGE on schema public, no CREATE on it, CONNECT on neondb.
-- Run these as neondb_owner only if the audit ever shows a difference:
--   GRANT USAGE ON SCHEMA public TO twiggy_app;
--   REVOKE CREATE ON SCHEMA public FROM twiggy_app;
--   GRANT CONNECT ON DATABASE neondb TO twiggy_app;
--   REVOKE TEMPORARY ON DATABASE neondb FROM twiggy_app;

-- ------------------------------------------------------------- 2. read data
-- Reference data (read only): restaurants, dishes, dish_allergens.
-- User data read by the app: users, user_profiles, user_allergens, mcp_tokens.
-- Commerce data read by the app: carts, cart_items, confirmations, orders,
-- order_items, order_item_allergens, order_events.
-- confirmation_items is listed by the audit matrix; the app only inserts it.
-- The allergens lookup table is not read by the app, so it gets no grant.
GRANT SELECT ON
  users,
  user_profiles,
  user_allergens,
  mcp_tokens,
  restaurants,
  dishes,
  dish_allergens,
  carts,
  cart_items,
  confirmations,
  confirmation_items,
  orders,
  order_items,
  order_item_allergens,
  order_events
  TO twiggy_app;

-- ------------------------------------------------------------ 3. create rows
-- users/user_profiles/user_allergens/mcp_tokens: signup and token issue.
-- carts/cart_items: cart use.
-- confirmations/confirmation_items: preview_order.
-- orders/order_items: place_order.
-- No INSERT on order_events or order_item_allergens: SECURITY DEFINER triggers
-- write those as twiggy_owner.
GRANT INSERT ON
  users,
  user_profiles,
  user_allergens,
  mcp_tokens,
  carts,
  cart_items,
  confirmations,
  confirmation_items,
  orders,
  order_items
  TO twiggy_app;

-- --------------------------------------------------- 4. column-level updates
-- A name change only.
GRANT UPDATE (name) ON users TO twiggy_app;

-- Profile edit. These columns are also enough for the FOR UPDATE lock in
-- loadProfileForSafety().
GRANT UPDATE (diet, city, address, lat, lng, default_budget)
  ON user_profiles TO twiggy_app;

-- MCP token use, and token revocation at logout.
GRANT UPDATE (last_used_at, revoked_at) ON mcp_tokens TO twiggy_app;

-- Bind or unbind the cart to a restaurant. NOT user_id: the cart is created
-- once per user with ON CONFLICT (user_id) DO NOTHING, and ownership is never
-- changed. This column also covers the FOR UPDATE lock on carts.
GRANT UPDATE (restaurant_id) ON carts TO twiggy_app;

-- Line quantity changes only. The cart, restaurant and dish stay fixed.
GRANT UPDATE (quantity) ON cart_items TO twiggy_app;

-- Shorten or expire a preview. This column also covers FOR UPDATE / FOR SHARE
-- on confirmations. used_at and order_id are set by the checkout trigger.
GRANT UPDATE (expires_at) ON confirmations TO twiggy_app;

-- Order lifecycle only. placed_at, cancelled_at and totals are trigger-owned.
GRANT UPDATE (status) ON orders TO twiggy_app;

-- ---------------------------------------------------------------- 5. deletes
-- Replace the allergen list on profile edit.
GRANT DELETE ON user_allergens TO twiggy_app;
-- Clear cart lines (single line, or the whole cart).
GRANT DELETE ON cart_items TO twiggy_app;

-- ------------------------------------------------------------- 6. functions
-- assert_dish_allowed(text, text) is called from the cart_items and
-- order_items triggers. It runs with the caller's rights and needs EXECUTE.
REVOKE EXECUTE ON FUNCTION assert_dish_allowed(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION assert_dish_allowed(text, text) TO twiggy_app;

-- SECURITY DEFINER trigger functions: keep EXECUTE away from twiggy_app and
-- PUBLIC. These revokes repeat the ones in migration 001 on purpose.
REVOKE EXECUTE ON FUNCTION orders_before_write() FROM PUBLIC, twiggy_app;
REVOKE EXECUTE ON FUNCTION orders_after_insert() FROM PUBLIC, twiggy_app;
REVOKE EXECUTE ON FUNCTION orders_log_status() FROM PUBLIC, twiggy_app;
REVOKE EXECUTE ON FUNCTION snapshot_order_item_allergens() FROM PUBLIC, twiggy_app;

COMMIT;

/* ============================================================================
 * 7. VERIFICATION (read only, run after COMMIT)
 * Expected result is written above each query.
 * ========================================================================== */

-- 7.1 Session check: must show twiggy_owner and neondb.
SELECT current_user AS run_as_role,
       current_database() AS run_on_database,
       current_setting('neon.branch_name', true) AS branch;

-- 7.2 Table privileges. Expect SELECT on 15 tables; INSERT on 10 tables;
--     DELETE on user_allergens and cart_items only. No TRUNCATE,
--     REFERENCES or TRIGGER rows at all.
SELECT table_name,
       string_agg(DISTINCT privilege_type, ', ' ORDER BY privilege_type) AS privileges
  FROM information_schema.table_privileges
 WHERE grantee = 'twiggy_app'
   AND table_schema = 'public'
 GROUP BY table_name
 ORDER BY table_name;

-- 7.3 Column-level UPDATE. Expect exactly these 7 rows:
--     users.name; user_profiles.diet,city,address,lat,lng,default_budget;
--     mcp_tokens.last_used_at,revoked_at; carts.restaurant_id;
--     cart_items.quantity; confirmations.expires_at; orders.status.
SELECT table_name, column_name
  FROM information_schema.column_privileges
 WHERE grantee = 'twiggy_app'
   AND table_schema = 'public'
   AND privilege_type = 'UPDATE'
 ORDER BY table_name, column_name;

-- 7.4 carts must expose only restaurant_id for UPDATE.
--     Expect one row: restaurant_id. No user_id row.
SELECT column_name
  FROM information_schema.column_privileges
 WHERE grantee = 'twiggy_app'
   AND table_schema = 'public'
   AND table_name = 'carts'
   AND privilege_type = 'UPDATE'
 ORDER BY column_name;

-- 7.5 Schema and database privileges. Expect usage = true, create = false,
--     connect = true, temporary = false.
SELECT n.nspname AS schema_name,
       has_schema_privilege('twiggy_app', n.oid, 'USAGE')  AS app_usage,
       has_schema_privilege('twiggy_app', n.oid, 'CREATE') AS app_create
  FROM pg_namespace n
 WHERE n.nspname = 'public';

SELECT d.datname AS database_name,
       has_database_privilege('twiggy_app', d.oid, 'CONNECT')   AS app_connect,
       has_database_privilege('twiggy_app', d.oid, 'TEMPORARY') AS app_temporary
  FROM pg_database d
 WHERE d.datname = current_database();

-- 7.6 Function privileges. Expect app_execute = true only for
--     assert_dish_allowed, and false for every security_definer = true row.
SELECT p.proname AS function_name,
       pg_get_function_identity_arguments(p.oid) AS arguments,
       p.prosecdef AS security_definer,
       has_function_privilege('twiggy_app', p.oid, 'EXECUTE') AS app_execute
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public'
   AND p.prokind = 'f'
 ORDER BY p.proname;

-- 7.7 Negative checks. Both queries must return 0 rows.
--     Forbidden table privileges:
SELECT table_name, privilege_type
  FROM information_schema.table_privileges
 WHERE grantee = 'twiggy_app'
   AND table_schema = 'public'
   AND privilege_type IN ('TRUNCATE', 'REFERENCES', 'TRIGGER');

--     Writes that the app must not have:
--     no UPDATE/DELETE on order_events, order_item_allergens, order_items,
--     dishes, restaurants, allergens; no DELETE on confirmations or carts;
--     no INSERT on allergens, restaurants, dishes, dish_allergens.
SELECT table_name, privilege_type
  FROM information_schema.table_privileges
 WHERE grantee = 'twiggy_app'
   AND table_schema = 'public'
   AND privilege_type IN ('INSERT', 'UPDATE', 'DELETE')
   AND (table_name IN ('allergens', 'restaurants', 'dishes', 'dish_allergens',
                       'order_events', 'order_item_allergens')
        OR (privilege_type IN ('UPDATE', 'DELETE')
            AND table_name IN ('order_items', 'confirmations', 'carts')));

-- 7.8 Role attributes for reference. Expect rolsuper = false,
--     rolbypassrls = false, rolcreaterole = false, rolcreatedb = false.
SELECT rolname, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolcanlogin
  FROM pg_roles
 WHERE rolname IN ('twiggy_app', 'twiggy_owner')
 ORDER BY rolname;
