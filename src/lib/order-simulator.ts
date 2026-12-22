import { EventEmitter } from "node:events";
import { CONFIG } from "../config.js";
import type { DataStore } from "../db/store.js";
import type { Order, OrderStatus } from "../types.js";

const ORDER_SEQUENCE: OrderStatus[] = [
  "PLACED",
  "ACCEPTED",
  "PREPARING",
  "OUT_FOR_DELIVERY",
  "DELIVERED",
];

const STATUS_NOTES: Record<OrderStatus, string> = {
  PLACED: "Order received by Twiggy.",
  ACCEPTED: "Restaurant accepted your order.",
  PREPARING: "Kitchen is freshly preparing your dishes.",
  OUT_FOR_DELIVERY: "Delivery partner has picked up your order.",
  DELIVERED: "Order delivered. Enjoy your meal!",
  CANCELLED: "Order was cancelled.",
};

export class OrderSimulator extends EventEmitter {
  private timers = new Map<string, NodeJS.Timeout>();

  constructor(private readonly dataStore: DataStore) {
    super();
  }

  public start(orderId: string, intervalMs = CONFIG.orderSimIntervalMs): void {
    this.stop(orderId);
    if (intervalMs <= 0) return;

    const timer = setInterval(() => {
      const order = this.dataStore.orders.get(orderId);
      if (!order || order.status === "CANCELLED" || order.status === "DELIVERED") {
        this.stop(orderId);
        return;
      }
      const idx = ORDER_SEQUENCE.indexOf(order.status);
      if (idx === -1 || idx >= ORDER_SEQUENCE.length - 1) {
        this.stop(orderId);
        return;
      }
      const nextStatus = ORDER_SEQUENCE[idx + 1];
      this.transition(order, nextStatus);
      if (nextStatus === "DELIVERED") {
        this.stop(orderId);
      }
    }, intervalMs);

    // Don't block Node process exit during tests
    timer.unref();
    this.timers.set(orderId, timer);
  }

  public stop(orderId: string): void {
    const existing = this.timers.get(orderId);
    if (existing) {
      clearInterval(existing);
      this.timers.delete(orderId);
    }
  }

  public transition(order: Order, nextStatus: OrderStatus, note?: string): void {
    const now = new Date().toISOString();
    order.status = nextStatus;
    order.updatedAt = now;
    order.timeline.push({
      status: nextStatus,
      at: now,
      note: note ?? STATUS_NOTES[nextStatus],
    });
    this.dataStore.persist();
    this.emit("order:update", order);
  }

  public stopAll(): void {
    for (const timer of this.timers.values()) {
      clearInterval(timer);
    }
    this.timers.clear();
  }
}
