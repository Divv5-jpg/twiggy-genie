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

describe("MCP search_restaurants empty result validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(searchRestaurants).mockResolvedValue({ city: "Chennai", total: 0, restaurants: [] } as any);
  });

  it("validates an empty search result against the output schema", async () => {
    const server = createTwiggyMcpServer(user);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientTransport);

    const result = await client.callTool({ name: "search_restaurants", arguments: { city: "Chennai", cuisine: "Indian" } });
    expect(result.isError).not.toBe(true);
    const structured = result.structuredContent as { total: number; restaurants: unknown[] };
    expect(structured.total).toBe(0);
    expect(structured.restaurants).toEqual([]);

    await client.close();
    await server.close();
  });
});