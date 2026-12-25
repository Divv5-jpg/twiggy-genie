import { describe, it, expect, vi, beforeEach } from "vitest";

const { trackOrderMock } = vi.hoisted(() => ({ trackOrderMock: vi.fn() }));

vi.mock("../src/lib/commerce", () => ({
  trackOrder: trackOrderMock,
}));

import { buildSystemPrompt } from "../src/lib/agent-prompt";
import { AppError } from "../src/lib/errors";
import {
  STALE_ORDER_OUTPUT,
  buildLiveOrderBlock,
  latestHistorySnapshot,
  pruneStaleOrderOutputs,
  readLiveOrder,
  toSnapshot,
} from "../src/lib/order-state";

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

/** The exact bug: order O1 is out for delivery, but the chat history says preparing. */
const ORDER_ID = "order_O1";

const liveView = {
  id: ORDER_ID,
  status: "OUT_FOR_DELIVERY",
  restaurant: { id: "R1", name: "Spice Route", city: "Bengaluru" },
  minutesRemaining: 9,
  placedAt: new Date(Date.now() - 400_000).toISOString(),
};

const trackOrderOutput = (status: string, minutesRemaining: number) => ({
  id: ORDER_ID,
  status,
  restaurant: { id: "R1", name: "Spice Route", city: "Bengaluru" },
  items: [],
  minutesRemaining,
  timeline: [{ status: "PLACED", at: "2026-12-25T10:00:00.000Z" }],
  placedAt: "2026-12-25T10:00:00.000Z",
});

function historyWithPreparing() {
  return [
    { id: "m1", role: "user", parts: [{ type: "text", text: "order a dosa" }] },
    {
      id: "m2",
      role: "assistant",
      parts: [
        { type: "tool-place_order", toolCallId: "c1", state: "output-available", output: trackOrderOutput("PLACED", 40) },
        { type: "text", text: "Order placed." },
      ],
    },
    { id: "m3", role: "user", parts: [{ type: "text", text: "where is my order?" }] },
    {
      id: "m4",
      role: "assistant",
      parts: [
        {
          type: "tool-track_order",
          toolCallId: "c2",
          state: "output-available",
          output: trackOrderOutput("PREPARING", 32),
        },
        { type: "text", text: `${ORDER_ID} is PREPARING, about 32 minutes left.` },
      ],
    },
    { id: "m5", role: "user", parts: [{ type: "text", text: "any update?" }] },
  ];
}

beforeEach(() => {
  trackOrderMock.mockReset();
});

describe("order status freshness: prompt", () => {
  it("puts the live status in the system prompt for the same order id", () => {
    const snapshot = toSnapshot(liveView);
    const prompt = buildSystemPrompt(user, new Date("2026-12-25T10:06:40Z"), snapshot);

    expect(prompt).toContain("LIVE ORDER STATE");
    expect(prompt).toContain(`Order id: ${ORDER_ID}`);
    expect(prompt).toContain("Status: OUT_FOR_DELIVERY");
    expect(prompt).toContain("out for delivery");
    expect(prompt).not.toContain("PREPARING");
  });

  it("tells the model not to copy a status from earlier tool output", () => {
    const prompt = buildSystemPrompt(user, new Date(), toSnapshot(liveView));
    expect(prompt).toContain("Never copy a status from earlier chat messages or earlier tool output");
    expect(prompt).toContain("call track_order in this turn");
  });

  it("adds no live block when the user has no order", () => {
    const prompt = buildSystemPrompt(user, new Date(), null);
    expect(prompt).not.toContain("LIVE ORDER STATE");
    expect(buildLiveOrderBlock(null)).toBe("");
  });

  it("keeps the default prompt call working for evals", () => {
    const prompt = buildSystemPrompt(user, new Date());
    expect(prompt).toContain("You are Genie");
    expect(prompt).not.toContain("LIVE ORDER STATE");
  });
});

describe("order status freshness: history pruning", () => {
  it("removes the stale PREPARING snapshot before the model sees the history", () => {
    const history = historyWithPreparing();
    const pruned = pruneStaleOrderOutputs(history);

    const toolOutputs = (msgs: typeof history) =>
      JSON.stringify(
        msgs.flatMap((m) =>
          (m.parts ?? []).filter((p: any) => typeof p.type === "string" && p.type.startsWith("tool-")),
        ),
      );

    expect(toolOutputs(history)).toContain("PREPARING");
    expect(toolOutputs(pruned)).not.toContain("PREPARING");

    const trackPart = pruned[3].parts?.[0] as any;
    expect(trackPart.output).toMatchObject({ stale: true, tool: "track_order" });
    expect(trackPart.output.note).toBe(STALE_ORDER_OUTPUT.note);
    expect(latestHistorySnapshot(pruned)).toBeNull();
  });

  it("also removes the status from place_order and cancel_order output", () => {
    const history = historyWithPreparing();
    const pruned = pruneStaleOrderOutputs(history);
    const placePart = pruned[1].parts?.[0] as any;
    expect(placePart.output).toMatchObject({ stale: true, tool: "place_order" });
  });

  it("keeps non-order tool output and does not change the input", () => {
    const history = [
      {
        id: "m1",
        role: "assistant",
        parts: [
          {
            type: "tool-search_restaurants",
            toolCallId: "c9",
            state: "output-available",
            output: { restaurants: [{ id: "R1", name: "Spice Route" }] },
          },
        ],
      },
    ];
    const pruned = pruneStaleOrderOutputs(history);
    expect(pruned).toEqual(history);
    expect(pruned[0].parts?.[0]).toBe(history[0].parts[0]);
  });

  it("keeps the newest history snapshot readable before pruning", () => {
    // Proves the bug source: the raw history really does hold the older status.
    expect(latestHistorySnapshot(historyWithPreparing())).toMatchObject({
      orderId: ORDER_ID,
      status: "PREPARING",
    });
  });

  it("leaves a tool part without output unchanged", () => {
    const history = [
      { id: "m1", role: "assistant", parts: [{ type: "tool-track_order", toolCallId: "c1", state: "input-streaming" }] },
    ];
    expect(pruneStaleOrderOutputs(history)).toEqual(history);
  });
});

describe("readLiveOrder", () => {
  it("reads the live status once and maps it for the prompt", async () => {
    trackOrderMock.mockResolvedValueOnce(liveView);

    const snapshot = await readLiveOrder(user);

    expect(trackOrderMock).toHaveBeenCalledTimes(1);
    expect(trackOrderMock).toHaveBeenCalledWith(user, undefined);
    expect(snapshot).toEqual({
      orderId: ORDER_ID,
      status: "OUT_FOR_DELIVERY",
      minutesRemaining: 9,
      restaurantName: "Spice Route",
      placedAt: liveView.placedAt,
    });
  });

  it("returns null when the user has no order yet", async () => {
    trackOrderMock.mockRejectedValueOnce(new AppError("NOT_FOUND", "You have no orders yet."));
    await expect(readLiveOrder(user)).resolves.toBeNull();
  });

  it("rethrows unexpected errors", async () => {
    trackOrderMock.mockRejectedValueOnce(new AppError("INTERNAL", "boom"));
    await expect(readLiveOrder(user)).rejects.toMatchObject({ code: "INTERNAL" });
  });
});
