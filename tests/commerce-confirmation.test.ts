import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/lib/db", () => ({
  one: vi.fn(),
  query: vi.fn(),
  withTransaction: vi.fn(),
  getPool: vi.fn(),
}));

import { placeOrder } from "../src/lib/commerce";
import { AppError } from "../src/lib/errors";
import { withTransaction } from "../src/lib/db";

const user = {
  id: "u1",
  email: "u1@example.com",
  name: "Test User",
  diet: "veg",
  allergens: [],
  city: "Bengaluru",
  address: "12 MG Road",
  lat: 12.97,
  lng: 77.59,
  budget: 500,
  mcpToken: "",
} as any;

const future = new Date(Date.now() + 10 * 60 * 1000).toISOString();

describe("commerce.placeOrder high-total acknowledgement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(withTransaction).mockImplementation(async (fn: any) => {
      const client = {
        query: vi.fn().mockImplementation(async (sql: string) => {
          if (sql.includes("FROM user_profiles")) {
            return { rows: [{ diet: "veg" }] };
          }
          if (sql.includes("FROM user_allergens")) {
            return { rows: [] };
          }
          return { rows: [{ id: "cfm_1", user_id: user.id, cart_hash: "hash", restaurant_id: "R1", subtotal: 2480, delivery_fee: 20, total: 2500, over_2000: true, acknowledged_over_2000: false, expires_at: future, used_at: null, order_id: null, cart_id: "cart1" }] };
        }),
      };
      return fn(client);
    });
  });

  it("direct commerce.placeOrder rejects unacknowledged high-total confirmations", async () => {
    await expect(placeOrder(user, "cfm_1")).rejects.toMatchObject({ code: "CONFIRMATION_REQUIRED" });
  });
});
