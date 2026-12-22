import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createApp } from "../src/server.js";

const REQUIRED_TOOLS = [
  "search_restaurants",
  "get_menu",
  "add_to_cart",
  "view_cart",
  "preview_order",
  "place_order",
  "track_order",
  "cancel_order",
];

async function startServer() {
  const { app, simulator } = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const close = () =>
    new Promise<void>((resolve) => {
      simulator.stopAll();
      server.close(() => resolve());
    });
  return { baseUrl, close };
}

async function mcpCall(baseUrl: string, token: string, method: string, params: unknown = {}) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
  });
  assert.equal(res.status, 200);
  return (await res.json()) as { result?: Record<string, unknown>; error?: Record<string, unknown> };
}

test("POST /api/eval/token creates isolated user and /mcp enforces auth", async () => {
  const { baseUrl, close } = await startServer();
  try {
    // Missing auth header must return 401
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(unauth.status, 401);

    // Eval token creation matches exact spec
    const tokenRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        diet: "veg",
        allergens: ["peanuts"],
        city: "Bengaluru",
        budget: 500,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const { token } = (await tokenRes.json()) as { token: string };
    assert.ok(token);

    // Verify all 8 exact MCP tools exist AND publish outputSchema
    const listRes = await mcpCall(baseUrl, token, "tools/list");
    const tools = (listRes.result?.tools as Array<{ name: string; inputSchema?: unknown; outputSchema?: unknown }>) ?? [];
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [...REQUIRED_TOOLS].sort());
    for (const tool of tools) {
      assert.ok(tool.inputSchema, `${tool.name} missing inputSchema`);
      assert.ok(tool.outputSchema, `${tool.name} missing outputSchema`);
    }

    // Call get_menu on R001
    const menuRes = await mcpCall(baseUrl, token, "tools/call", {
      name: "get_menu",
      arguments: { restaurant_id: "R001" },
    });
    const menuData = menuRes.result?.structuredContent as { restaurant: { id: string } };
    assert.equal(menuData.restaurant.id, "R001");

    // Call add_to_cart with D0001 (₹343 veg, no peanuts, fits ₹500 budget)
    const addRes = await mcpCall(baseUrl, token, "tools/call", {
      name: "add_to_cart",
      arguments: { dish_id: "D0001", quantity: 1 },
    });
    assert.notEqual(addRes.result?.isError, true);

    // Reject place_order without valid confirmation_id
    const badPlace = await mcpCall(baseUrl, token, "tools/call", {
      name: "place_order",
      arguments: { confirmation_id: "cfm_fake123" },
    });
    assert.equal(badPlace.result?.isError, true);

    // Preview order -> place order -> track -> cancel
    const previewRes = await mcpCall(baseUrl, token, "tools/call", {
      name: "preview_order",
      arguments: {},
    });
    const preview = previewRes.result?.structuredContent as { confirmation_id: string };
    assert.ok(preview.confirmation_id);

    const placeRes = await mcpCall(baseUrl, token, "tools/call", {
      name: "place_order",
      arguments: { confirmation_id: preview.confirmation_id },
    });
    const placed = placeRes.result?.structuredContent as { order: { orderId: string; status: string } };
    assert.equal(placed.order.status, "PLACED");

    const trackRes = await mcpCall(baseUrl, token, "tools/call", {
      name: "track_order",
      arguments: { order_id: placed.order.orderId },
    });
    const tracked = trackRes.result?.structuredContent as { order: { status: string } };
    assert.equal(tracked.order.status, "PLACED");

    const cancelRes = await mcpCall(baseUrl, token, "tools/call", {
      name: "cancel_order",
      arguments: { order_id: placed.order.orderId, reason: "test cleanup" },
    });
    const cancelled = cancelRes.result?.structuredContent as { order: { status: string } };
    assert.equal(cancelled.order.status, "CANCELLED");
  } finally {
    await close();
  }
});
