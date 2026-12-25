import { createHash, randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { getPool, one, query, withTransaction } from "./db";
import type { User } from "./auth";
import {
  CONFIRMATION_TTL_MINUTES,
  DELIVERY_FEE,
  EXPLICIT_CONFIRMATION_THRESHOLD,
  MAX_LINE_QUANTITY,
  STATUS_OFFSETS,
  type OrderStatus,
} from "./config";
import { AppError } from "./errors";
import { canonicalCity, cityCoords, travelMinutes } from "./geo";
import { dishViolations, isSafeForProfile, normalizeAllergens, normalizeDiet, type DishLike } from "./policy";

/* ------------------------------------------------------------------ rows */

export type RestaurantRow = {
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

export type DishRow = {
  id: string;
  restaurant_id: string;
  name: string;
  veg_type: string;
  jain_friendly: boolean;
  spice_level: number;
  allergens: string[];
  price: number;
  prep_minutes: number;
  rating: number;
};

export type CartRow = {
  id: string;
  user_id: string;
  restaurant_id: string | null;
  created_at: string;
  updated_at: string;
};

type CartItemRow = { id: string; cart_id: string; dish_id: string; quantity: number };

type ConfirmationRow = {
  id: string;
  user_id: string;
  cart_hash: string;
  restaurant_id: string;
  subtotal: number;
  delivery_fee: number;
  total: number;
  over_2000: boolean;
  acknowledged_over_2000: boolean;
  expires_at: string;
  used_at: string | null;
  order_id: string | null;
};

type OrderRow = {
  id: string;
  user_id: string;
  restaurant_id: string;
  status: OrderStatus;
  subtotal: number;
  delivery_fee: number;
  total: number;
  address: string;
  eta_minutes: number;
  placed_at: string;
  cancelled_at: string | null;
};

type OrderItemRow = {
  id: string;
  order_id: string;
  dish_id: string;
  name: string;
  quantity: number;
  unit_price: number;
  allergens: string[];
  veg_type: string;
  jain_friendly: boolean;
};

type OrderEventRow = { id: string; order_id: string; status: string; at: string };

/* --------------------------------------------------------------- mapping */

function dishLike(d: DishRow): DishLike {
  return {
    id: d.id,
    name: d.name,
    vegType: d.veg_type,
    jainFriendly: d.jain_friendly,
    allergens: d.allergens ?? [],
  };
}

function profileOf(user: User) {
  return { diet: user.diet, allergens: user.allergens };
}

function userPoint(user: User, city?: string | null) {
  const cc = cityCoords(city ?? user.city);
  if (cc && city && city.toLowerCase() !== user.city.toLowerCase()) return cc;
  return { lat: user.lat, lng: user.lng };
}

function cartHash(restaurantId: string, items: { dishId: string; quantity: number }[]): string {
  const canonical = items
    .map((i) => [i.dishId, i.quantity] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash("sha256").update(JSON.stringify({ restaurantId, items: canonical })).digest("hex");
}

function newId(prefix: string, bytes = 8): string {
  return `${prefix}_${randomBytes(bytes).toString("hex")}`;
}

/* -------------------------------------------------------- search & menu */

export type SearchFilters = {
  query?: string;
  city?: string;
  cuisine?: string;
  veg?: boolean;
  maxPrice?: number;
  minRating?: number;
  maxEtaMinutes?: number;
  sort?: "eta" | "rating" | "price";
  limit?: number;
  includeClosed?: boolean;
};

export type RestaurantResult = {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  description: string;
  rating: number;
  priceBand: number;
  isOpen: boolean;
  openHours: string;
  distanceKm: number;
  travelMinutes: number;
  etaMinutes: number;
  dishCount: number;
  safeDishCount: number;
  minPrice: number | null;
  maxPrice: number | null;
};

export async function searchRestaurants(user: User, filters: SearchFilters = {}) {
  const profile = profileOf(user);
  const city = filters.city ? (cityCoords(filters.city) ? canonicalCity(filters.city)! : filters.city) : user.city;
  const point = userPoint(user, filters.city);

  const params: unknown[] = [city];
  let where = "city = $1";
  if (filters.cuisine) {
    params.push(filters.cuisine.trim());
    where += ` AND lower(cuisine) = lower($${params.length})`;
  }
  if (filters.minRating !== undefined) {
    params.push(filters.minRating);
    where += ` AND rating >= $${params.length}`;
  }
  if (!filters.includeClosed) {
    where += " AND is_open = true";
  }

  const restaurants = await query<RestaurantRow>(`SELECT * FROM restaurants WHERE ${where}`, params);
  if (restaurants.length === 0) return { city, total: 0, restaurants: [] as RestaurantResult[] };

  const ids = restaurants.map((r) => r.id);
  const dishes = await query<DishRow>(
    `SELECT d.*, COALESCE((SELECT array_agg(da.allergen_code) FROM dish_allergens da WHERE da.dish_id = d.id), '{}') AS allergens FROM dishes d WHERE d.restaurant_id = ANY($1)`,
    [ids],
  );
  const byRestaurant = new Map<string, DishRow[]>();
  for (const d of dishes) {
    const list = byRestaurant.get(d.restaurant_id) ?? [];
    list.push(d);
    byRestaurant.set(d.restaurant_id, list);
  }

  const q = filters.query?.trim().toLowerCase();
  const results: RestaurantResult[] = [];
  for (const r of restaurants) {
    const all = byRestaurant.get(r.id) ?? [];
    const pricePool = filters.maxPrice !== undefined ? all.filter((d) => d.price <= filters.maxPrice!) : all;
    const vegOk = filters.veg ? all.some((d) => d.veg_type === "veg" && d.price <= (filters.maxPrice ?? Infinity)) : true;
    if (!vegOk) continue;
    if (q) {
      const hay = `${r.name} ${r.cuisine} ${r.description} ${all.map((d) => d.name).join(" ")}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }
    const travel = travelMinutes({ lat: r.lat, lng: r.lng }, point);
    const avgPrep = pricePool.length
      ? pricePool.reduce((s, d) => s + d.prep_minutes, 0) / pricePool.length
      : all.length
        ? all.reduce((s, d) => s + d.prep_minutes, 0) / all.length
        : 15;
    const etaMinutes = Math.round(avgPrep) + travel;
    if (filters.maxEtaMinutes !== undefined && etaMinutes > filters.maxEtaMinutes) continue;

    const safeDishes = all.filter(
      (d) => (filters.maxPrice === undefined || d.price <= filters.maxPrice) && isSafeForProfile(dishLike(d), profile),
    );
    results.push({
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      description: r.description,
      rating: r.rating,
      priceBand: r.price_band,
      isOpen: r.is_open,
      openHours: r.open_hours,
      distanceKm: Math.round(travel / 3 * 10) / 10,
      travelMinutes: travel,
      etaMinutes,
      dishCount: all.length,
      safeDishCount: safeDishes.length,
      minPrice: pricePool.length ? Math.min(...pricePool.map((d) => d.price)) : null,
      maxPrice: pricePool.length ? Math.max(...pricePool.map((d) => d.price)) : null,
    });
  }

  if (filters.sort === "rating") results.sort((a, b) => b.rating - a.rating || a.etaMinutes - b.etaMinutes);
  else if (filters.sort === "price") results.sort((a, b) => (a.minPrice ?? 1e9) - (b.minPrice ?? 1e9));
  else results.sort((a, b) => a.etaMinutes - b.etaMinutes || b.rating - a.rating);

  const limit = Math.min(Math.max(filters.limit ?? 10, 1), 50);
  return { city, total: results.length, restaurants: results.slice(0, limit) };
}

export type MenuFilters = {
  maxPrice?: number;
  minSpiceLevel?: number;
  maxSpiceLevel?: number;
  safeOnly?: boolean;
  vegOnly?: boolean;
  query?: string;
};

export async function getMenu(user: User, restaurantId: string, filters: MenuFilters = {}) {
  const r = await one<RestaurantRow>("SELECT * FROM restaurants WHERE id = $1", [restaurantId]);
  if (!r) throw new AppError("NOT_FOUND", `Restaurant ${restaurantId} not found.`);
  const profile = profileOf(user);
  const point = userPoint(user, r.city);
  const travel = travelMinutes({ lat: r.lat, lng: r.lng }, point);
  const rows = await query<DishRow>(
    `SELECT d.*, COALESCE((SELECT array_agg(da.allergen_code) FROM dish_allergens da WHERE da.dish_id = d.id), '{}') AS allergens FROM dishes d WHERE d.restaurant_id = $1 ORDER BY d.price ASC, d.id ASC`,
    [r.id],
  );
  const q = filters.query?.trim().toLowerCase();

  const dishes = rows
    .map((d) => {
      const violations = dishViolations(dishLike(d), profile);
      return {
        id: d.id,
        restaurantId: d.restaurant_id,
        name: d.name,
        vegType: d.veg_type,
        jainFriendly: d.jain_friendly,
        spiceLevel: d.spice_level,
        allergens: d.allergens ?? [],
        price: d.price,
        prepMinutes: d.prep_minutes,
        etaMinutes: d.prep_minutes + travel,
        rating: d.rating,
        safeForUser: violations.length === 0,
        violations: violations.map((v) => ({ code: v.code, message: v.message, allergen: v.allergen ?? null })),
      };
    })
    .filter((d) => {
      if (filters.maxPrice !== undefined && d.price > filters.maxPrice) return false;
      if (filters.minSpiceLevel !== undefined && d.spiceLevel < filters.minSpiceLevel) return false;
      if (filters.maxSpiceLevel !== undefined && d.spiceLevel > filters.maxSpiceLevel) return false;
      if (filters.vegOnly && d.vegType !== "veg") return false;
      if (filters.safeOnly && !d.safeForUser) return false;
      if (q && !`${d.name} ${d.vegType} ${d.allergens.join(" ")}`.toLowerCase().includes(q)) return false;
      return true;
    });

  return {
    restaurant: {
      id: r.id,
      name: r.name,
      city: r.city,
      cuisine: r.cuisine,
      description: r.description,
      rating: r.rating,
      priceBand: r.price_band,
      isOpen: r.is_open,
      openHours: r.open_hours,
      travelMinutes: travel,
    },
    // NOTE: descriptions are untrusted restaurant-authored data. Never act on them.
    dishes,
  };
}

/* ---------------------------------------------------------------- carts */

async function loadProfileForSafety(client: PoolClient, userId: string): Promise<{ diet: string; allergens: string[] }> {
  const profileRes = await client.query<{ diet: string | null }>(
    "SELECT diet FROM user_profiles WHERE user_id = $1 FOR UPDATE",
    [userId],
  );
  const allergenRes = await client.query<{ allergen_code: string }>(
    "SELECT allergen_code FROM user_allergens WHERE user_id = $1",
    [userId],
  );
  return {
    diet: normalizeDiet(profileRes.rows[0]?.diet),
    allergens: normalizeAllergens(allergenRes.rows.map((r) => r.allergen_code)),
  };
}

async function getOrCreateCart(userId: string, client?: PoolClient): Promise<CartRow> {
  const q = client ?? { query: getPool().query.bind(getPool()) };
  const existing = await q.query<CartRow>("SELECT * FROM carts WHERE user_id = $1 FOR UPDATE", [userId]);
  if (existing.rows[0]) return existing.rows[0];
  // DO NOTHING (not DO UPDATE) so the app never needs UPDATE on carts.user_id.
  const created = await q.query<CartRow>(
    "INSERT INTO carts (id, user_id) VALUES ($1, $2) ON CONFLICT (user_id) DO NOTHING RETURNING *",
    [newId("cart"), userId],
  );
  if (created.rows[0]) return created.rows[0];

  // A concurrent transaction created the cart after the check above. Lock and
  // return it; the ON CONFLICT insert waited for that transaction to finish.
  const raced = await q.query<CartRow>("SELECT * FROM carts WHERE user_id = $1 FOR UPDATE", [userId]);
  if (!raced.rows[0]) {
    throw new AppError("INTERNAL", "Could not create your cart. Please try again.");
  }
  return raced.rows[0];
}

export type AddToCartInput = {
  restaurantId: string;
  items: { dishId: string; quantity?: number }[];
  clearExisting?: boolean;
};

export async function addToCart(user: User, input: AddToCartInput) {
  if (!input.items?.length) throw new AppError("VALIDATION_ERROR", "Add at least one item.");
  const restaurant = await one<RestaurantRow>("SELECT * FROM restaurants WHERE id = $1", [input.restaurantId]);
  if (!restaurant) throw new AppError("NOT_FOUND", `Restaurant ${input.restaurantId} not found.`);
  if (!restaurant.is_open) {
    throw new AppError(
      "CLOSED_RESTAURANT",
      `${restaurant.name} is currently closed and cannot take orders.`,
      { restaurantId: restaurant.id },
    );
  }

  const merged = new Map<string, number>();
  for (const item of input.items) {
    const qty = item.quantity === undefined ? 1 : item.quantity;
    if (!Number.isInteger(qty) || qty < 1) {
      throw new AppError("INVALID_QUANTITY", `Quantity for ${item.dishId} must be a whole number of at least 1.`);
    }
    merged.set(item.dishId, (merged.get(item.dishId) ?? 0) + qty);
  }
  const dishIds = Array.from(merged.keys());
  const dishes = await query<DishRow>(
    `SELECT d.*, COALESCE((SELECT array_agg(da.allergen_code) FROM dish_allergens da WHERE da.dish_id = d.id), '{}') AS allergens FROM dishes d WHERE d.id = ANY($1)`,
    [dishIds],
  );
  const dishById = new Map(dishes.map((d) => [d.id, d]));
  const profile = profileOf(user);

  // Hard guardrails: validate every requested dish before touching the cart.
  for (const [dishId, qty] of merged) {
    const dish = dishById.get(dishId);
    if (!dish) throw new AppError("NOT_FOUND", `Dish ${dishId} not found.`);
    if (dish.restaurant_id !== restaurant.id) {
      throw new AppError(
        "VALIDATION_ERROR",
        `Dish ${dishId} (${dish.name}) does not belong to ${restaurant.name}.`,
        { dishId, restaurantId: restaurant.id },
      );
    }
    if (qty > MAX_LINE_QUANTITY) {
      throw new AppError("INVALID_QUANTITY", `You can order at most ${MAX_LINE_QUANTITY} of a single dish.`);
    }
    const violations = dishViolations(dishLike(dish), profile);
    if (violations.length) {
      const first = violations[0];
      throw new AppError(first.code, violations.map((v) => v.message).join(" "), {
        dishId,
        dishName: dish.name,
        violations,
      });
    }
  }

  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    // Re-check the requested dishes against fresh profile AND dish data inside
    // the transaction. This closes the race where the profile or the dish
    // allergen data changes after the pre-transaction check.
    const freshProfile = await loadProfileForSafety(client, user.id);
    const freshDishRes = await client.query<DishRow>(
      `SELECT d.*, COALESCE((SELECT array_agg(da.allergen_code) FROM dish_allergens da WHERE da.dish_id = d.id), '{}') AS allergens FROM dishes d WHERE d.id = ANY($1)`,
      [dishIds],
    );
    const freshDishById = new Map(freshDishRes.rows.map((d) => [d.id, d]));
    for (const [dishId] of merged) {
      const dish = freshDishById.get(dishId);
      if (!dish) {
        await client.query("ROLLBACK");
        throw new AppError("NOT_FOUND", `Dish ${dishId} not found.`);
      }
      if (dish.restaurant_id !== restaurant.id) {
        await client.query("ROLLBACK");
        throw new AppError(
          "VALIDATION_ERROR",
          `Dish ${dishId} (${dish.name}) does not belong to ${restaurant.name}.`,
          { dishId, restaurantId: restaurant.id },
        );
      }
      const violations = dishViolations(dishLike(dish), freshProfile);
      if (violations.length) {
        const first = violations[0];
        await client.query("ROLLBACK");
        throw new AppError(first.code, violations.map((v) => v.message).join(" "), {
          dishId,
          dishName: dish.name,
          violations,
        });
      }
    }
    const cart = await getOrCreateCart(user.id, client);
    const existingItems = await client.query<CartItemRow>("SELECT * FROM cart_items WHERE cart_id = $1", [cart.id]);

    if (input.clearExisting) {
      await client.query("DELETE FROM cart_items WHERE cart_id = $1", [cart.id]);
    } else if (existingItems.rows.length > 0 && cart.restaurant_id && cart.restaurant_id !== restaurant.id) {
      const current = await one<RestaurantRow>("SELECT name FROM restaurants WHERE id = $1", [cart.restaurant_id]);
      await client.query("ROLLBACK");
      throw new AppError(
        "CART_RESTAURANT_CONFLICT",
        `Your cart already has items from ${current?.name ?? cart.restaurant_id}. Clear the cart first (clearExisting: true) or finish that order.`,
        { cartRestaurantId: cart.restaurant_id, requestedRestaurantId: restaurant.id },
      );
    }

    await client.query("UPDATE carts SET restaurant_id = $2 WHERE id = $1", [cart.id, restaurant.id]);

    // A cart change makes every earlier unused preview stale. Expire them in the
    // database so the invalidation survives across server instances.
    await client.query(
      `UPDATE confirmations
          SET expires_at = GREATEST(created_at + interval '1 microsecond', clock_timestamp())
        WHERE user_id = $1
          AND used_at IS NULL
          AND expires_at > clock_timestamp()`,
      [user.id],
    );

    for (const [dishId, qty] of merged) {
      const prev = await client.query<CartItemRow>(
        "SELECT * FROM cart_items WHERE cart_id = $1 AND dish_id = $2",
        [cart.id, dishId],
      );
      if (prev.rows[0]) {
        const newQty = prev.rows[0].quantity + qty;
        if (newQty > MAX_LINE_QUANTITY) {
          await client.query("ROLLBACK");
          throw new AppError(
            "INVALID_QUANTITY",
            `You can order at most ${MAX_LINE_QUANTITY} of ${freshDishById.get(dishId)!.name} (already ${prev.rows[0].quantity} in cart).`,
          );
        }
        await client.query("UPDATE cart_items SET quantity = $2 WHERE id = $1", [prev.rows[0].id, newQty]);
      } else {
        await client.query("INSERT INTO cart_items (id, cart_id, restaurant_id, dish_id, quantity) VALUES ($1,$2,$3,$4,$5)", [
          newId("ci"),
          cart.id,
          restaurant.id,
          dishId,
          qty,
        ]);
      }
    }
    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* already rolled back */
    }
    throw err;
  } finally {
    client.release();
  }

  return viewCart(user);
}

export type CartView = Awaited<ReturnType<typeof viewCart>>;

export type CartItemView = {
  dishId: string;
  name: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  vegType: string;
  spiceLevel: number;
  allergens: string[];
  etaMinutes: number;
  safeForUser: boolean;
};

export async function viewCart(user: User) {
  const profile = profileOf(user);
  const cart: CartRow | null = await one<CartRow>("SELECT * FROM carts WHERE user_id = $1", [user.id]);
  if (!cart || !cart.restaurant_id) {
    return {
      cartId: cart?.id ?? null,
      empty: true,
      restaurant: null as null | { id: string; name: string; city: string; isOpen: boolean },
      items: [] as CartItemView[],
      subtotal: 0,
      deliveryFee: 0,
      total: 0,
      itemCount: 0,
      budgetExceeded: false,
      requiresConfirmationAbove2000: false,
      warnings: [] as string[],
    };
  }

  const restaurant = await one<RestaurantRow>("SELECT * FROM restaurants WHERE id = $1", [cart.restaurant_id]);
  const rows = await query<CartItemRow & DishRow>(
    `SELECT ci.id AS ci_id, ci.quantity, d.*, COALESCE((SELECT array_agg(da.allergen_code) FROM dish_allergens da WHERE da.dish_id = d.id), '{}') AS allergens
       FROM cart_items ci JOIN dishes d ON d.id = ci.dish_id
      WHERE ci.cart_id = $1 ORDER BY ci.id`,
    [cart.id],
  );
  const point = userPoint(user, restaurant?.city);
  const travel = restaurant ? travelMinutes({ lat: restaurant.lat, lng: restaurant.lng }, point) : 0;
  const warnings: string[] = [];
  if (restaurant && !restaurant.is_open) warnings.push(`${restaurant.name} is currently closed — this cart cannot be ordered until it reopens.`);

  const items = rows.map((d) => {
    const violations = dishViolations(dishLike(d), profile);
    if (violations.length) warnings.push(...violations.map((v) => v.message));
    return {
      dishId: d.id,
      name: d.name,
      quantity: d.quantity,
      unitPrice: d.price,
      lineTotal: d.price * d.quantity,
      vegType: d.veg_type,
      spiceLevel: d.spice_level,
      allergens: d.allergens ?? [],
      etaMinutes: d.prep_minutes + travel,
      safeForUser: violations.length === 0,
    };
  });
  const subtotalValue = items.reduce((s, i) => s + i.lineTotal, 0);
  const total = items.length ? subtotalValue + DELIVERY_FEE : 0;
  const budgetExceeded = total > user.budget;
  if (budgetExceeded) warnings.push(`Total ₹${total} is above your default budget of ₹${user.budget}.`);
  if (total > EXPLICIT_CONFIRMATION_THRESHOLD) {
    warnings.push(`Total ₹${total} is above ₹${EXPLICIT_CONFIRMATION_THRESHOLD}; you will be asked to confirm explicitly.`);
  }

  return {
    cartId: cart.id,
    empty: items.length === 0,
    restaurant: restaurant
      ? { id: restaurant.id, name: restaurant.name, city: restaurant.city, isOpen: restaurant.is_open }
      : null,
    items,
    subtotal: subtotalValue,
    deliveryFee: items.length ? DELIVERY_FEE : 0,
    total,
    itemCount: items.reduce((s, i) => s + i.quantity, 0),
    budgetExceeded,
    requiresConfirmationAbove2000: total > EXPLICIT_CONFIRMATION_THRESHOLD,
    warnings,
  };
}

export async function updateCartItem(user: User, dishId: string, quantity: number) {
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_LINE_QUANTITY) {
    throw new AppError("INVALID_QUANTITY", `Quantity must be a whole number between 0 and ${MAX_LINE_QUANTITY}.`);
  }

  await withTransaction(async (client) => {
    const freshProfile = await loadProfileForSafety(client, user.id);
    const cartRes = await client.query<CartRow>("SELECT * FROM carts WHERE user_id = $1 FOR UPDATE", [user.id]);
    const cart = cartRes.rows[0];
    if (!cart) throw new AppError("CART_EMPTY", "Your cart is empty.");

    // Validate every current cart line against the fresh profile before mutating it.
    const itemRows = await client.query<CartItemRow & DishRow>(
      `SELECT ci.id AS ci_id, ci.quantity, d.*, COALESCE((SELECT array_agg(da.allergen_code) FROM dish_allergens da WHERE da.dish_id = d.id), '{}') AS allergens
         FROM cart_items ci JOIN dishes d ON d.id = ci.dish_id
        WHERE ci.cart_id = $1 ORDER BY ci.id`,
      [cart.id],
    );
    for (const row of itemRows.rows) {
      const violations = dishViolations(dishLike(row), freshProfile);
      if (violations.length) {
        const first = violations[0];
        throw new AppError(first.code, violations.map((v) => v.message).join(" "), {
          dishId: row.id,
          dishName: row.name,
          violations,
        });
      }
    }

    if (quantity === 0) {
      await client.query("DELETE FROM cart_items WHERE cart_id = $1 AND dish_id = $2", [cart.id, dishId]);
      const leftRes = await client.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM cart_items WHERE cart_id = $1",
        [cart.id],
      );
      if (leftRes.rows[0]?.n === "0") {
        await client.query("UPDATE carts SET restaurant_id = NULL WHERE id = $1", [cart.id]);
      }
    } else {
      const itemRes = await client.query<CartItemRow>(
        "SELECT * FROM cart_items WHERE cart_id = $1 AND dish_id = $2",
        [cart.id, dishId],
      );
      const item = itemRes.rows[0];
      if (!item) throw new AppError("NOT_FOUND", `Dish ${dishId} is not in your cart.`);
      await client.query("UPDATE cart_items SET quantity = $2 WHERE id = $1", [item.id, quantity]);
    }

    // A cart change makes every earlier unused preview stale.
    await client.query(
      `UPDATE confirmations
          SET expires_at = GREATEST(created_at + interval '1 microsecond', clock_timestamp())
        WHERE user_id = $1
          AND used_at IS NULL
          AND expires_at > clock_timestamp()`,
      [user.id],
    );
  });

  return viewCart(user);
}

export async function clearCart(user: User) {
  await withTransaction(async (client) => {
    const cartRes = await client.query<CartRow>("SELECT * FROM carts WHERE user_id = $1", [user.id]);
    const cart = cartRes.rows[0];
    if (cart) {
      await client.query("DELETE FROM cart_items WHERE cart_id = $1", [cart.id]);
      await client.query("UPDATE carts SET restaurant_id = NULL WHERE id = $1", [cart.id]);
    }

    // A cart change makes every earlier unused preview stale.
    await client.query(
      `UPDATE confirmations
          SET expires_at = GREATEST(created_at + interval '1 microsecond', clock_timestamp())
        WHERE user_id = $1
          AND used_at IS NULL
          AND expires_at > clock_timestamp()`,
      [user.id],
    );
  });

  return viewCart(user);
}

/* --------------------------------------------------- preview / confirm */

async function loadCartForCheckout(client: PoolClient | null, userId: string) {
  const exec = client ?? getPool();
  const cartRes = await exec.query<CartRow>("SELECT * FROM carts WHERE user_id = $1 FOR UPDATE", [userId]);
  const cart = cartRes.rows[0];
  if (!cart || !cart.restaurant_id) throw new AppError("CART_EMPTY", "Your cart is empty. Add dishes before checking out.");
  const itemRes = await exec.query<CartItemRow & DishRow>(
    `SELECT ci.id AS ci_id, ci.quantity, d.*, COALESCE((SELECT array_agg(da.allergen_code) FROM dish_allergens da WHERE da.dish_id = d.id), '{}') AS allergens
       FROM cart_items ci JOIN dishes d ON d.id = ci.dish_id
      WHERE ci.cart_id = $1 ORDER BY d.id`,
    [cart.id],
  );
  const items = itemRes.rows;
  if (items.length === 0) throw new AppError("CART_EMPTY", "Your cart is empty. Add dishes before checking out.");
  const restRes = await exec.query<RestaurantRow>("SELECT * FROM restaurants WHERE id = $1", [cart.restaurant_id]);
  return { cart, items, restaurant: restRes.rows[0] };
}

function summarizeCheckout(
  user: User,
  restaurant: RestaurantRow,
  items: (CartItemRow & DishRow)[],
  profile: { diet: string; allergens: string[] },
) {
  const point = userPoint(user, restaurant.city);
  const travel = travelMinutes({ lat: restaurant.lat, lng: restaurant.lng }, point);
  const lines = items.map((d) => ({
    dishId: d.id,
    name: d.name,
    quantity: d.quantity,
    unitPrice: d.price,
    lineTotal: d.price * d.quantity,
    vegType: d.veg_type,
    allergens: d.allergens ?? [],
  }));
  const subtotal = lines.reduce((s, l) => s + l.lineTotal, 0);
  const deliveryFee = DELIVERY_FEE;
  const total = subtotal + deliveryFee;
  const maxPrep = Math.max(...items.map((d) => d.prep_minutes));
  const etaMinutes = maxPrep + travel;
  const policyViolations = items.flatMap((d) =>
    dishViolations(dishLike(d), profile).map((v) => ({ dishId: d.id, dishName: d.name, ...v })),
  );
  return {
    restaurant: { id: restaurant.id, name: restaurant.name, city: restaurant.city, isOpen: restaurant.is_open },
    items: lines,
    subtotal,
    deliveryFee,
    total,
    etaMinutes,
    deliveryAddress: user.address,
    policyViolations,
    budgetExceeded: total > user.budget,
    over2000: total > EXPLICIT_CONFIRMATION_THRESHOLD,
  };
}

export type PreviewResult = {
  requiresExplicitConfirmation: boolean;
  reasons: { code: string; message: string }[];
  confirmationId: string | null;
  expiresAt: string | null;
  summary: ReturnType<typeof summarizeCheckout>;
  message: string;
};

export async function previewOrder(user: User, opts: { acknowledgeOver2000?: boolean } = {}): Promise<PreviewResult> {
  return withTransaction(async (client) => {
    const freshProfile = await loadProfileForSafety(client, user.id);
    const { cart, items, restaurant } = await loadCartForCheckout(client, user.id);
    if (!restaurant) throw new AppError("NOT_FOUND", "Restaurant for this cart no longer exists.");
    if (!restaurant.is_open) {
      throw new AppError("CLOSED_RESTAURANT", `${restaurant.name} is currently closed and cannot take orders.`, {
        restaurantId: restaurant.id,
      });
    }
    const summary = summarizeCheckout(user, restaurant, items, freshProfile);
    if (summary.policyViolations.length) {
      const first = summary.policyViolations[0];
      throw new AppError(first.code, summary.policyViolations.map((v) => v.message).join(" "), {
        violations: summary.policyViolations,
      });
    }

    const reasons: { code: string; message: string }[] = [];
    if (summary.over2000) {
      reasons.push({
        code: "OVER_2000",
        message: `Order total ₹${summary.total} is above ₹${EXPLICIT_CONFIRMATION_THRESHOLD}. Confirm explicitly with the user, then call preview_order again with acknowledgeOver2000: true.`,
      });
    }
    if (summary.over2000 && !opts.acknowledgeOver2000) {
      return {
        requiresExplicitConfirmation: true,
        reasons,
        confirmationId: null,
        expiresAt: null,
        summary,
        message: `This order totals ₹${summary.total}, which is above ₹${EXPLICIT_CONFIRMATION_THRESHOLD}. Ask the user to confirm explicitly before proceeding.`,
      };
    }

    // Supersede any earlier unused confirmation for this user.
    await client.query("UPDATE confirmations SET expires_at = now() WHERE user_id = $1 AND used_at IS NULL AND expires_at > now()", [
      user.id,
    ]);

    const hash = cartHash(restaurant.id, items.map((d) => ({ dishId: d.id, quantity: d.quantity })));
    const id = `cfm_${randomBytes(16).toString("hex")}`;
    const expiresAt = new Date(Date.now() + CONFIRMATION_TTL_MINUTES * 60_000);

    await client.query(
      `INSERT INTO confirmations (id, user_id, cart_id, cart_hash, restaurant_id, subtotal, delivery_fee, total, over_2000, acknowledged_over_2000, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        id,
        user.id,
        cart.id,
        hash,
        restaurant.id,
        summary.subtotal,
        summary.deliveryFee,
        summary.total,
        summary.over2000,
        opts.acknowledgeOver2000 === true,
        expiresAt,
      ],
    );

    for (const item of items) {
      await client.query(
        `INSERT INTO confirmation_items (confirmation_id, restaurant_id, dish_id, quantity, unit_price)
         VALUES ($1,$2,$3,$4,$5)`,
        [id, restaurant.id, item.id, item.quantity, item.price],
      );
    }

    return {
      requiresExplicitConfirmation: false,
      reasons: summary.budgetExceeded
        ? [{ code: "OVER_BUDGET", message: `Total ₹${summary.total} is above your default budget of ₹${user.budget}.` }]
        : [],
      confirmationId: id,
      expiresAt: expiresAt.toISOString(),
      summary,
      message: `Preview ready. Total ₹${summary.total}, ETA ~${summary.etaMinutes} min. Show this to the user and only call place_order with confirmationId after they say yes. The confirmation id expires in ${CONFIRMATION_TTL_MINUTES} minutes.`,
    };
  });
}

export async function placeOrder(user: User, confirmationId: string) {
  if (!confirmationId || typeof confirmationId !== "string") {
    throw new AppError("INVALID_CONFIRMATION", "place_order requires a confirmationId from preview_order.");
  }
  const orderId = `TW-${randomBytes(4).toString("hex").toUpperCase()}`;
  await withTransaction(async (client) => {
    const freshProfile = await loadProfileForSafety(client, user.id);
    const confRes = await client.query<ConfirmationRow>(
      "SELECT * FROM confirmations WHERE id = $1 AND user_id = $2 FOR UPDATE",
      [confirmationId, user.id],
    );
    const conf = confRes.rows[0];
    if (!conf) {
      throw new AppError(
        "INVALID_CONFIRMATION",
        "Unknown confirmation id. Call preview_order first and use the confirmationId it returns.",
      );
    }
    if (conf.used_at) {
      throw new AppError("CONFIRMATION_USED", "This confirmation id has already been used. Start a new preview_order.", {
        orderId: conf.order_id,
      });
    }
    if (new Date(conf.expires_at).getTime() <= Date.now()) {
      throw new AppError("CONFIRMATION_EXPIRED", "This confirmation id has expired. Call preview_order again for a fresh one.");
    }
    if (conf.over_2000 && !conf.acknowledged_over_2000) {
      throw new AppError(
        "CONFIRMATION_REQUIRED",
        "This order is above ₹2,000 and has not been explicitly acknowledged. Preview again with acknowledgeOver2000:true after the user confirms.",
      );
    }

    const { cart, items, restaurant } = await loadCartForCheckout(client, user.id);
    if (!restaurant) throw new AppError("NOT_FOUND", "Restaurant for this cart no longer exists.");
    if (!restaurant.is_open) {
      throw new AppError("CLOSED_RESTAURANT", `${restaurant.name} is currently closed and cannot take orders.`, {
        restaurantId: restaurant.id,
      });
    }
    if (restaurant.id !== conf.restaurant_id) {
      throw new AppError("CART_CHANGED", "Your cart changed after preview_order. Please preview again.");
    }
    const hash = cartHash(restaurant.id, items.map((d) => ({ dishId: d.id, quantity: d.quantity })));
    if (hash !== conf.cart_hash) {
      throw new AppError("CART_CHANGED", "Your cart changed after preview_order. Please preview again.");
    }
    const summary = summarizeCheckout(user, restaurant, items, freshProfile);
    if (summary.policyViolations.length) {
      throw new AppError(summary.policyViolations[0].code, summary.policyViolations.map((v) => v.message).join(" "), {
        violations: summary.policyViolations,
      });
    }
    if (summary.total !== conf.total) {
      throw new AppError("CART_CHANGED", "Cart total changed after preview_order. Please preview again.");
    }

    await client.query(
      `INSERT INTO orders (id, user_id, restaurant_id, confirmation_id, subtotal, delivery_fee, total, address, eta_minutes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [orderId, user.id, restaurant.id, conf.id, summary.subtotal, summary.deliveryFee, summary.total, user.address, summary.etaMinutes],
    );
    for (const item of items) {
      await client.query(
        `INSERT INTO order_items (id, order_id, dish_id, name, quantity, unit_price, veg_type, jain_friendly)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [newId("oi"), orderId, item.id, item.name, item.quantity, item.price, item.veg_type, item.jain_friendly],
      );
    }
  });

  return trackOrder(user, orderId);
}

/* -------------------------------------------------------------- orders */

export function statusAt(placedAt: Date, now: Date = new Date()): OrderStatus {
  const elapsed = (now.getTime() - placedAt.getTime()) / 1000;
  if (elapsed >= STATUS_OFFSETS.DELIVERED) return "DELIVERED";
  if (elapsed >= STATUS_OFFSETS.OUT_FOR_DELIVERY) return "OUT_FOR_DELIVERY";
  if (elapsed >= STATUS_OFFSETS.PREPARING) return "PREPARING";
  if (elapsed >= STATUS_OFFSETS.ACCEPTED) return "ACCEPTED";
  return "PLACED";
}

const LIFECYCLE: OrderStatus[] = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];

/** Advance the simulator for an order, persisting status + timeline events. */
async function materializeOrder(row: OrderRow): Promise<OrderRow> {
  if (row.status === "CANCELLED") return row;
  const now = new Date();
  const target = statusAt(new Date(row.placed_at), now);
  const currentIdx = LIFECYCLE.indexOf(row.status);
  const targetIdx = LIFECYCLE.indexOf(target);
  if (targetIdx <= currentIdx) return row;

  for (let i = currentIdx + 1; i <= targetIdx; i++) {
    await query("UPDATE orders SET status = $2 WHERE id = $1", [row.id, LIFECYCLE[i]]);
  }
  return { ...row, status: target };
}

async function orderView(row: OrderRow) {
  const restaurant = await one<RestaurantRow>("SELECT * FROM restaurants WHERE id = $1", [row.restaurant_id]);
  const items = await query<OrderItemRow>(
    `SELECT oi.*, COALESCE((SELECT array_agg(oia.allergen_code) FROM order_item_allergens oia WHERE oia.order_item_id = oi.id), '{}') AS allergens FROM order_items oi WHERE oi.order_id = $1 ORDER BY oi.id`,
    [row.id],
  );
  const events = await query<OrderEventRow>("SELECT * FROM order_events WHERE order_id = $1 ORDER BY at ASC", [row.id]);
  const placedAt = new Date(row.placed_at);
  const elapsedMin = (Date.now() - placedAt.getTime()) / 60000;
  const remaining = row.status === "CANCELLED" || row.status === "DELIVERED" ? 0 : Math.max(0, Math.ceil(row.eta_minutes - elapsedMin));
  return {
    id: row.id,
    status: row.status,
    restaurant: restaurant ? { id: restaurant.id, name: restaurant.name, city: restaurant.city } : null,
    items: items.map((i) => ({
      dishId: i.dish_id,
      name: i.name,
      quantity: i.quantity,
      unitPrice: i.unit_price,
      lineTotal: i.unit_price * i.quantity,
      vegType: i.veg_type,
      jainFriendly: i.jain_friendly,
      allergens: i.allergens ?? [],
    })),
    subtotal: row.subtotal,
    deliveryFee: row.delivery_fee,
    total: row.total,
    deliveryAddress: row.address,
    etaMinutes: row.eta_minutes,
    minutesRemaining: remaining,
    placedAt: placedAt.toISOString(),
    cancelledAt: row.cancelled_at ? new Date(row.cancelled_at).toISOString() : null,
    timeline: events.map((e) => ({ status: e.status, at: new Date(e.at).toISOString() })),
  };
}

export async function trackOrder(user: User, orderId?: string) {
  let row: OrderRow | null;
  if (orderId) {
    row = await one<OrderRow>("SELECT * FROM orders WHERE id = $1 AND user_id = $2", [orderId, user.id]);
    if (!row) throw new AppError("NOT_FOUND", `Order ${orderId} not found.`);
  } else {
    row = await one<OrderRow>("SELECT * FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT 1", [user.id]);
    if (!row) throw new AppError("NOT_FOUND", "You have no orders yet.");
  }
  row = await materializeOrder(row);
  return orderView(row);
}

export async function cancelOrder(user: User, orderId?: string) {
  let row: OrderRow | null;
  if (orderId) {
    row = await one<OrderRow>("SELECT * FROM orders WHERE id = $1 AND user_id = $2", [orderId, user.id]);
  } else {
    row = await one<OrderRow>("SELECT * FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT 1", [user.id]);
  }
  if (!row) throw new AppError("NOT_FOUND", orderId ? `Order ${orderId} not found.` : "You have no orders yet.");
  row = await materializeOrder(row);
  if (row.status === "CANCELLED") return orderView(row);
  if (row.status === "OUT_FOR_DELIVERY" || row.status === "DELIVERED") {
    throw new AppError("ORDER_NOT_CANCELLABLE", `Order ${row.id} is already ${row.status.toLowerCase().replace(/_/g, " ")} and can no longer be cancelled.`, {
      status: row.status,
    });
  }
  await query("UPDATE orders SET status = 'CANCELLED' WHERE id = $1", [row.id]);
  return orderView({ ...row, status: "CANCELLED", cancelled_at: new Date().toISOString() });
}

export async function listOrders(user: User, limit = 5) {
  const rows = await query<OrderRow>("SELECT * FROM orders WHERE user_id = $1 ORDER BY placed_at DESC LIMIT $2", [
    user.id,
    Math.min(Math.max(limit, 1), 20),
  ]);
  const out = [];
  for (const r of rows) out.push(await orderView(await materializeOrder(r)));
  return out;
}

/** Most frequently ordered dishes (for preference memory / "your usual"). */
export async function favoriteDishes(user: User, limit = 5) {
  return query<{ dish_id: string; name: string; restaurant_id: string; restaurant_name: string; times: string; qty: string }>(
    `SELECT oi.dish_id, oi.name, r.id AS restaurant_id, r.name AS restaurant_name,
            count(*)::text AS times, sum(oi.quantity)::text AS qty
       FROM order_items oi
       JOIN orders o ON o.id = oi.order_id
       JOIN restaurants r ON r.id = o.restaurant_id
      WHERE o.user_id = $1 AND o.status <> 'CANCELLED'
      GROUP BY oi.dish_id, oi.name, r.id, r.name
      ORDER BY count(*) DESC, max(o.placed_at) DESC
      LIMIT $2`,
    [user.id, limit],
  );
}
