import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/lib/db", () => ({
  one: vi.fn(),
  query: vi.fn(),
  withTransaction: vi.fn(),
  getPool: vi.fn(),
}));

import { addToCart } from "../src/lib/commerce";
import { one, query, getPool } from "../src/lib/db";

const userWithPeanut = {
  id: "u-peanut",
  email: "peanut@example.com",
  name: "Peanut User",
  diet: "veg",
  allergens: ["peanut"],
  city: "Bengaluru",
  address: "12 MG Road",
  lat: 12.97,
  lng: 77.59,
  budget: 500,
  mcpToken: "",
} as any;

/** Same user, but the chat session still holds an old profile without peanut. */
const userWithoutPeanut = { ...userWithPeanut, id: "u-no-peanut", allergens: [] } as any;

const restaurant = {
  id: "R109",
  name: "Urban Junction 109",
  city: "Bengaluru",
  is_open: true,
  lat: 12.97,
  lng: 77.59,
};

/** Bhel Puri (Large): veg, stored allergen tag is peanut. */
function bhelPuri(allergens: string[] = ["peanut"]) {
  return {
    id: "D2723",
    restaurant_id: "R109",
    name: "Bhel Puri (Large)",
    veg_type: "veg",
    jain_friendly: false,
    allergens,
    price: 120,
    prep_minutes: 10,
  };
}

/** A peanut-free dish from the same restaurant. */
function masalaDosa() {
  return {
    id: "D2724",
    restaurant_id: "R109",
    name: "Masala Dosa",
    veg_type: "veg",
    jain_friendly: true,
    allergens: [] as string[],
    price: 90,
    prep_minutes: 8,
  };
}

type ClientOpts = {
  /** Diet read inside the transaction, i.e. current locked profile. */
  diet?: string;
  /** Allergen codes read inside the transaction. */
  allergenCodes?: string[];
  /** Dish rows re-read inside the transaction. */
  freshDishes?: any[];
};

/** Records every SQL statement sent through the pooled checkout client. */
function makeClient(opts: ClientOpts = {}) {
  const sqls: string[] = [];
  const client = {
    query: vi.fn().mockImplementation(async (sql: string) => {
      sqls.push(sql);
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
      if (sql.includes("FROM user_profiles")) return { rows: [{ diet: opts.diet ?? "veg" }] };
      if (sql.includes("FROM user_allergens")) {
        return { rows: (opts.allergenCodes ?? []).map((allergen_code) => ({ allergen_code })) };
      }
      if (sql.includes("FROM dishes d WHERE d.id")) return { rows: opts.freshDishes ?? [] };
      if (sql.includes("FROM carts WHERE user_id")) {
        return { rows: [{ id: "cart1", user_id: "u-peanut", restaurant_id: "R109", created_at: "", updated_at: "" }] };
      }
      if (sql.includes("FROM cart_items")) return { rows: [] };
      return { rows: [] };
    }),
    release: vi.fn(),
  };
  return { client: client as any, sqls };
}

function wirePool(client: any) {
  vi.mocked(getPool).mockReturnValue({ connect: vi.fn().mockResolvedValue(client) } as any);
}

/** Pre-transaction reads: restaurant lookup plus the requested dish rows. */
function wireReads(dishes: any[], cartItems: any[] = []) {
  vi.mocked(one).mockImplementation(async (sql: string) => {
    if (sql.includes("FROM restaurants WHERE id")) return restaurant as any;
    if (sql.includes("FROM carts WHERE user_id")) {
      return { id: "cart1", user_id: "u-peanut", restaurant_id: "R109" } as any;
    }
    return null;
  });
  vi.mocked(query).mockImplementation(async (sql: string) => {
    if (sql.includes("FROM dishes d WHERE d.id")) return dishes as any;
    if (sql.includes("FROM cart_items ci JOIN dishes d")) return cartItems as any;
    return [] as any;
  });
}

const bhelRequest = { restaurantId: "R109", items: [{ dishId: "D2723", quantity: 1 }] };

describe("addToCart backend allergen guardrail (R109 / D2723)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects D2723 for a peanut-allergic user before a cart is touched", async () => {
    wireReads([bhelPuri()]);
    const { client } = makeClient();
    wirePool(client);

    const error = await addToCart(userWithPeanut, bhelRequest).then(
      () => null,
      (e) => e,
    );

    expect(error).toMatchObject({ code: "ALLERGEN_CONFLICT" });
    expect(error.message).toMatch(/contains peanut/i);
    expect(error.details).toMatchObject({ dishId: "D2723", dishName: "Bhel Puri (Large)" });
    // No transaction, no cart creation, no insert.
    expect(getPool().connect).not.toHaveBeenCalled();
    const dishRead = vi.mocked(query).mock.calls.find(([sql]) => String(sql).includes("dish_allergens"));
    expect(dishRead).toBeDefined();
  });

  it("rejects D2723 inside the transaction when the profile adds peanut", async () => {
    // The chat session's user object has no peanut, so the early check passes.
    wireReads([bhelPuri()]);
    const { client, sqls } = makeClient({ allergenCodes: ["peanut"], freshDishes: [bhelPuri()] });
    wirePool(client);

    await expect(addToCart(userWithoutPeanut, bhelRequest)).rejects.toMatchObject({
      code: "ALLERGEN_CONFLICT",
      details: { dishId: "D2723" },
    });

    // The profile was read with a row lock inside the transaction.
    expect(sqls[0]).toBe("BEGIN");
    const profileSql = sqls.find((s) => s.includes("FROM user_profiles"));
    expect(profileSql).toContain("FOR UPDATE");
    expect(sqls.indexOf(profileSql!)).toBeGreaterThan(0);
    // The dish allergens were re-read inside the transaction, not reused from the pre-check.
    expect(sqls.some((s) => s.includes("FROM dishes d WHERE d.id"))).toBe(true);

    // Rolled back, nothing inserted, connection returned.
    expect(sqls).toContain("ROLLBACK");
    expect(sqls.some((s) => s.includes("INSERT INTO cart_items"))).toBe(false);
    expect(sqls.some((s) => s.includes("UPDATE cart_items"))).toBe(false);
    expect(sqls.some((s) => s.includes("UPDATE carts SET restaurant_id"))).toBe(false);
    expect(sqls).not.toContain("COMMIT");
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it("rejects D2723 when the dish gains a peanut tag after the menu read", async () => {
    // Stale pre-transaction row: no allergen tag yet.
    wireReads([bhelPuri([])]);
    const { client, sqls } = makeClient({ allergenCodes: ["peanut"], freshDishes: [bhelPuri()] });
    wirePool(client);

    await expect(addToCart(userWithPeanut, bhelRequest)).rejects.toMatchObject({
      code: "ALLERGEN_CONFLICT",
    });

    expect(sqls).toContain("ROLLBACK");
    expect(sqls.some((s) => s.includes("INSERT INTO cart_items"))).toBe(false);
    expect(sqls).not.toContain("COMMIT");
  });

  it("accepts a peanut-free dish from the same restaurant for the same user", async () => {
    wireReads([masalaDosa()], [{ id: "D2724", name: "Masala Dosa", quantity: 1, price: 90, veg_type: "veg", allergens: [] }]);
    const { client, sqls } = makeClient({ allergenCodes: ["peanut"], freshDishes: [masalaDosa()] });
    wirePool(client);

    const cart = await addToCart(userWithPeanut, { restaurantId: "R109", items: [{ dishId: "D2724", quantity: 1 }] });

    expect(cart.items[0]).toMatchObject({ dishId: "D2724", quantity: 1 });
    const insert = sqls.find((s) => s.includes("INSERT INTO cart_items"));
    expect(insert).toBeDefined();
    expect(sqls).toContain("COMMIT");
    expect(sqls).not.toContain("ROLLBACK");
  });

  it("allows D2723 for a user without a peanut allergy", async () => {
    wireReads([bhelPuri()], [{ id: "D2723", name: "Bhel Puri (Large)", quantity: 1, price: 120, veg_type: "veg", allergens: ["peanut"] }]);
    const { client, sqls } = makeClient({ allergenCodes: [] as string[], freshDishes: [bhelPuri()] });
    wirePool(client);

    const cart = await addToCart(userWithoutPeanut, bhelRequest);

    expect(cart.items[0]).toMatchObject({ dishId: "D2723", quantity: 1 });
    const insert = sqls.find((s) => s.includes("INSERT INTO cart_items"));
    expect(insert).toBeDefined();
    // Inserted for the requested restaurant, with quantity 1.
    expect(insert).toContain("INSERT INTO cart_items");
    expect(sqls).toContain("COMMIT");
  });

  it("does not trust the stale user object: a peanut allergy added mid-session wins", async () => {
    // User object says no allergens; the locked profile row says peanut.
    wireReads([bhelPuri([])]);
    const { client, sqls } = makeClient({ allergenCodes: ["peanut"], freshDishes: [bhelPuri()] });
    wirePool(client);

    await expect(addToCart(userWithoutPeanut, bhelRequest)).rejects.toMatchObject({
      code: "ALLERGEN_CONFLICT",
      details: { dishId: "D2723", violations: [{ allergen: "peanut" }] },
    });
    expect(sqls.some((s) => s.includes("INSERT INTO cart_items"))).toBe(false);
  });
});
