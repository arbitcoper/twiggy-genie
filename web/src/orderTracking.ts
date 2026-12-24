import type { ChatMsg, Order, ToolTraceEntry } from "./types";

export const ORDER_STAGES = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
] as const;

export const ORDER_STATUS_RANK: Record<string, number> = {
  PLACED: 0,
  ACCEPTED: 1,
  PREPARING: 2,
  OUT_FOR_DELIVERY: 3,
  DELIVERED: 4,
  CANCELLED: 5,
};

export interface TrackedChatOrder {
  orderId: string;
  anchorMsgId: string;
}

export interface TrackingState {
  orders: Order[];
  trackedOrders: TrackedChatOrder[];
}

export function createEmptyTrackingState(): TrackingState {
  return { orders: [], trackedOrders: [] };
}

export function formatOrderStatusLabel(status: string): string {
  switch (status.toUpperCase()) {
    case "PLACED":
      return "Placed";
    case "ACCEPTED":
      return "Accepted";
    case "PREPARING":
      return "Preparing";
    case "OUT_FOR_DELIVERY":
      return "Out for Delivery";
    case "DELIVERED":
      return "Delivered";
    case "CANCELLED":
      return "Cancelled";
    default:
      return status.replace(/_/g, " ");
  }
}

function isTerminalStatus(status: string): boolean {
  return status === "DELIVERED" || status === "CANCELLED";
}

function parseTimestamp(value?: string): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Merges a single incoming order update (from SSE or REST) into the shared order list.
 * Rejects stale/backward status updates and leaves duplicate events as a no-op.
 */
export function mergeOrderUpdate(existing: Order[], incoming: Order): Order[] {
  if (!incoming || !incoming.orderId) return existing;

  const idx = existing.findIndex((o) => o.orderId === incoming.orderId);
  if (idx === -1) {
    return [incoming, ...existing];
  }

  const current = existing[idx];
  const currentRank = ORDER_STATUS_RANK[current.status] ?? -1;
  const incomingRank = ORDER_STATUS_RANK[incoming.status] ?? -1;

  // Terminal states (DELIVERED, CANCELLED) cannot regress or switch to an earlier status.
  if (isTerminalStatus(current.status) && incoming.status !== current.status) {
    return existing;
  }

  // Never move an order backward in status rank.
  if (incomingRank < currentRank) {
    return existing;
  }

  if (incomingRank === currentRank) {
    const currentTs = parseTimestamp(current.updatedAt);
    const incomingTs = parseTimestamp(incoming.updatedAt);
    const currentLen = current.timeline?.length ?? 0;
    const incomingLen = incoming.timeline?.length ?? 0;
    const etaChanged = current.estimatedEtaMinutes !== incoming.estimatedEtaMinutes;

    // Duplicate or older event for the same status -> ignore.
    if (incomingTs <= currentTs && incomingLen <= currentLen && !etaChanged) {
      return existing;
    }
  }

  const next = existing.slice();
  next[idx] = incoming;
  return next;
}

/**
 * Reconciles client orders with an authoritative server snapshot (e.g. on SSE reconnect).
 * Catches up missed events while still preventing regression from stale snapshots.
 */
export function reconcileOrders(existing: Order[], serverOrders: Order[]): Order[] {
  let merged = existing;
  for (const order of serverOrders) {
    merged = mergeOrderUpdate(merged, order);
  }
  const sorted = merged.slice().sort((a, b) => {
    const diff = parseTimestamp(b.createdAt) - parseTimestamp(a.createdAt);
    return diff !== 0 ? diff : a.orderId.localeCompare(b.orderId);
  });
  return sorted;
}

/**
 * Extracts order IDs placed or explicitly tracked during a chat turn from toolTrace.
 */
export function extractTrackedOrderIdsFromTrace(toolTrace: ToolTraceEntry[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const entry of toolTrace) {
    if (!entry.ok) continue;
    if (entry.tool !== "place_order" && entry.tool !== "track_order") continue;

    const summaryMatch = entry.resultSummary.match(/\b(ORD-[A-Z0-9-]+)\b/i);
    if (summaryMatch) {
      const id = summaryMatch[1].toUpperCase();
      if (!seen.has(id)) {
        seen.add(id);
        result.push(id);
      }
      continue;
    }

    if (entry.tool === "track_order" && typeof entry.args.order_id === "string") {
      const id = entry.args.order_id.trim().toUpperCase();
      if (id && !seen.has(id)) {
        seen.add(id);
        result.push(id);
      }
    }
  }

  return result;
}

/**
 * Registers an order for inline chat tracking anchored to a message.
 * Guarantees at most one tracking card per order ID.
 */
export function registerTrackedOrder(
  tracked: TrackedChatOrder[],
  orderId: string,
  anchorMsgId: string
): TrackedChatOrder[] {
  if (!orderId) return tracked;
  if (tracked.some((t) => t.orderId === orderId)) {
    return tracked;
  }
  return [...tracked, { orderId, anchorMsgId }];
}

/**
 * Builds clean user/assistant history for the model API.
 * Automatic live status updates stay out of the model message history.
 */
export function buildModelMessages(
  history: ChatMsg[]
): Array<{ role: "user" | "assistant"; content: string }> {
  return history
    .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .map((m) => ({ role: m.role, content: m.content }));
}
