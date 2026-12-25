import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/lib/db", () => ({
  one: vi.fn(),
  query: vi.fn(),
  withTransaction: vi.fn(),
  getPool: vi.fn(),
}));

import { createHash } from "node:crypto";
import { addToCart, updateCartItem, previewOrder, placeOrder } from "../src/lib/commerce";
import { AppError } from "../src/lib/errors";
import { one, query, withTransaction, getPool } from "../src/lib/db";

const vegUser = {
  id: "u-veg",
  email: "veg@example.com",
  name: "Veg User",
  diet: "veg",
  allergens: [],
  city: "Bengaluru",
  address: "12 MG Road",
  lat: 12.97,
  lng: 77.59,
  budget: 500,
  mcpToken: "",
} as any;

const nonVegUser = { ...vegUser, id: "u-nonveg", diet: "nonveg", email: "nonveg@example.com" } as any;
const jainUser = { ...vegUser, id: "u-jain", diet: "jain", email: "jain@example.com" } as any;
const eggUser = { ...vegUser, id: "u-egg", diet: "eggetarian", email: "egg@example.com" } as any;
const peanutUser = { ...vegUser, id: "u-peanut", allergens: ["peanut"], email: "peanut@example.com" } as any;

const future = new Date(Date.now() + 10 * 60 * 1000).toISOString();

function cartHash(restaurantId: string, items: { id: string; quantity: number }[]) {
  const canonical = items.map((i) => [i.id, i.quantity] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash("sha256").update(JSON.stringify({ restaurantId, items: canonical })).digest("hex");
}

function mockClient(overrides: Record<string, unknown> = {}) {
  return {
    query: vi.fn().mockImplementation(async (sql: string) => {
      if (sql.includes("FROM user_profiles")) return { rows: [{ diet: overrides.diet ?? "veg" }] };
      if (sql.includes("FROM user_allergens")) return { rows: (overrides.allergens as any[]) ?? [] };
      if (sql.includes("FROM carts WHERE user_id")) return { rows: overrides.cart ? [overrides.cart] : [{ id: "cart1", user_id: vegUser.id, restaurant_id: "R1" }] };
      if (sql.includes("FROM cart_items ci JOIN dishes d")) return { rows: overrides.items ?? [] };
      if (sql.includes("SELECT * FROM restaurants WHERE id")) return { rows: [overrides.restaurant ?? { id: "R1", name: "R", city: "Bengaluru", is_open: true, lat: 12.97, lng: 77.59 }] };
      if (sql.includes("FROM confirmations WHERE id")) return { rows: [overrides.confirmation ?? { id: "cfm_1", user_id: vegUser.id, cart_hash: "hash", restaurant_id: "R1", subtotal: 100, delivery_fee: 20, total: 120, over_2000: false, acknowledged_over_2000: false, expires_at: future, used_at: null, order_id: null, cart_id: "cart1" }] };
      return { rows: [] };
    }),
  } as any;
}

describe("commerce diet and allergen guardrails", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("addToCart rejects a non-vegetarian dish for a vegetarian user", async () => {
    vi.mocked(one).mockImplementation(async (sql: string) => {
      if (sql.includes("FROM restaurants WHERE id")) return { id: "R1", name: "R", city: "Bengaluru", is_open: true } as any;
      return null;
    });
    vi.mocked(query).mockResolvedValue([
      { id: "D1", restaurant_id: "R1", name: "Chicken Curry", veg_type: "nonveg", jain_friendly: false, allergens: [], price: 100, prep_minutes: 10 } as any,
    ]);

    await expect(addToCart(vegUser, { restaurantId: "R1", items: [{ dishId: "D1", quantity: 1 }] })).rejects.toMatchObject({
      code: "DIET_VIOLATION",
    });
  });

  it("addToCart rejects a Jain-incompatible dish for a Jain user", async () => {
    vi.mocked(one).mockImplementation(async (sql: string) => {
      if (sql.includes("FROM restaurants WHERE id")) return { id: "R1", name: "R", city: "Bengaluru", is_open: true } as any;
      return null;
    });
    vi.mocked(query).mockResolvedValue([
      { id: "D2", restaurant_id: "R1", name: "Masala Dosa", veg_type: "veg", jain_friendly: false, allergens: [], price: 100, prep_minutes: 10 } as any,
    ]);

    await expect(addToCart(jainUser, { restaurantId: "R1", items: [{ dishId: "D2", quantity: 1 }] })).rejects.toMatchObject({
      code: "DIET_VIOLATION",
    });
  });

  it("addToCart rejects an egg dish for a vegetarian user", async () => {
    vi.mocked(one).mockImplementation(async (sql: string) => {
      if (sql.includes("FROM restaurants WHERE id")) return { id: "R1", name: "R", city: "Bengaluru", is_open: true } as any;
      return null;
    });
    vi.mocked(query).mockResolvedValue([
      { id: "D3", restaurant_id: "R1", name: "Egg Fried Rice", veg_type: "egg", jain_friendly: false, allergens: ["egg"], price: 100, prep_minutes: 10 } as any,
    ]);

    await expect(addToCart(vegUser, { restaurantId: "R1", items: [{ dishId: "D3", quantity: 1 }] })).rejects.toMatchObject({
      code: "DIET_VIOLATION",
    });
  });

  it("addToCart allows a non-vegetarian dish for a non-vegetarian user", async () => {
    vi.mocked(one).mockImplementation(async (sql: string) => {
      if (sql.includes("FROM restaurants WHERE id")) return { id: "R1", name: "R", city: "Bengaluru", is_open: true } as any;
      if (sql.includes("FROM carts WHERE user_id")) return { id: "cart1", user_id: nonVegUser.id, restaurant_id: "R1", created_at: "", updated_at: "" } as any;
      return null;
    });
    vi.mocked(query).mockImplementation(async (sql: string) => {
      if (sql.includes("FROM dishes d WHERE d.id")) {
        return [{ id: "D4", restaurant_id: "R1", name: "Chicken Curry", veg_type: "nonveg", jain_friendly: false, allergens: [], price: 100, prep_minutes: 10 } as any];
      }
      if (sql.includes("FROM cart_items ci JOIN dishes d")) {
        return [{ id: "D4", name: "Chicken Curry", quantity: 1, price: 100, veg_type: "nonveg", allergens: [] } as any];
      }
      if (sql.includes("FROM restaurants WHERE id")) {
        return [{ id: "R1", name: "R", city: "Bengaluru", is_open: true } as any];
      }
      return [] as any;
    });
    const client = {
      query: vi.fn().mockImplementation(async (sql: string) => {
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
        if (sql.includes("FROM user_profiles")) return { rows: [{ diet: "nonveg" }] };
        if (sql.includes("FROM user_allergens")) return { rows: [] };
        if (sql.includes("FROM dishes d WHERE d.id")) {
          return { rows: [{ id: "D4", restaurant_id: "R1", name: "Chicken Curry", veg_type: "nonveg", jain_friendly: false, allergens: [], price: 100, prep_minutes: 10 }] };
        }
        if (sql.includes("SELECT * FROM carts WHERE user_id")) return { rows: [] };
        if (sql.includes("INSERT INTO carts")) return { rows: [{ id: "cart1", user_id: nonVegUser.id, restaurant_id: null, created_at: "", updated_at: "" }] };
        if (sql.includes("SELECT * FROM cart_items WHERE cart_id")) return { rows: [] };
        if (sql.includes("UPDATE carts SET restaurant_id")) return { rows: [] };
        if (sql.includes("UPDATE confirmations")) return { rows: [] };
        if (sql.includes("INSERT INTO cart_items")) return { rows: [] };
        return { rows: [] };
      }),
      release: vi.fn(),
    } as any;
    vi.mocked(getPool).mockReturnValue({ connect: vi.fn().mockResolvedValue(client) } as any);

    const result = await addToCart(nonVegUser, { restaurantId: "R1", items: [{ dishId: "D4", quantity: 1 }] });
    expect(result).toBeDefined();
  });

  it("addToCart rejects a peanut-tagged dish for a peanut-allergic user", async () => {
    vi.mocked(one).mockImplementation(async (sql: string) => {
      if (sql.includes("FROM restaurants WHERE id")) return { id: "R1", name: "R", city: "Bengaluru", is_open: true } as any;
      return null;
    });
    vi.mocked(query).mockResolvedValue([
      { id: "D5", restaurant_id: "R1", name: "Lemon Rice", veg_type: "veg", jain_friendly: true, allergens: ["peanut"], price: 100, prep_minutes: 10 } as any,
    ]);

    await expect(addToCart(peanutUser, { restaurantId: "R1", items: [{ dishId: "D5", quantity: 1 }] })).rejects.toMatchObject({
      code: "ALLERGEN_CONFLICT",
    });
  });

  it("addToCart rejects a peanut-named dish even without an allergen tag", async () => {
    vi.mocked(one).mockImplementation(async (sql: string) => {
      if (sql.includes("FROM restaurants WHERE id")) return { id: "R1", name: "R", city: "Bengaluru", is_open: true } as any;
      return null;
    });
    vi.mocked(query).mockResolvedValue([
      { id: "D6", restaurant_id: "R1", name: "Peanut Chikki", veg_type: "veg", jain_friendly: true, allergens: [], price: 100, prep_minutes: 10 } as any,
    ]);

    await expect(addToCart(peanutUser, { restaurantId: "R1", items: [{ dishId: "D6", quantity: 1 }] })).rejects.toMatchObject({
      code: "ALLERGEN_CONFLICT",
    });
  });

  it("updateCartItem rejects an unsafe existing cart", async () => {
    vi.mocked(withTransaction).mockImplementation(async (fn: any) => fn(mockClient({ diet: "veg", items: [{ id: "D1", name: "Chicken Curry", veg_type: "nonveg", jain_friendly: false, allergens: [], quantity: 1 }] })));

    await expect(updateCartItem(vegUser, "D1", 2)).rejects.toMatchObject({ code: "DIET_VIOLATION" });
  });

  it("previewOrder rejects an unsafe cart", async () => {
    vi.mocked(withTransaction).mockImplementation(async (fn: any) =>
      fn(
        mockClient({
          diet: "veg",
          cart: { id: "cart1", user_id: vegUser.id, restaurant_id: "R1" },
          items: [{ id: "D1", name: "Chicken Curry", veg_type: "nonveg", jain_friendly: false, allergens: [], quantity: 1, price: 100 }],
          restaurant: { id: "R1", name: "R", city: "Bengaluru", is_open: true, lat: 12.97, lng: 77.59 },
        }),
      ),
    );

    await expect(previewOrder(vegUser, {})).rejects.toMatchObject({ code: "DIET_VIOLATION" });
  });

  it("placeOrder rejects an unsafe cart", async () => {
    vi.mocked(withTransaction).mockImplementation(async (fn: any) =>
      fn(
        mockClient({
          diet: "veg",
          confirmation: { id: "cfm_1", user_id: vegUser.id, cart_hash: cartHash("R1", [{ id: "D1", quantity: 1 }]), restaurant_id: "R1", subtotal: 100, delivery_fee: 20, total: 120, over_2000: false, acknowledged_over_2000: false, expires_at: future, used_at: null, order_id: null, cart_id: "cart1" },
          cart: { id: "cart1", user_id: vegUser.id, restaurant_id: "R1" },
          items: [{ id: "D1", name: "Chicken Curry", veg_type: "nonveg", jain_friendly: false, allergens: [], quantity: 1, price: 100 }],
          restaurant: { id: "R1", name: "R", city: "Bengaluru", is_open: true, lat: 12.97, lng: 77.59 },
        }),
      ),
    );

    await expect(placeOrder(vegUser, "cfm_1")).rejects.toMatchObject({ code: "DIET_VIOLATION" });
  });

  it("placeOrder rejects when the profile becomes restrictive after preview", async () => {
    vi.mocked(withTransaction).mockImplementation(async (fn: any) =>
      fn(
        mockClient({
          diet: "veg",
          confirmation: { id: "cfm_1", user_id: vegUser.id, cart_hash: cartHash("R1", [{ id: "D7", quantity: 1 }]), restaurant_id: "R1", subtotal: 100, delivery_fee: 20, total: 120, over_2000: false, acknowledged_over_2000: false, expires_at: future, used_at: null, order_id: null, cart_id: "cart1" },
          cart: { id: "cart1", user_id: vegUser.id, restaurant_id: "R1" },
          items: [{ id: "D7", name: "Egg Fried Rice", veg_type: "egg", jain_friendly: false, allergens: ["egg"], quantity: 1, price: 100 }],
          restaurant: { id: "R1", name: "R", city: "Bengaluru", is_open: true, lat: 12.97, lng: 77.59 },
        }),
      ),
    );

    await expect(placeOrder(vegUser, "cfm_1")).rejects.toMatchObject({ code: "DIET_VIOLATION" });
  });
});
