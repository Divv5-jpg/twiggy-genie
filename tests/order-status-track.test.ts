import { describe, it, expect, vi, beforeEach } from "vitest";

const { state } = vi.hoisted(() => ({
  state: {
    row: null as any,
    statusUpdates: [] as string[],
  },
}));

vi.mock("../src/lib/db", () => ({
  one: vi.fn(async (sql: string) => {
    if (sql.includes("FROM orders")) return state.row;
    if (sql.includes("FROM restaurants")) return { id: "R1", name: "Spice Route", city: "Bengaluru" };
    return null;
  }),
  query: vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.startsWith("UPDATE orders SET status")) {
      const status = params?.[1] as string;
      state.statusUpdates.push(status);
      state.row = { ...state.row, status };
      return [];
    }
    return [];
  }),
  getPool: vi.fn(),
  withTransaction: vi.fn(),
}));

import { trackOrder } from "../src/lib/commerce";

const user = {
  id: "u-1",
  email: "track@example.com",
  name: "Track User",
  diet: "veg",
  allergens: [],
  city: "Bengaluru",
  address: "12 MG Road",
  lat: 12.97,
  lng: 77.59,
  budget: 500,
  mcpToken: "",
} as any;

/** Order placed 400 s ago: the simulator target is OUT_FOR_DELIVERY. */
function orderRow(status: string) {
  return {
    id: "order_O1",
    user_id: user.id,
    restaurant_id: "R1",
    status,
    subtotal: 180,
    delivery_fee: 20,
    total: 200,
    address: user.address,
    eta_minutes: 30,
    placed_at: new Date(Date.now() - 400_000).toISOString(),
    cancelled_at: null,
  };
}

beforeEach(() => {
  state.row = orderRow("PREPARING");
  state.statusUpdates = [];
});

describe("track_order advances at most once per status", () => {
  it("returns OUT_FOR_DELIVERY for a PREPARING order placed 400 s ago", async () => {
    const view = await trackOrder(user);
    expect(view.status).toBe("OUT_FOR_DELIVERY");
    expect(state.statusUpdates).toEqual(["OUT_FOR_DELIVERY"]);
  });

  it("does not advance again when the chat and the panel both read the order", async () => {
    // The chat route reads the live order, then the model calls track_order,
    // then the panel polls /api/orders. All of them use the same simulator step.
    const fromChat = await trackOrder(user);
    const fromTool = await trackOrder(user);
    const fromPanel = await trackOrder(user);

    expect(fromChat.status).toBe("OUT_FOR_DELIVERY");
    expect(fromTool.status).toBe("OUT_FOR_DELIVERY");
    expect(fromPanel.status).toBe("OUT_FOR_DELIVERY");
    // One step only, even after three reads.
    expect(state.statusUpdates).toEqual(["OUT_FOR_DELIVERY"]);
    expect(fromTool.id).toBe(fromChat.id);
  });

  it("returns the stored status when the simulated time has not reached the next step", async () => {
    state.row = { ...orderRow("OUT_FOR_DELIVERY"), placed_at: new Date().toISOString() };
    const view = await trackOrder(user);
    expect(view.status).toBe("OUT_FOR_DELIVERY");
    expect(state.statusUpdates).toEqual([]);
  });
});
