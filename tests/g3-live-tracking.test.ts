import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { CONFIG } from "../src/config.js";
import { createApp } from "../src/server.js";
import {
  buildModelMessages,
  createEmptyTrackingState,
  extractTrackedOrderIdsFromTrace,
  formatOrderStatusLabel,
  mergeOrderUpdate,
  reconcileOrders,
  registerTrackedOrder,
} from "../web/src/orderTracking.js";
import type { Cart, ChatMsg, Order, PendingConfirmation, ToolTraceEntry } from "../web/src/types.js";

function makeOrder(overrides: Partial<Order> = {}): Order {
  const status = overrides.status ?? "PLACED";
  const createdAt = overrides.createdAt ?? "2026-12-24T06:00:00.000Z";
  const updatedAt = overrides.updatedAt ?? createdAt;
  return {
    orderId: overrides.orderId ?? "ORD-TEST1",
    restaurantName: overrides.restaurantName ?? "Spice Hub 1",
    items: overrides.items ?? [],
    total: overrides.total ?? 389,
    deliveryAddress: overrides.deliveryAddress ?? "MG Road, Bengaluru",
    estimatedEtaMinutes: overrides.estimatedEtaMinutes ?? 38,
    status,
    timeline: overrides.timeline ?? [{ status, at: updatedAt, note: `Status is ${status}` }],
    createdAt,
    updatedAt,
  };
}

function startServer() {
  const { app, simulator } = createApp();
  const server = http.createServer(app);
  return new Promise<{
    baseUrl: string;
    simulator: typeof simulator;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        simulator,
        close: async () => {
          simulator.stopAll();
          await new Promise<void>((r) => server.close(() => r()));
        },
      });
    });
  });
}

async function readSseOrderEvents(
  url: string,
  token: string,
  count: number,
  timeoutMs = 5000
): Promise<{ events: Order[]; close: () => void }> {
  const controller = new AbortController();
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: controller.signal,
  });
  assert.equal(res.status, 200);
  assert.ok(res.body);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const events: Order[] = [];
  let buffer = "";
  const deadline = Date.now() + timeoutMs;

  while (events.length < count && Date.now() < deadline) {
    const readPromise = reader.read();
    const timeoutPromise = new Promise<{ done: true; value: undefined }>((resolve) =>
      setTimeout(() => resolve({ done: true, value: undefined }), Math.max(50, deadline - Date.now()))
    );
    const { done, value } = await Promise.race([readPromise, timeoutPromise]);
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      let event = "";
      let data = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data += line.slice(5).trim();
      }
      if (event === "order" && data) {
        events.push(JSON.parse(data) as Order);
      }
    }
  }

  return { events, close: () => controller.abort() };
}

test("G3: placed order gets one chat tracking card; shared state updates both views", () => {
  const trace: ToolTraceEntry[] = [
    {
      tool: "place_order",
      args: { confirmation_id: "cfm_abc" },
      resultSummary: "Order ORD-1001 placed successfully!",
      ok: true,
      durationMs: 2,
    },
    {
      tool: "track_order",
      args: { order_id: "ORD-1001" },
      resultSummary: "Order ORD-1001 status: PLACED",
      ok: true,
      durationMs: 1,
    },
  ];

  const ids = extractTrackedOrderIdsFromTrace(trace);
  assert.deepEqual(ids, ["ORD-1001"]);

  let state = createEmptyTrackingState();
  state.trackedOrders = registerTrackedOrder(state.trackedOrders, "ORD-1001", "a_1");
  // Tracking the same order again later keeps exactly one card
  state.trackedOrders = registerTrackedOrder(state.trackedOrders, "ORD-1001", "a_2");
  assert.equal(state.trackedOrders.length, 1);
  assert.equal(state.trackedOrders[0].anchorMsgId, "a_1");

  const placed = makeOrder({
    orderId: "ORD-1001",
    status: "PLACED",
    estimatedEtaMinutes: 35,
    updatedAt: "2026-12-24T06:00:00.000Z",
  });
  state.orders = mergeOrderUpdate(state.orders, placed);

  // Incoming SSE update
  const preparing = makeOrder({
    orderId: "ORD-1001",
    status: "PREPARING",
    estimatedEtaMinutes: 28,
    updatedAt: "2026-12-24T06:02:00.000Z",
    timeline: [
      { status: "PLACED", at: "2026-12-24T06:00:00.000Z", note: "Received" },
      { status: "ACCEPTED", at: "2026-12-24T06:01:00.000Z", note: "Accepted" },
      { status: "PREPARING", at: "2026-12-24T06:02:00.000Z", note: "Cooking" },
    ],
  });
  state.orders = mergeOrderUpdate(state.orders, preparing);

  // Both chat card and Orders panel read from state.orders
  const panelOrder = state.orders.find((o) => o.orderId === "ORD-1001");
  const chatOrder = state.orders.find((o) => o.orderId === state.trackedOrders[0].orderId);
  assert.ok(panelOrder && chatOrder);
  assert.equal(panelOrder.status, "PREPARING");
  assert.equal(chatOrder.status, "PREPARING");
  assert.equal(chatOrder.estimatedEtaMinutes, 28);
  assert.equal(formatOrderStatusLabel(chatOrder.status), "Preparing");
});

test("G3: two active orders update independently; duplicate and stale events are ignored", () => {
  let orders: Order[] = [];
  let tracked = registerTrackedOrder([], "ORD-A", "m_1");
  tracked = registerTrackedOrder(tracked, "ORD-B", "m_2");

  const orderAPlaced = makeOrder({
    orderId: "ORD-A",
    status: "PLACED",
    createdAt: "2026-12-24T06:00:00.000Z",
    updatedAt: "2026-12-24T06:00:00.000Z",
  });
  const orderBPlaced = makeOrder({
    orderId: "ORD-B",
    status: "PLACED",
    createdAt: "2026-12-24T06:01:00.000Z",
    updatedAt: "2026-12-24T06:01:00.000Z",
  });
  orders = mergeOrderUpdate(orders, orderAPlaced);
  orders = mergeOrderUpdate(orders, orderBPlaced);

  // Advance A to OUT_FOR_DELIVERY; B stays PLACED
  const orderAOut = makeOrder({
    orderId: "ORD-A",
    status: "OUT_FOR_DELIVERY",
    createdAt: "2026-12-24T06:00:00.000Z",
    updatedAt: "2026-12-24T06:05:00.000Z",
    timeline: [
      { status: "PLACED", at: "2026-12-24T06:00:00.000Z", note: "1" },
      { status: "ACCEPTED", at: "2026-12-24T06:02:00.000Z", note: "2" },
      { status: "PREPARING", at: "2026-12-24T06:03:00.000Z", note: "3" },
      { status: "OUT_FOR_DELIVERY", at: "2026-12-24T06:05:00.000Z", note: "4" },
    ],
  });
  orders = mergeOrderUpdate(orders, orderAOut);
  assert.equal(orders.find((o) => o.orderId === "ORD-A")?.status, "OUT_FOR_DELIVERY");
  assert.equal(orders.find((o) => o.orderId === "ORD-B")?.status, "PLACED");

  // Duplicate event for ORD-A leaves array reference and count unchanged
  const afterDup = mergeOrderUpdate(orders, orderAOut);
  assert.equal(afterDup, orders);
  assert.equal(afterDup.length, 2);
  assert.equal(tracked.length, 2);

  // Stale event trying to move ORD-A backward to ACCEPTED is ignored
  const staleA = makeOrder({
    orderId: "ORD-A",
    status: "ACCEPTED",
    createdAt: "2026-12-24T06:00:00.000Z",
    updatedAt: "2026-12-24T06:02:00.000Z",
  });
  const afterStale = mergeOrderUpdate(orders, staleA);
  assert.equal(afterStale, orders);
  assert.equal(afterStale.find((o) => o.orderId === "ORD-A")?.status, "OUT_FOR_DELIVERY");

  // Advance B independently to ACCEPTED
  const orderBAccepted = makeOrder({
    orderId: "ORD-B",
    status: "ACCEPTED",
    createdAt: "2026-12-24T06:01:00.000Z",
    updatedAt: "2026-12-24T06:06:00.000Z",
    timeline: [
      { status: "PLACED", at: "2026-12-24T06:01:00.000Z", note: "1" },
      { status: "ACCEPTED", at: "2026-12-24T06:06:00.000Z", note: "2" },
    ],
  });
  orders = mergeOrderUpdate(orders, orderBAccepted);
  assert.equal(orders.find((o) => o.orderId === "ORD-A")?.status, "OUT_FOR_DELIVERY");
  assert.equal(orders.find((o) => o.orderId === "ORD-B")?.status, "ACCEPTED");
});

test("G3: DELIVERED and CANCELLED are terminal; reconnect catches up missed events", () => {
  let orders: Order[] = [
    makeOrder({ orderId: "ORD-DEL", status: "PLACED", updatedAt: "2026-12-24T06:00:00.000Z" }),
    makeOrder({ orderId: "ORD-CAN", status: "PREPARING", updatedAt: "2026-12-24T06:01:00.000Z" }),
  ];

  // Server snapshot after missed events during reconnect
  const serverSnapshot: Order[] = [
    makeOrder({
      orderId: "ORD-DEL",
      status: "DELIVERED",
      updatedAt: "2026-12-24T06:10:00.000Z",
      timeline: [
        { status: "PLACED", at: "2026-12-24T06:00:00.000Z", note: "1" },
        { status: "DELIVERED", at: "2026-12-24T06:10:00.000Z", note: "Delivered!" },
      ],
    }),
    makeOrder({
      orderId: "ORD-CAN",
      status: "CANCELLED",
      updatedAt: "2026-12-24T06:05:00.000Z",
      timeline: [
        { status: "PREPARING", at: "2026-12-24T06:01:00.000Z", note: "1" },
        { status: "CANCELLED", at: "2026-12-24T06:05:00.000Z", note: "Cancelled by user" },
      ],
    }),
  ];

  orders = reconcileOrders(orders, serverSnapshot);
  assert.equal(orders.find((o) => o.orderId === "ORD-DEL")?.status, "DELIVERED");
  assert.equal(orders.find((o) => o.orderId === "ORD-CAN")?.status, "CANCELLED");
  assert.equal(formatOrderStatusLabel("DELIVERED"), "Delivered");
  assert.equal(formatOrderStatusLabel("CANCELLED"), "Cancelled");

  // Neither terminal state can regress from a stale event
  orders = mergeOrderUpdate(
    orders,
    makeOrder({ orderId: "ORD-DEL", status: "OUT_FOR_DELIVERY", updatedAt: "2026-12-24T06:15:00.000Z" })
  );
  orders = mergeOrderUpdate(
    orders,
    makeOrder({ orderId: "ORD-CAN", status: "DELIVERED", updatedAt: "2026-12-24T06:15:00.000Z" })
  );
  assert.equal(orders.find((o) => o.orderId === "ORD-DEL")?.status, "DELIVERED");
  assert.equal(orders.find((o) => o.orderId === "ORD-CAN")?.status, "CANCELLED");
});

test("G3: status updates leave model history, cart, and pending confirmation unchanged", () => {
  const messages: ChatMsg[] = [
    { id: "u_1", role: "user", content: "order paneer butter masala" },
    {
      id: "a_1",
      role: "assistant",
      content: "Order ORD-1001 placed!",
      pendingConfirmation: {
        confirmationId: "cfm_next",
        requiresSecondConfirmation: false,
        total: 250,
      } satisfies PendingConfirmation,
    },
  ];
  const cart: Cart = {
    userId: "u1",
    restaurantId: "R001",
    restaurantName: "Spice Hub 1",
    items: [],
    subtotal: 200,
    tax: 10,
    deliveryFee: 29,
    total: 239,
    estimatedEtaMinutes: 30,
  };
  const beforeModelHistory = buildModelMessages(messages);
  const beforeCart = JSON.stringify(cart);
  const beforePending = JSON.stringify(messages[1].pendingConfirmation);

  // Apply multiple SSE updates to shared order state
  let orders: Order[] = [makeOrder({ orderId: "ORD-1001", status: "PLACED" })];
  orders = mergeOrderUpdate(
    orders,
    makeOrder({ orderId: "ORD-1001", status: "ACCEPTED", updatedAt: "2026-12-24T06:01:00.000Z" })
  );
  orders = mergeOrderUpdate(
    orders,
    makeOrder({ orderId: "ORD-1001", status: "PREPARING", updatedAt: "2026-12-24T06:02:00.000Z" })
  );

  assert.equal(orders[0].status, "PREPARING");
  assert.deepEqual(buildModelMessages(messages), beforeModelHistory);
  assert.equal(JSON.stringify(cart), beforeCart);
  assert.equal(JSON.stringify(messages[1].pendingConfirmation), beforePending);
});

test("G3: live HTTP SSE pushes status progression, isolates accounts, and rejects unauth", async () => {
  const { baseUrl, simulator, close } = await startServer();
  const origInterval = CONFIG.orderSimIntervalMs;
  (CONFIG as { orderSimIntervalMs: number }).orderSimIntervalMs = 40;

  try {
    // Unauthenticated SSE request rejected
    const unauthRes = await fetch(`${baseUrl}/api/orders/stream/live`);
    assert.equal(unauthRes.status, 401);

    // Two isolated accounts
    const tokARes = await fetch(`${baseUrl}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 }),
    });
    const tokBRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 }),
    });
    const { token: tokenA } = (await tokARes.json()) as { token: string };
    const { token: tokenB } = (await tokBRes.json()) as { token: string };
    const headersA = { "Content-Type": "application/json", Authorization: `Bearer ${tokenA}` };

    // Start SSE listeners for both A and B before placing order A
    const streamAPromise = readSseOrderEvents(`${baseUrl}/api/orders/stream/live`, tokenA, 4, 3000);
    const streamBPromise = readSseOrderEvents(`${baseUrl}/api/orders/stream/live`, tokenB, 1, 400);

    // Place order as Account A
    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
    });
    const preview = (await (
      await fetch(`${baseUrl}/api/orders/preview`, { method: "POST", headers: headersA, body: "{}" })
    ).json()) as { confirmation_id: string };
    const placedRes = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers: headersA,
      body: JSON.stringify({ confirmation_id: preview.confirmation_id }),
    });
    assert.equal(placedRes.status, 201);
    const placed = (await placedRes.json()) as { order: Order };

    const [streamA, streamB] = await Promise.all([streamAPromise, streamBPromise]);
    streamA.close();
    streamB.close();

    // Account A received live status transitions in order
    assert.ok(streamA.events.length >= 2, `Expected >=2 SSE events for Account A, got ${streamA.events.length}`);
    assert.ok(streamA.events.every((e) => e.orderId === placed.order.orderId));
    assert.deepEqual(
      streamA.events.map((e) => e.status),
      ["ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"].slice(0, streamA.events.length)
    );

    // Account B never received Account A's order updates
    assert.equal(streamB.events.length, 0);

    // Sign-out / reconnect: clearing client state leaves nothing, and fetching server state catches up
    let clientState = createEmptyTrackingState();
    assert.equal(clientState.orders.length, 0);
    assert.equal(clientState.trackedOrders.length, 0);

    const listARes = await fetch(`${baseUrl}/api/orders`, { headers: headersA });
    const listA = (await listARes.json()) as { orders: Order[] };
    clientState.orders = reconcileOrders(clientState.orders, listA.orders);
    assert.equal(clientState.orders.length, 1);
    assert.equal(clientState.orders[0].orderId, placed.order.orderId);
    assert.equal(clientState.orders[0].status, "DELIVERED");

    const listBRes = await fetch(`${baseUrl}/api/orders`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });
    const listB = (await listBRes.json()) as { orders: Order[] };
    assert.equal(listB.orders.length, 0);
    simulator.stopAll();
  } finally {
    (CONFIG as { orderSimIntervalMs: number }).orderSimIntervalMs = origInterval;
    await close();
  }
});
