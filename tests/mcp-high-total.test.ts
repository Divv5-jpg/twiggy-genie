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
import { previewOrder, placeOrder } from "../src/lib/commerce";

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

const future = new Date(Date.now() + 10 * 60 * 1000).toISOString();

describe("MCP high-total acknowledgement flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("MCP high-total preview without acknowledgement cannot produce a placeable confirmation", async () => {
    vi.mocked(previewOrder).mockResolvedValue({
      requiresExplicitConfirmation: true,
      reasons: [{ code: "OVER_2000", message: "above" }],
      confirmationId: null,
      expiresAt: null,
      summary: {
        restaurant: { id: "R1", name: "R", city: "Chennai", isOpen: true },
        items: [],
        subtotal: 2480,
        deliveryFee: 20,
        total: 2500,
        etaMinutes: 30,
        deliveryAddress: "12 MG Road",
        policyViolations: [],
        budgetExceeded: true,
        over2000: true,
      },
      message: "needs ack",
    } as any);

    const server = createTwiggyMcpServer(user);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientTransport);

    const result = await client.callTool({ name: "preview_order", arguments: {} });
    const structured = result.structuredContent as { confirmationId: string | null; requiresExplicitConfirmation: boolean };
    expect(result.isError).not.toBe(true);
    expect(structured.confirmationId).toBeNull();
    expect(structured.requiresExplicitConfirmation).toBe(true);

    await client.close();
    await server.close();
  });

  it("MCP high-total preview with valid acknowledgement can proceed to the approval stage", async () => {
    vi.mocked(previewOrder).mockResolvedValue({
      requiresExplicitConfirmation: false,
      reasons: [],
      confirmationId: "cfm_1",
      expiresAt: future,
      summary: {
        restaurant: { id: "R1", name: "R", city: "Chennai", isOpen: true },
        items: [],
        subtotal: 2480,
        deliveryFee: 20,
        total: 2500,
        etaMinutes: 30,
        deliveryAddress: "12 MG Road",
        policyViolations: [],
        budgetExceeded: true,
        over2000: true,
      },
      message: "Preview ready",
    } as any);

    const server = createTwiggyMcpServer(user);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(clientTransport);

    const result = await client.callTool({ name: "preview_order", arguments: { acknowledgeOver2000: true } });
    const structured = result.structuredContent as { confirmationId: string | null };
    expect(result.isError).not.toBe(true);
    expect(structured.confirmationId).toBe("cfm_1");
    expect(previewOrder).toHaveBeenCalledWith(user, { acknowledgeOver2000: true });

    await client.close();
    await server.close();
  });
});
