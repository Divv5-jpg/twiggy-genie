import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/lib/commerce", () => ({
  addToCart: vi.fn(),
  cancelOrder: vi.fn(),
  favoriteDishes: vi.fn(),
  getMenu: vi.fn(),
  placeOrder: vi.fn(),
  previewOrder: vi.fn(),
  searchRestaurants: vi.fn(),
  trackOrder: vi.fn(),
  updateCartItem: vi.fn(),
  viewCart: vi.fn(),
}));

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createTwiggyMcpServer } from "../src/lib/mcp-server";
import { addToCart } from "../src/lib/commerce";
import { AppError } from "../src/lib/errors";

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

describe("MCP diet and allergen guardrail", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("MCP add_to_cart rejects an unsafe dish", async () => {
    vi.mocked(addToCart).mockRejectedValue(new AppError("DIET_VIOLATION", "Dish is not vegetarian."));

    const server = createTwiggyMcpServer(user);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientTransport);

    const result = await client.callTool({ name: "add_to_cart", arguments: { restaurantId: "R1", items: [{ dishId: "D1", quantity: 1 }] } });
    expect(result.isError).toBe(true);
    const text = ((result.content ?? []) as any[]).map((c: any) => c.text ?? "").join(" ");
    expect(text).toContain("DIET_VIOLATION");

    await client.close();
    await server.close();
  });
});
