import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/lib/db", () => ({
  one: vi.fn(),
  query: vi.fn(),
  withTransaction: vi.fn(),
  getPool: vi.fn(),
}));

import { addToCart } from "../src/lib/commerce";
import { one, query, getPool } from "../src/lib/db";

const user = {
  id: "u-cart",
  email: "cart@example.com",
  name: "Cart User",
  diet: "veg",
  allergens: [],
  city: "Bengaluru",
  address: "12 MG Road",
  lat: 12.97,
  lng: 77.59,
  budget: 500,
  mcpToken: "",
} as any;

const dish = {
  id: "D1",
  restaurant_id: "R1",
  name: "Paneer Tikka",
  veg_type: "veg",
  jain_friendly: false,
  allergens: ["dairy"],
  price: 100,
  prep_minutes: 10,
};

const restaurant = { id: "R1", name: "R", city: "Bengaluru", is_open: true, lat: 12.97, lng: 77.59 };

/** Client mock that records every SQL statement it receives. */
function makeClient(opts: {
  existingCartOnFirstRead?: { id: string } | null;
  insertReturnsCart?: { id: string } | null;
  existingCartOnSecondRead?: { id: string } | null;
}) {
  const sqls: string[] = [];
  const client = {
    query: vi.fn().mockImplementation(async (sql: string) => {
      sqls.push(sql);
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
      if (sql.includes("FROM user_profiles")) return { rows: [{ diet: "veg" }] };
      if (sql.includes("FROM user_allergens")) return { rows: [] };
      if (sql.includes("FROM dishes d WHERE d.id")) return { rows: [dish] };
      if (sql.includes("FROM carts WHERE user_id")) {
        const cart = sqls.filter((s) => s.includes("FROM carts WHERE user_id")).length === 1
          ? opts.existingCartOnFirstRead
          : opts.existingCartOnSecondRead;
        return { rows: cart ? [{ id: cart.id, user_id: user.id, restaurant_id: null, created_at: "", updated_at: "" }] : [] };
      }
      if (sql.includes("INSERT INTO carts")) {
        return { rows: opts.insertReturnsCart ? [{ id: opts.insertReturnsCart.id, user_id: user.id, restaurant_id: null, created_at: "", updated_at: "" }] : [] };
      }
      return { rows: [] };
    }),
    release: vi.fn(),
  };
  return { client: client as any, sqls };
}

function wirePool(client: any) {
  vi.mocked(getPool).mockReturnValue({ connect: vi.fn().mockResolvedValue(client) } as any);
}

function wireReads() {
  vi.mocked(one).mockImplementation(async (sql: string) => {
    if (sql.includes("FROM restaurants WHERE id")) return restaurant as any;
    return null;
  });
  vi.mocked(query).mockImplementation(async (sql: string) => {
    if (sql.includes("FROM dishes d WHERE d.id")) return [dish] as any;
    return [] as any;
  });
}

describe("getOrCreateCart via addToCart", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    wireReads();
  });

  it("creates a cart for a first-time user with ON CONFLICT DO NOTHING", async () => {
    const { client, sqls } = makeClient({
      existingCartOnFirstRead: null,
      insertReturnsCart: { id: "cart_new" },
    });
    wirePool(client);

    await addToCart(user, { restaurantId: "R1", items: [{ dishId: "D1", quantity: 1 }] });

    const insert = sqls.find((s) => s.includes("INSERT INTO carts"));
    expect(insert).toContain("ON CONFLICT (user_id) DO NOTHING");
    expect(insert).toContain("RETURNING *");
    expect(sqls.some((s) => s.includes("DO UPDATE"))).toBe(false);
    expect(sqls.some((s) => /UPDATE carts SET user_id/i.test(s))).toBe(false);
    expect(sqls.some((s) => s.includes("UPDATE carts SET restaurant_id"))).toBe(true);
    expect(sqls.filter((s) => s.includes("FROM carts WHERE user_id")).length).toBe(1);
  });

  it("reuses an existing cart without inserting", async () => {
    const { client, sqls } = makeClient({ existingCartOnFirstRead: { id: "cart_old" } });
    wirePool(client);

    await addToCart(user, { restaurantId: "R1", items: [{ dishId: "D1", quantity: 1 }] });

    expect(sqls.some((s) => s.includes("INSERT INTO carts"))).toBe(false);
    expect(sqls.filter((s) => s.includes("FROM carts WHERE user_id")).length).toBe(1);
  });

  it("returns the winner's cart when another transaction creates it first", async () => {
    const { client, sqls } = makeClient({
      existingCartOnFirstRead: null,
      insertReturnsCart: null,
      existingCartOnSecondRead: { id: "cart_other" },
    });
    wirePool(client);

    await addToCart(user, { restaurantId: "R1", items: [{ dishId: "D1", quantity: 1 }] });

    const cartReads = sqls.filter((s) => s.includes("FROM carts WHERE user_id"));
    expect(cartReads.length).toBe(2);
    // The retry read locks the row, so later cart writes stay serialised.
    expect(cartReads[1]).toContain("FOR UPDATE");
  });

  it("throws a clear error when the cart cannot be read after a conflict", async () => {
    const { client } = makeClient({
      existingCartOnFirstRead: null,
      insertReturnsCart: null,
      existingCartOnSecondRead: null,
    });
    wirePool(client);

    await expect(
      addToCart(user, { restaurantId: "R1", items: [{ dishId: "D1", quantity: 1 }] }),
    ).rejects.toMatchObject({ code: "INTERNAL" });
  });
});
