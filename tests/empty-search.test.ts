import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/lib/db", () => ({
  one: vi.fn(),
  query: vi.fn(),
  withTransaction: vi.fn(),
  getPool: vi.fn(),
}));

import { searchRestaurants } from "../src/lib/commerce";

const user = {
  id: "u1",
  email: "u1@example.com",
  name: "Test User",
  diet: "veg",
  allergens: [],
  city: "Chennai",
  address: "12 MG Road",
  lat: 13.08,
  lng: 80.27,
  budget: 500,
  mcpToken: "",
} as any;

describe("searchRestaurants empty results", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("includes total: 0 when no restaurants match", async () => {
    const { query } = await import("../src/lib/db");
    vi.mocked(query).mockResolvedValue([] as any);
    const result = await searchRestaurants(user, { city: "Chennai", cuisine: "Indian" });
    expect(result.restaurants).toEqual([]);
    expect(result.total).toBe(0);
  });
});