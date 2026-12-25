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

vi.mock("../src/lib/db", () => ({
  one: vi.fn(),
  query: vi.fn(),
  withTransaction: vi.fn(),
}));

import { createAgentTools, isExplicitApproval, isHighTotalAcknowledgement, conversationHash, bindConfirmationId } from "../src/lib/agent-tools";
import { AppError } from "../src/lib/errors";
import { one } from "../src/lib/db";
import { previewOrder, placeOrder, addToCart, updateCartItem } from "../src/lib/commerce";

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

const otherUser = { ...user, id: "u2", email: "u2@example.com" } as any;

const future = new Date(Date.now() + 10 * 60 * 1000).toISOString();

function successConfirmation(id = "cfm_1") {
  return {
    id,
    user_id: user.id,
    cart_hash: "hash",
    total: 292,
    over_2000: false,
    acknowledged_over_2000: false,
    expires_at: future,
    used_at: null,
    order_id: null,
  } as any;
}

describe("agent confirmation hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(previewOrder).mockResolvedValue({
      confirmationId: "cfm_1",
      expiresAt: future,
      requiresExplicitConfirmation: false,
      reasons: [],
      summary: { total: 292 },
      message: "Preview ready",
    } as any);
    vi.mocked(placeOrder).mockResolvedValue({ id: "TW-1", status: "PLACED" } as any);
    vi.mocked(addToCart).mockResolvedValue({ empty: false } as any);
    vi.mocked(updateCartItem).mockResolvedValue({ empty: false } as any);
  });

  it("rejects place_order without explicit approval", async () => {
    const tools = createAgentTools(user, { conversationId: "c1", approved: false });
    const result = await (tools.place_order as any).execute({ confirmationId: "cfm_1" }, {});
    expect(result.error.code).toBe("CONFIRMATION_REQUIRED");
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("rejects place_order when no valid database confirmation exists", async () => {
    const tools = createAgentTools(user, { conversationId: "c1", approved: true });
    const result = await (tools.place_order as any).execute({ confirmationId: "cfm_1" }, {});
    expect(result.error.code).toBe("INVALID_CONFIRMATION");
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("rejects an expired confirmation", async () => {
    const tools = createAgentTools(user, { conversationId: "c1", approved: true });
    const preview = await (tools.preview_order as any).execute({}, {});
    vi.mocked(one).mockImplementation(async (sql: string) => {
      if (sql.includes("FROM confirmations WHERE id =")) {
        return { ...successConfirmation(), expires_at: new Date(Date.now() - 1000).toISOString() } as any;
      }
      if (sql.includes("FROM confirmations WHERE user_id")) {
        return { id: "cfm_1" } as any;
      }
      return null;
    });
    const result = await (tools.place_order as any).execute({ confirmationId: preview.confirmationId }, {});
    expect(result.error.code).toBe("CONFIRMATION_EXPIRED");
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("allows preview followed by explicit approval", async () => {
    const tools = createAgentTools(user, { conversationId: "c1", approved: true, approvalText: "Yes, please go ahead" });
    const preview = await (tools.preview_order as any).execute({}, {});
    vi.mocked(one).mockImplementation(async (sql: string) => {
      if (sql.includes("FROM confirmations WHERE id =")) {
        return successConfirmation() as any;
      }
      if (sql.includes("FROM confirmations WHERE user_id")) {
        return { id: "cfm_1" } as any;
      }
      return null;
    });
    const result = await (tools.place_order as any).execute({ confirmationId: preview.confirmationId }, {});
    expect(result.id).toBe("TW-1");
    expect(placeOrder).toHaveBeenCalled();
  });

  it("places across instances when the database confirmation is valid", async () => {
    const instanceA = createAgentTools(user, { conversationId: "c1", approved: true, approvalText: "Yes, please go ahead" });
    const preview = await (instanceA.preview_order as any).execute({}, {});
    vi.mocked(one).mockImplementation(async (sql: string, params?: any[]) => {
      if (sql.includes("FROM confirmations WHERE id =")) {
        return successConfirmation() as any;
      }
      if (sql.includes("FROM confirmations WHERE user_id")) {
        return { id: "cfm_1" } as any;
      }
      return null;
    });
    const instanceB = createAgentTools(user, { conversationId: "c1", approved: true, approvalText: "Yes, please go ahead" });
    const result = await (instanceB.place_order as any).execute({ confirmationId: preview.confirmationId }, {});
    expect(result.id).toBe("TW-1");
    expect(placeOrder).toHaveBeenCalled();
  });

  it("invalidates an earlier preview after a cart mutation", async () => {
    const tools = createAgentTools(user, { conversationId: "c1", approved: true, approvalText: "Yes, please go ahead" });
    const preview = await (tools.preview_order as any).execute({}, {});
    await (tools.add_to_cart as any).execute({ restaurantId: "R1", items: [{ dishId: "D1", quantity: 1 }] }, {});
    vi.mocked(one).mockImplementation(async (sql: string) => {
      if (sql.includes("FROM confirmations WHERE id =")) {
        return { ...successConfirmation(), expires_at: new Date(Date.now() - 1000).toISOString() } as any;
      }
      if (sql.includes("FROM confirmations WHERE user_id")) {
        return { id: "cfm_1" } as any;
      }
      return null;
    });
    const result = await (tools.place_order as any).execute({ confirmationId: preview.confirmationId }, {});
    expect(result.error.code).toBe("CONFIRMATION_EXPIRED");
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("invalidates an earlier preview across instances after a cart mutation", async () => {
    const instanceA = createAgentTools(user, { conversationId: "c1", approved: true, approvalText: "Yes, please go ahead" });
    const preview = await (instanceA.preview_order as any).execute({}, {});
    await (instanceA.add_to_cart as any).execute({ restaurantId: "R1", items: [{ dishId: "D1", quantity: 1 }] }, {});
    vi.mocked(one).mockImplementation(async (sql: string) => {
      if (sql.includes("FROM confirmations WHERE id =")) {
        return { ...successConfirmation(), expires_at: new Date(Date.now() - 1000).toISOString() } as any;
      }
      if (sql.includes("FROM confirmations WHERE user_id")) {
        return { id: "cfm_1" } as any;
      }
      return null;
    });
    const instanceB = createAgentTools(user, { conversationId: "c1", approved: true, approvalText: "Yes, please go ahead" });
    const result = await (instanceB.place_order as any).execute({ confirmationId: preview.confirmationId }, {});
    expect(result.error.code).toBe("CONFIRMATION_EXPIRED");
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("rejects a confirmation from another conversation", async () => {
    const first = createAgentTools(user, { conversationId: "c1", approved: true, approvalText: "Yes, please go ahead" });
    const preview = await (first.preview_order as any).execute({}, {});
    const second = createAgentTools(user, { conversationId: "c2", approved: true, approvalText: "Yes, please go ahead" });
    const result = await (second.place_order as any).execute({ confirmationId: preview.confirmationId }, {});
    expect(result.error.code).toBe("INVALID_CONFIRMATION");
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("rejects a confirmation from another user", async () => {
    const first = createAgentTools(user, { conversationId: "c1", approved: true, approvalText: "Yes, please go ahead" });
    const preview = await (first.preview_order as any).execute({}, {});
    vi.mocked(one).mockImplementation(async (sql: string, params?: any[]) => {
      if (sql.includes("FROM confirmations WHERE id =")) {
        if (!params || params[1] !== user.id) return null;
        return successConfirmation() as any;
      }
      if (sql.includes("FROM confirmations WHERE user_id")) {
        return { id: "cfm_1" } as any;
      }
      return null;
    });
    const second = createAgentTools(otherUser, { conversationId: "c1", approved: true, approvalText: "Yes, please go ahead" });
    const result = await (second.place_order as any).execute({ confirmationId: preview.confirmationId }, {});
    expect(result.error.code).toBe("INVALID_CONFIRMATION");
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("rejects a used confirmation", async () => {
    const tools = createAgentTools(user, { conversationId: "c1", approved: true, approvalText: "Yes, please go ahead" });
    const preview = await (tools.preview_order as any).execute({}, {});
    vi.mocked(one).mockImplementation(async (sql: string) => {
      if (sql.includes("FROM confirmations WHERE id =")) {
        return { ...successConfirmation(), used_at: new Date().toISOString(), order_id: "TW-OLD" } as any;
      }
      if (sql.includes("FROM confirmations WHERE user_id")) {
        return { id: "cfm_1" } as any;
      }
      return null;
    });
    const result = await (tools.place_order as any).execute({ confirmationId: preview.confirmationId }, {});
    expect(result.error.code).toBe("CONFIRMATION_USED");
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("rejects a non-latest confirmation", async () => {
    const tools = createAgentTools(user, { conversationId: "c1", approved: true, approvalText: "Yes, please go ahead" });
    const preview = await (tools.preview_order as any).execute({}, {});
    vi.mocked(one).mockImplementation(async (sql: string) => {
      if (sql.includes("FROM confirmations WHERE id =")) {
        return successConfirmation() as any;
      }
      if (sql.includes("FROM confirmations WHERE user_id")) {
        return { id: "cfm_other" } as any;
      }
      return null;
    });
    const result = await (tools.place_order as any).execute({ confirmationId: preview.confirmationId }, {});
    expect(result.error.code).toBe("INVALID_CONFIRMATION");
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("requires explicit acknowledgement for totals above 2000", async () => {
    const tools = createAgentTools(user, { conversationId: "c1", approved: true, approvalText: "Yes, please go ahead" });
    const result = await (tools.preview_order as any).execute({ acknowledgeOver2000: true }, {});
    expect(result.error.code).toBe("CONFIRMATION_REQUIRED");
    expect(previewOrder).not.toHaveBeenCalledWith(user, { acknowledgeOver2000: true });
  });

  it("rejects placement of an unacknowledged high-total confirmation", async () => {
    vi.mocked(previewOrder).mockResolvedValue({
      confirmationId: "cfm_1",
      expiresAt: future,
      requiresExplicitConfirmation: false,
      reasons: [],
      summary: { total: 2500 },
      message: "Preview ready",
    } as any);
    const tools = createAgentTools(user, { conversationId: "c1", approved: true, approvalText: "Yes, please go ahead" });
    const preview = await (tools.preview_order as any).execute({}, {});
    vi.mocked(one).mockImplementation(async (sql: string) => {
      if (sql.includes("FROM confirmations WHERE id =")) {
        return { ...successConfirmation(), total: 2500, over_2000: true, acknowledged_over_2000: false } as any;
      }
      if (sql.includes("FROM confirmations WHERE user_id")) {
        return { id: "cfm_1" } as any;
      }
      return null;
    });
    const result = await (tools.place_order as any).execute({ confirmationId: preview.confirmationId }, {});
    expect(result.error.code).toBe("CONFIRMATION_REQUIRED");
    expect(placeOrder).not.toHaveBeenCalled();
  });

  it("allows exactly one concurrent placement", async () => {
    const tools = createAgentTools(user, { conversationId: "c1", approved: true, approvalText: "Yes, please go ahead" });
    const preview = await (tools.preview_order as any).execute({}, {});
    let calls = 0;
    vi.mocked(placeOrder).mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return { id: "TW-1", status: "PLACED" } as any;
      throw new AppError("CONFIRMATION_USED", "This confirmation id has already been used.");
    });
    vi.mocked(one).mockImplementation(async (sql: string) => {
      if (sql.includes("FROM confirmations WHERE id =")) {
        return successConfirmation() as any;
      }
      if (sql.includes("FROM confirmations WHERE user_id")) {
        return { id: "cfm_1" } as any;
      }
      return null;
    });
    const [a, b] = await Promise.all([
      (tools.place_order as any).execute({ confirmationId: preview.confirmationId }, {}),
      (tools.place_order as any).execute({ confirmationId: preview.confirmationId }, {}),
    ]);
    const successes = [a, b].filter((r: any) => r?.id === "TW-1").length;
    expect(successes).toBe(1);
  });

  it("treats cart edits as non-approval", () => {
    expect(isExplicitApproval("change the quantity to two")).toBe(false);
    expect(isExplicitApproval("Yes, please go ahead and place the order.")).toBe(true);
  });

  it("recognizes an explicit acknowledgement of a total above ₹2,000", () => {
    expect(
      isHighTotalAcknowledgement("Yes, I understand the total is above ₹2,000. Please go ahead and place the order."),
    ).toBe(true);
    expect(isExplicitApproval("Yes, I understand the total is above ₹2,000. Please go ahead and place the order.")).toBe(true);
  });

  it("rejects an ambiguous approval for a high total", () => {
    expect(isHighTotalAcknowledgement("Yes")).toBe(false);
    expect(isHighTotalAcknowledgement("Okay")).toBe(false);
  });

  it("rejects a high-total acknowledgement that also requests a cart edit", () => {
    expect(isHighTotalAcknowledgement("Yes, the total is above ₹2,000, but make it two.")).toBe(false);
    expect(isHighTotalAcknowledgement("Yes, above 2000, add a drink.")).toBe(false);
  });
});