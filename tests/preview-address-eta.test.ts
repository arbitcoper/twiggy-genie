import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { GenieAgent } from "../src/agent/genie.js";
import { CONFIG, resolveAddressCoordinates } from "../src/config.js";
import { DataStore } from "../src/db/store.js";
import { OrderSimulator } from "../src/lib/order-simulator.js";
import { createApp } from "../src/server.js";
import { CommerceError, CommerceService } from "../src/services/commerce.js";
import type { UserProfile } from "../src/types.js";

function setup() {
  const db = new DataStore({ persist: false });
  const sim = new OrderSimulator(db);
  const commerce = new CommerceService(db, sim);
  const makeUser = (overrides: Partial<UserProfile> = {}): UserProfile => {
    const u: UserProfile = {
      id: `usr_eta_${Math.random().toString(36).slice(2, 8)}`,
      email: `eta_${Math.random().toString(36).slice(2, 8)}@example.com`,
      name: "ETA User",
      passwordHash: "",
      diet: "veg",
      allergens: [],
      city: "Bengaluru",
      address: "MG Road, Bengaluru",
      lat: 12.9716,
      lng: 77.5946,
      budget: 2000,
      isEvalUser: true,
      pastOrderDishIds: [],
      createdAt: new Date().toISOString(),
      ...overrides,
    };
    db.users.set(u.id, u);
    return u;
  };
  return { db, sim, commerce, makeUser };
}

test("Alternate-address preview computes ETA from preview address without mutating saved profile", () => {
  const { commerce, sim, makeUser } = setup();
  const mgUser = makeUser({ address: "MG Road, Bengaluru" });
  const ecCoords = resolveAddressCoordinates("Bengaluru", "Electronic City, Bengaluru");
  const ecProfileUser = makeUser({
    address: "Electronic City, Bengaluru",
    lat: ecCoords.lat,
    lng: ecCoords.lng,
  });

  // Baseline ETAs
  commerce.addToCart(mgUser, { dish_id: "D0001", quantity: 1 });
  const mgPreview = commerce.previewOrder(mgUser);

  commerce.addToCart(ecProfileUser, { dish_id: "D0001", quantity: 1 });
  const ecProfilePreview = commerce.previewOrder(ecProfileUser);
  assert.notEqual(mgPreview.estimated_eta_minutes, ecProfilePreview.estimated_eta_minutes);

  // Override preview address on MG Road profile to Electronic City
  const overridePreview = commerce.previewOrder(mgUser, "Electronic City, Bengaluru");
  assert.equal(overridePreview.delivery_address, "Electronic City, Bengaluru");
  assert.equal(overridePreview.estimated_eta_minutes, ecProfilePreview.estimated_eta_minutes);
  assert.notEqual(overridePreview.estimated_eta_minutes, mgPreview.estimated_eta_minutes);

  // Saved profile address & coords MUST remain unchanged!
  assert.equal(mgUser.address, "MG Road, Bengaluru");
  assert.equal(mgUser.lat, 12.9716);
  assert.equal(mgUser.lng, 77.5946);

  // Reject genuine address change on place_order
  assert.throws(
    () =>
      commerce.placeOrder(mgUser, {
        confirmation_id: overridePreview.confirmation_id,
        delivery_address: "Indiranagar, Bengaluru",
      }),
    (err: unknown) => err instanceof CommerceError && err.code === "ADDRESS_CHANGED"
  );
  assert.equal(commerce.listOrders(mgUser).orders.length, 0);

  // Place with formatting-equivalent address -> stores previewed address & previewed ETA
  const placed = commerce.placeOrder(mgUser, {
    confirmation_id: overridePreview.confirmation_id,
    delivery_address: "  electronic city,   bengaluru. ",
  });
  assert.equal(placed.order.deliveryAddress, "Electronic City, Bengaluru");
  assert.equal(placed.order.estimatedEtaMinutes, ecProfilePreview.estimated_eta_minutes);

  // Tracking returns the exact same ETA as the preview & stored order
  const tracked = commerce.trackOrder(mgUser, placed.order.orderId);
  assert.equal(tracked.order.estimatedEtaMinutes, ecProfilePreview.estimated_eta_minutes);
  assert.equal(tracked.order.deliveryAddress, "Electronic City, Bengaluru");

  // Profile still untouched after placement
  assert.equal(mgUser.address, "MG Road, Bengaluru");
  sim.stopAll();
});

test("Line-item ETA matches preview, reused preview, order, HTTP track, and MCP track_order", async () => {
  const { app, simulator } = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget: 2000 }),
    });
    const { token } = (await tokRes.json()) as { token: string };
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

    // Add D0001 (10m prep) and D0005 (30m prep) from R001
    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
    });
    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dish_id: "D0005", quantity: 1 }),
    });

    // Preview for Electronic City (profile remains MG Road)
    const preview = (await (
      await fetch(`${baseUrl}/api/orders/preview`, {
        method: "POST",
        headers,
        body: JSON.stringify({ delivery_address: "Electronic City, Bengaluru" }),
      })
    ).json()) as {
      confirmation_id: string;
      estimated_eta_minutes: number;
      items: Array<{ dishId: string; etaMinutes: number }>;
    };
    const pD1 = preview.items.find((i) => i.dishId === "D0001")!.etaMinutes;
    const pD5 = preview.items.find((i) => i.dishId === "D0005")!.etaMinutes;
    assert.ok(pD5 > pD1, "Expected slower prep dish (D0005) to have higher ETA than D0001");
    assert.equal(preview.estimated_eta_minutes, Math.max(pD1, pD5));

    // Place with formatting-equivalent address
    const placedRes = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        confirmation_id: preview.confirmation_id,
        delivery_address: "  electronic city,   bengaluru. ",
      }),
    });
    assert.equal(placedRes.status, 201);
    const { order } = (await placedRes.json()) as {
      order: { orderId: string; estimatedEtaMinutes: number; deliveryAddress: string; items: Array<{ dishId: string; etaMinutes: number }> };
    };
    assert.equal(order.estimatedEtaMinutes, preview.estimated_eta_minutes);
    assert.equal(order.items.find((i) => i.dishId === "D0001")!.etaMinutes, pD1);
    assert.equal(order.items.find((i) => i.dishId === "D0005")!.etaMinutes, pD5);

    // HTTP tracking matches
    const httpTrack = (await (
      await fetch(`${baseUrl}/api/orders/${order.orderId}`, { headers })
    ).json()) as { order: typeof order };
    assert.equal(httpTrack.order.estimatedEtaMinutes, preview.estimated_eta_minutes);
    assert.equal(httpTrack.order.items.find((i) => i.dishId === "D0001")!.etaMinutes, pD1);
    assert.equal(httpTrack.order.items.find((i) => i.dishId === "D0005")!.etaMinutes, pD5);

    // MCP track_order matches
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: "eta-sdk-test", version: "1.0.0" });
    await client.connect(transport);
    const mcpTrackRes = await client.callTool({ name: "track_order", arguments: { order_id: order.orderId } });
    const mcpOrder = (mcpTrackRes.structuredContent as { order: typeof order }).order;
    assert.equal(mcpOrder.estimatedEtaMinutes, preview.estimated_eta_minutes);
    assert.equal(mcpOrder.items.find((i) => i.dishId === "D0001")!.etaMinutes, pD1);
    assert.equal(mcpOrder.items.find((i) => i.dishId === "D0005")!.etaMinutes, pD5);
    await client.close();

    // Saved profile still MG Road
    const me = (await (await fetch(`${baseUrl}/api/auth/me`, { headers })).json()) as {
      user: { address: string };
    };
    assert.equal(me.user.address, "MG Road, Bengaluru");
  } finally {
    simulator.stopAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Reused preview during approval preserves alternate-address line-item ETAs", async () => {
  const { db, commerce, sim, makeUser } = setup();
  const agent = new GenieAgent(db, commerce);
  const user = makeUser({ address: "MG Road, Bengaluru" });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const preview = commerce.previewOrder(user, "Electronic City, Bengaluru");
  db.confirmations.get(preview.confirmation_id)!.presented = true;
  const expectedEta = preview.items[0].etaMinutes;

  const origKey = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;
  try {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-key";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ functionCall: { name: "preview_order", args: { delivery_address: "  electronic city, bengaluru " } } }],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as typeof fetch;

    const traceEtas: number[] = [];
    const origFormat = (agent as unknown as {
      formatPreviewFromConf: (u: UserProfile, c: unknown) => { items: Array<{ etaMinutes: number }> };
    }).formatPreviewFromConf.bind(agent);
    (agent as unknown as {
      formatPreviewFromConf: (u: UserProfile, c: unknown) => { items: Array<{ etaMinutes: number }> };
    }).formatPreviewFromConf = (u, c) => {
      const out = origFormat(u, c);
      traceEtas.push(out.items[0].etaMinutes);
      return out;
    };

    // Call format directly via agent execution (avoid looping infinitely by answering on call 2)
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      const parts =
        calls === 1
          ? [{ functionCall: { name: "preview_order", args: { delivery_address: "  electronic city, bengaluru " } } }]
          : [{ text: "Preview reused." }];
      return new Response(
        JSON.stringify({ candidates: [{ content: { role: "model", parts } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    await agent.run(user, [
      { role: "user", content: "preview" },
      { role: "assistant", content: "Ready." },
      { role: "user", content: "yes" },
    ]);
    assert.deepEqual(traceEtas, [expectedEta]);
  } finally {
    globalThis.fetch = origFetch;
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origKey;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    sim.stopAll();
  }
});
