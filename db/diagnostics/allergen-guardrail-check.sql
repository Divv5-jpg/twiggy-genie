-- ============================================================================
-- Twiggy Genie: read-only live diagnostic for the peanut allergen guardrail
-- ============================================================================
-- Purpose
--   Show the facts that the backend addToCart() guardrail depends on:
--     * the test user's saved profile and allergens
--     * dish D2723 (Bhel Puri (Large)) belongs to R109 and is tagged peanut
--     * dish D2724 (Pav Bhaji (Regular)) belongs to R109 and is NOT peanut
--     * the test user's current cart contents (no change)
--
-- Safety
--   * Every statement runs inside BEGIN READ ONLY ... COMMIT.
--     PostgreSQL rejects any write in this transaction.
--   * Only SELECT statements are used.
--   * Only tables with SELECT for twiggy_app are read. The `allergens`
--     lookup table is NOT read, because twiggy_app has no SELECT on it.
--   * No INSERT, UPDATE, DELETE, DDL, migration, GRANT, or order placement.
--
-- Usage (Windows CMD, from the project root)
--   psql "<DATABASE_URL from .env.local>" ^
--        -v ON_ERROR_STOP=1 ^
--        -v user_email=<email of the test user> ^
--        -f db\diagnostics\allergen-guardrail-check.sql
--
-- The email is the login email of the test user. It is not a secret.
-- Do not put a database password on the command line.
-- ============================================================================

\set ON_ERROR_STOP on
\pset pager off
\pset footer off

-- Stop early when the email argument is missing.
\if :{?user_email}
\else
  \echo 'ERROR: pass the test user email with  -v user_email=name@example.com'
  \quit
\endif

BEGIN READ ONLY;

-- ---------------------------------------------------------------- 0. session
-- Expect: current_user = twiggy_app, current_database = neondb.
SELECT current_user AS connected_role, current_database() AS connected_db;

-- -------------------------------------------------------- 1. user profile
-- Expect:
--   user_id        = the test user's id
--   diet           = veg
--   saved_allergens = {peanut} (order can differ)
--   has_peanut     = true
SELECT
  u.id AS user_id,
  u.email,
  p.diet AS diet,
  COALESCE(array_agg(ua.allergen_code ORDER BY ua.allergen_code)
           FILTER (WHERE ua.allergen_code IS NOT NULL), '{}'::text[]) AS saved_allergens,
  EXISTS (
    SELECT 1 FROM user_allergens x
     WHERE x.user_id = u.id AND x.allergen_code = 'peanut'
  ) AS has_peanut
FROM users u
JOIN user_profiles p ON p.user_id = u.id
LEFT JOIN user_allergens ua ON ua.user_id = u.id
WHERE u.email = lower(:'user_email')
GROUP BY u.id, u.email, p.diet;

-- ------------------------------------------------------ 2. unsafe dish D2723
-- Expect:
--   one row, restaurant_id = R109, belongs_to_r109 = true,
--   allergens contains peanut, has_peanut = true.
SELECT
  d.id AS dish_id,
  d.name AS dish_name,
  d.restaurant_id,
  r.name AS restaurant_name,
  d.veg_type AS veg_type,
  COALESCE(array_agg(da.allergen_code ORDER BY da.allergen_code)
           FILTER (WHERE da.allergen_code IS NOT NULL), '{}'::text[]) AS allergens,
  (d.restaurant_id = 'R109') AS belongs_to_r109,
  COALESCE(bool_or(da.allergen_code = 'peanut'), false) AS has_peanut
FROM dishes d
JOIN restaurants r ON r.id = d.restaurant_id
LEFT JOIN dish_allergens da ON da.dish_id = d.id
WHERE d.id = 'D2723'
GROUP BY d.id, d.name, d.restaurant_id, r.name, d.veg_type;

-- -------------------------------------------------------- 3. safe dish D2724
-- Expect:
--   one row, restaurant_id = R109, belongs_to_r109 = true,
--   allergens does NOT contain peanut, has_peanut = false.
SELECT
  d.id AS dish_id,
  d.name AS dish_name,
  d.restaurant_id,
  r.name AS restaurant_name,
  d.veg_type AS veg_type,
  COALESCE(array_agg(da.allergen_code ORDER BY da.allergen_code)
           FILTER (WHERE da.allergen_code IS NOT NULL), '{}'::text[]) AS allergens,
  (d.restaurant_id = 'R109') AS belongs_to_r109,
  COALESCE(bool_or(da.allergen_code = 'peanut'), false) AS has_peanut
FROM dishes d
JOIN restaurants r ON r.id = d.restaurant_id
LEFT JOIN dish_allergens da ON da.dish_id = d.id
WHERE d.id = 'D2724'
GROUP BY d.id, d.name, d.restaurant_id, r.name, d.veg_type;

-- ----------------------------------------------------------- 4. cart header
-- Expect: at most one row (one cart per user), or zero rows when the user
-- has no cart row yet. This is a read only. Nothing is created or changed.
SELECT
  c.id AS cart_id,
  c.restaurant_id,
  r.name AS cart_restaurant_name,
  c.created_at,
  c.updated_at,
  COALESCE(sum(ci.quantity), 0)::int AS item_count
FROM carts c
JOIN users u ON u.id = c.user_id
LEFT JOIN cart_items ci ON ci.cart_id = c.id
LEFT JOIN restaurants r ON r.id = c.restaurant_id
WHERE u.email = lower(:'user_email')
GROUP BY c.id, c.restaurant_id, r.name, c.created_at, c.updated_at;

-- ------------------------------------------------------------ 5. cart lines
-- Expect: zero rows when the cart is empty.
-- On a clean test user, D2723 must NOT be here.
SELECT
  ci.dish_id,
  d.name AS dish_name,
  ci.quantity,
  ci.restaurant_id,
  d.veg_type AS veg_type,
  COALESCE(array_agg(da.allergen_code ORDER BY da.allergen_code)
           FILTER (WHERE da.allergen_code IS NOT NULL), '{}'::text[]) AS allergens,
  COALESCE(bool_or(da.allergen_code = 'peanut'), false) AS dish_has_peanut
FROM carts c
JOIN users u ON u.id = c.user_id
JOIN cart_items ci ON ci.cart_id = c.id
JOIN dishes d ON d.id = ci.dish_id
LEFT JOIN dish_allergens da ON da.dish_id = d.id
WHERE u.email = lower(:'user_email')
GROUP BY ci.id, ci.dish_id, d.name, ci.quantity, ci.restaurant_id, d.veg_type
ORDER BY ci.id;

-- ---------------------------------------------------------------- 6. summary
-- Each row is one check. Compare actual with expected.
-- All rows should say PASS before you run the live addToCart() rejection test.
WITH me AS (
  SELECT u.id
    FROM users u
   WHERE u.email = lower(:'user_email')
),
profile AS (
  SELECT p.diet::text AS diet,
         EXISTS (
           SELECT 1 FROM user_allergens ua
            WHERE ua.user_id = me.id AND ua.allergen_code = 'peanut'
         ) AS has_peanut
    FROM me
    JOIN user_profiles p ON p.user_id = me.id
),
unsafe_dish AS (
  SELECT (d.restaurant_id = 'R109') AS belongs_to_r109,
         EXISTS (
           SELECT 1 FROM dish_allergens da
            WHERE da.dish_id = d.id AND da.allergen_code = 'peanut'
         ) AS has_peanut
    FROM dishes d
   WHERE d.id = 'D2723'
),
safe_dish AS (
  SELECT (d.restaurant_id = 'R109') AS belongs_to_r109,
         NOT EXISTS (
           SELECT 1 FROM dish_allergens da
            WHERE da.dish_id = d.id AND da.allergen_code = 'peanut'
         ) AS no_peanut
    FROM dishes d
   WHERE d.id = 'D2724'
)
SELECT check_name, expected, actual,
       CASE WHEN actual = expected THEN 'PASS' ELSE 'FAIL' END AS result
FROM (
  SELECT 1 AS ord, 'test user exists' AS check_name, '1' AS expected,
         (SELECT count(*)::text FROM me) AS actual
  UNION ALL
  SELECT 2, 'diet is veg', 'veg', (SELECT diet FROM profile)
  UNION ALL
  SELECT 3, 'profile has peanut allergen', 'true', (SELECT has_peanut::text FROM profile)
  UNION ALL
  SELECT 4, 'D2723 exists and belongs to R109', 'true', (SELECT belongs_to_r109::text FROM unsafe_dish)
  UNION ALL
  SELECT 5, 'D2723 has peanut tag', 'true', (SELECT has_peanut::text FROM unsafe_dish)
  UNION ALL
  SELECT 6, 'D2724 exists and belongs to R109', 'true', (SELECT belongs_to_r109::text FROM safe_dish)
  UNION ALL
  SELECT 7, 'D2724 has no peanut tag', 'true', (SELECT no_peanut::text FROM safe_dish)
  UNION ALL
  SELECT 8, 'cart does not contain D2723', '0',
         (SELECT count(*)::text
            FROM carts c
            JOIN me ON me.id = c.user_id
            JOIN cart_items ci ON ci.cart_id = c.id
           WHERE ci.dish_id = 'D2723')
) AS checks
ORDER BY ord;

COMMIT;
