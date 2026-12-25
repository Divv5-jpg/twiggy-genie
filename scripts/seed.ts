import fs from "node:fs";
import path from "node:path";
import type { Pool } from "pg";
import { withAdminPool } from "./admin-db";

// Seed data is written with administrative rights (owner role). This script
// reads DATABASE_URL_ADMIN only. It never imports the runtime pool module.

type RestaurantSeed = {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  lat: number;
  lng: number;
  rating: number;
  open_hours: string;
  is_open: boolean;
  price_band: number;
};

type DishSeed = {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
};

const dataDir = path.resolve(process.cwd(), "data/twiggy_genie_v1");

async function main() {
  const restaurants: RestaurantSeed[] = JSON.parse(
    fs.readFileSync(path.join(dataDir, "restaurants.json"), "utf8"),
  );

  const dishes: DishSeed[] = JSON.parse(
    fs.readFileSync(path.join(dataDir, "dishes.json"), "utf8"),
  );

  const restaurantIds = new Set(restaurants.map((r) => r.id));
  const dishIds = new Set(dishes.map((d) => d.id));

  if (restaurantIds.size !== restaurants.length) {
    throw new Error("Duplicate restaurant IDs in dataset");
  }

  if (dishIds.size !== dishes.length) {
    throw new Error("Duplicate dish IDs in dataset");
  }

  const allowedAllergens = new Set([
    "peanut",
    "tree_nut",
    "dairy",
    "gluten",
    "soy",
    "egg",
    "shellfish",
  ]);

  for (const dish of dishes) {
    if (!restaurantIds.has(dish.restaurant_id)) {
      throw new Error(
        `Dish ${dish.id} references unknown restaurant ${dish.restaurant_id}`,
      );
    }

    if (dish.spice_level < 0 || dish.spice_level > 5) {
      throw new Error(`Invalid spice level for dish ${dish.id}`);
    }

    if (dish.jain_friendly && dish.veg_type !== "veg") {
      throw new Error(`Invalid Jain classification for dish ${dish.id}`);
    }

    for (const allergen of dish.allergens ?? []) {
      if (!allowedAllergens.has(allergen)) {
        throw new Error(
          `Unknown allergen "${allergen}" in dish ${dish.id}`,
        );
      }
    }
  }

  // withAdminPool reads DATABASE_URL_ADMIN and always closes the pool.
  await withAdminPool((pool) => seed(pool, restaurants, dishes));
}

async function seed(
  pool: Pool,
  restaurants: RestaurantSeed[],
  dishes: DishSeed[],
) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    console.log(`[seed] Upserting ${restaurants.length} restaurants...`);

    for (const r of restaurants) {
      await client.query(
        `INSERT INTO restaurants
          (id, name, city, cuisine, description, lat, lng,
           rating, open_hours, is_open, price_band)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           city = EXCLUDED.city,
           cuisine = EXCLUDED.cuisine,
           description = EXCLUDED.description,
           lat = EXCLUDED.lat,
           lng = EXCLUDED.lng,
           rating = EXCLUDED.rating,
           open_hours = EXCLUDED.open_hours,
           is_open = EXCLUDED.is_open,
           price_band = EXCLUDED.price_band`,
        [
          r.id, r.name, r.city, r.cuisine, r.description,
          r.lat, r.lng, r.rating, r.open_hours, r.is_open, r.price_band,
        ],
      );
    }

    console.log(`[seed] Upserting ${dishes.length} dishes...`);

    for (const d of dishes) {
      await client.query(
        `INSERT INTO dishes
          (id, restaurant_id, name, veg_type, jain_friendly,
           spice_level, price, prep_minutes, rating)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         ON CONFLICT (id) DO UPDATE SET
           restaurant_id = EXCLUDED.restaurant_id,
           name = EXCLUDED.name,
           veg_type = EXCLUDED.veg_type,
           jain_friendly = EXCLUDED.jain_friendly,
           spice_level = EXCLUDED.spice_level,
           price = EXCLUDED.price,
           prep_minutes = EXCLUDED.prep_minutes,
           rating = EXCLUDED.rating`,
        [
          d.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly,
          d.spice_level, d.price, d.prep_minutes, d.rating,
        ],
      );

      for (const allergen of d.allergens ?? []) {
        await client.query(
          `INSERT INTO dish_allergens (dish_id, allergen_code)
           VALUES ($1, $2)
           ON CONFLICT (dish_id, allergen_code) DO NOTHING`,
          [d.id, allergen],
        );
      }
    }

    await client.query("COMMIT");

    const counts = await client.query(
      `SELECT
         (SELECT COUNT(*) FROM restaurants)::int AS restaurants,
         (SELECT COUNT(*) FROM dishes)::int AS dishes,
         (SELECT COUNT(*) FROM dish_allergens)::int AS dish_allergens`,
    );

    console.log("[seed] Completed successfully:");
    console.log(counts.rows[0]);
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* already rolled back */
    }
    throw error;
  } finally {
    client.release();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error("[seed] Failed:", message);
  process.exitCode = 1;
});
