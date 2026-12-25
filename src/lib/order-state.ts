/**
 * Order-status freshness helpers for the chat.
 *
 * Problem this solves: the model sees the whole chat history, including old
 * track_order results. When the real order has advanced, the model can copy the
 * old status (for example PREPARING) while the order panel shows the new one
 * (for example OUT_FOR_DELIVERY).
 *
 * Two guarantees:
 *  1. The system prompt carries a live order block, read from the database at
 *     the start of the turn. It is the only current status.
 *  2. Earlier order-state tool output is replaced with a stale marker before it
 *     is sent to the model, so there is no old status to copy.
 *
 * The live read is a normal read: it uses the same simulator step as the order
 * panel. It never advances an order twice and never writes an extra status.
 */
import type { User } from "./auth";
import { trackOrder } from "./commerce";
import { AppError } from "./errors";

export type LiveOrderSnapshot = {
  orderId: string;
  status: string;
  minutesRemaining: number;
  restaurantName: string | null;
  placedAt: string;
};

/** Tools whose output contains an order status that can go stale. */
export const ORDER_STATE_TOOLS = [
  "track_order",
  "place_order",
  "cancel_order",
  "list_orders",
] as const;

export type OrderStateTool = (typeof ORDER_STATE_TOOLS)[number];

/** Replacement output for an old order snapshot. */
export const STALE_ORDER_OUTPUT = {
  stale: true,
  note:
    "Past order snapshot, removed for freshness. Do not quote this status. " +
    "Call track_order to read the live status.",
} as const;

export function formatOrderStatus(status: string): string {
  return status.toLowerCase().replace(/_/g, " ");
}

type TrackedOrderLike = {
  id: string;
  status: string;
  minutesRemaining: number;
  placedAt: string;
  restaurant: { name: string } | null;
};

export function toSnapshot(view: TrackedOrderLike): LiveOrderSnapshot {
  return {
    orderId: view.id,
    status: view.status,
    minutesRemaining: view.minutesRemaining,
    restaurantName: view.restaurant?.name ?? null,
    placedAt: view.placedAt,
  };
}

/**
 * Reads the live order for this user when the chat turn starts.
 * Returns null when the user has no order yet.
 */
export async function readLiveOrder(user: User, orderId?: string): Promise<LiveOrderSnapshot | null> {
  try {
    return toSnapshot(await trackOrder(user, orderId));
  } catch (err) {
    if (err instanceof AppError && err.code === "NOT_FOUND") return null;
    throw err;
  }
}

/** System-prompt section with the current status. Empty string when no order. */
export function buildLiveOrderBlock(snapshot: LiveOrderSnapshot | null): string {
  if (!snapshot) return "";
  const remaining =
    snapshot.status === "CANCELLED" || snapshot.status === "DELIVERED"
      ? "closed"
      : `about ${snapshot.minutesRemaining} min remaining`;
  return [
    "LIVE ORDER STATE (read from the database at the start of this turn — the only current order status):",
    `- Order id: ${snapshot.orderId}`,
    `- Status: ${snapshot.status} (${formatOrderStatus(snapshot.status)})`,
    `- Restaurant: ${snapshot.restaurantName ?? "unknown"}`,
    `- Time: ${remaining}`,
    "Rules for order status:",
    "- Use this status exactly when you talk about this order. Never copy a status from earlier chat messages or earlier tool output: those are past snapshots.",
    "- If the status here differs from what you said before, say that it changed and give the new status.",
    "- For minutes remaining, the timeline, or any other order question, call track_order in this turn and use only its result.",
  ].join("\n");
}

type MessageLike = {
  parts?: unknown[];
};

type PartLike = {
  type?: unknown;
  toolName?: unknown;
  output?: unknown;
  errorText?: unknown;
  [key: string]: unknown;
};

/** Maps a UI tool part to its tool name ("tool-track_order" -> "track_order"). */
export function toolNameFromPart(part: PartLike): string | null {
  if (part.type === "dynamic-tool") {
    return typeof part.toolName === "string" ? part.toolName : null;
  }
  if (typeof part.type !== "string" || !part.type.startsWith("tool-")) return null;
  return part.type.slice("tool-".length);
}

export function isOrderStateTool(name: string | null): name is OrderStateTool {
  return name !== null && (ORDER_STATE_TOOLS as readonly string[]).includes(name);
}

/**
 * Returns a copy of the messages where old order-status tool output is replaced
 * by STALE_ORDER_OUTPUT. The input is not changed, and other tool output is
 * kept as it is.
 */
export function pruneStaleOrderOutputs<T>(messages: T[]): T[] {
  return messages.map((message) => {
    const candidate = message as unknown as MessageLike;
    const existingParts = Array.isArray(candidate.parts) ? candidate.parts : null;
    if (!existingParts) return message;

    let changed = false;
    const parts = existingParts.map((raw) => {
      const part = raw as PartLike;
      if (!part || typeof part !== "object") return raw;
      if (!isOrderStateTool(toolNameFromPart(part))) return raw;
      if (part.output === undefined) return raw;

      changed = true;
      return {
        ...part,
        output: { ...STALE_ORDER_OUTPUT, tool: toolNameFromPart(part) },
        errorText: undefined,
      };
    });

    return changed ? ({ ...candidate, parts } as unknown as T) : message;
  });
}

/** Newest order snapshot inside a message list, if any. For diagnostics and tests. */
export function latestHistorySnapshot(messages: unknown[]): LiveOrderSnapshot | null {
  for (let m = messages.length - 1; m >= 0; m--) {
    const candidate = messages[m] as MessageLike | null | undefined;
    const parts = candidate?.parts;
    if (!Array.isArray(parts)) continue;
    for (let p = parts.length - 1; p >= 0; p--) {
      const part = parts[p] as PartLike;
      if (!part || typeof part !== "object") continue;
      if (toolNameFromPart(part) !== "track_order") continue;
      const output = part.output as Record<string, unknown> | null | undefined;
      if (!output || output.stale === true) continue;
      if (typeof output.id !== "string" || typeof output.status !== "string") continue;
      return {
        orderId: output.id,
        status: output.status,
        minutesRemaining: typeof output.minutesRemaining === "number" ? output.minutesRemaining : 0,
        restaurantName:
          output.restaurant && typeof output.restaurant === "object"
            ? ((output.restaurant as { name?: string }).name ?? null)
            : null,
        placedAt: typeof output.placedAt === "string" ? output.placedAt : "",
      };
    }
  }
  return null;
}
