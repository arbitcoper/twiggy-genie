import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { GenieAgent } from "../src/agent/genie.js";
import { CONFIG } from "../src/config.js";
import { DataStore } from "../src/db/store.js";
import { OrderSimulator } from "../src/lib/order-simulator.js";
import { createApp } from "../src/server.js";
import { CommerceService } from "../src/services/commerce.js";
import type { UserProfile } from "../src/types.js";

function setup() {
  const db = new DataStore({ persist: false });
  const sim = new OrderSimulator(db);
  const commerce = new CommerceService(db, sim);
  const agent = new GenieAgent(db, commerce);

  const makeUser = (overrides: Partial<UserProfile> = {}): UserProfile => {
    const u: UserProfile = {
      id: `usr_fix_${Math.random().toString(36).slice(2, 8)}`,
      email: `fix_${Math.random().toString(36).slice(2, 8)}@example.com`,
      name: "Fix Test User",
      passwordHash: "",
      diet: "veg",
      allergens: [],
      city: "Bengaluru",
      address: "MG Road, Bengaluru",
      lat: 12.9716,
      lng: 77.5946,
      budget: 5000,
      isEvalUser: true,
      pastOrderDishIds: [],
      createdAt: new Date().toISOString(),
      ...overrides,
    };
    db.users.set(u.id, u);
    return u;
  };

  return { db, sim, commerce, agent, makeUser };
}

function mockGemini(
  turns: Array<Array<{ text?: string; functionCall?: { name: string; args?: Record<string, unknown> } }>>
) {
  let i = 0;
  const origKey = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;

  (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-key";
  (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
  globalThis.fetch = (async () => {
    const parts = turns[Math.min(i++, turns.length - 1)];
    return new Response(
      JSON.stringify({ candidates: [{ content: { role: "model", parts } }] }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  return () => {
    globalThis.fetch = origFetch;
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origKey;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
  };
}

test("Fix 1: approval calling preview_order with same/normalized address reuses preview and places 1 order", async () => {
  for (const scenario of [
    { profileAddr: "MG Road, Bengaluru", previewAddr: "MG Road, Bengaluru", repeatAddr: "MG Road, Bengaluru" },
    { profileAddr: "MG Road, Bengaluru", previewAddr: "MG Road, Bengaluru", repeatAddr: "  mg road,   bengaluru. " },
    { profileAddr: "MG Road, Bengaluru", previewAddr: "Electronic City, Bengaluru", repeatAddr: "  electronic city,  bengaluru " },
  ]) {
    const { db, agent, commerce, makeUser, sim } = setup();
    const user = makeUser({ address: scenario.profileAddr, budget: 1000 });
    commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
    const p1 = commerce.previewOrder(user, scenario.previewAddr);
    db.confirmations.get(p1.confirmation_id)!.presented = true;

    const restore = mockGemini([
      [{ functionCall: { name: "preview_order", args: { delivery_address: scenario.repeatAddr } } }],
      [{ functionCall: { name: "place_order", args: { confirmation_id: p1.confirmation_id } } }],
      [{ text: "Order placed!" }],
    ]);
    try {
      const res = await agent.run(user, [
        { role: "user", content: "preview" },
        { role: "assistant", content: "Ready to confirm." },
        { role: "user", content: "yes" },
      ]);
      const orders = commerce.listOrders(user).orders;
      assert.equal(orders.length, 1, `Expected 1 order for ${scenario.repeatAddr}`);
      assert.equal(orders[0].deliveryAddress, scenario.previewAddr);
      assert.equal(res.toolTrace.find((t) => t.tool === "place_order")?.ok, true);
    } finally {
      restore();
      sim.stopAll();
    }
  }
});

test("Fix 1b: changing actual delivery address on approval creates fresh preview and leaves 0 orders", async () => {
  const { db, agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ address: "MG Road, Bengaluru", budget: 1000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const p1 = commerce.previewOrder(user, "MG Road, Bengaluru");
  db.confirmations.get(p1.confirmation_id)!.presented = true;

  const restore = mockGemini([
    [{ functionCall: { name: "preview_order", args: { delivery_address: "Indiranagar, Bengaluru" } } }],
    [{ functionCall: { name: "place_order", args: { confirmation_id: "cfm_new" } } }],
    [{ text: "Updated preview for Indiranagar. Please confirm." }],
  ]);
  try {
    const res = await agent.run(user, [
      { role: "user", content: "preview" },
      { role: "assistant", content: "Ready." },
      { role: "user", content: "Actually deliver to Indiranagar, Bengaluru" },
    ]);
    assert.equal(commerce.listOrders(user).orders.length, 0);
    assert.ok(res.pendingConfirmation?.confirmationId);
    assert.notEqual(res.pendingConfirmation?.confirmationId, p1.confirmation_id);
  } finally {
    restore();
    sim.stopAll();
  }
});

test("Fix 2: app guarantees visible ₹2,521 second-confirmation prompt even if provider omits it", async () => {
  const { db, agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ budget: 5000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 7 }); // ₹2,521
  const p = commerce.previewOrder(user);
  db.confirmations.get(p.confirmation_id)!.presented = true;

  // Turn 1 approval: mocked Gemini replies only "Thanks for your response." (NO second prompt!)
  const firstHistory = [
    { role: "user" as const, content: "preview" },
    { role: "assistant" as const, content: "Ready for ₹2,521." },
    { role: "user" as const, content: "Yes, confirm" },
  ];
  const restore1 = mockGemini([
    [
      {
        functionCall: {
          name: "place_order",
          args: {
            confirmation_id: p.confirmation_id,
            second_confirmation_id: p.second_confirmation_id!,
          },
        },
      },
    ],
    [{ text: "Thanks for your response." }],
  ]);
  try {
    const r1 = await agent.run(user, firstHistory);
    assert.equal(commerce.listOrders(user).orders.length, 0);
    assert.match(r1.reply, /2,521|2521/);
    assert.match(r1.reply, /second/i);
    assert.equal(r1.pendingConfirmation?.confirmationId, p.confirmation_id);
    assert.equal(db.confirmations.get(p.confirmation_id)!.secondPromptPresented, false);
    assert.equal(r1.pendingConfirmation?.secondConfirmationAckRequired, true);
    commerce.ackSecondConfirmation(user, p.confirmation_id, 1);
    assert.equal(db.confirmations.get(p.confirmation_id)!.secondPromptPresented, true);
  } finally {
    restore1();
  }

  // Simulate interrupted response where secondPromptPresented=false -> later "yes" MUST stay at 0 orders
  db.confirmations.get(p.confirmation_id)!.secondPromptPresented = false;
  const restoreInterrupted = mockGemini([
    [
      {
        functionCall: {
          name: "place_order",
          args: {
            confirmation_id: p.confirmation_id,
            second_confirmation_id: p.second_confirmation_id!,
          },
        },
      },
    ],
    [{ text: "Waiting for second prompt." }],
  ]);
  try {
    await agent.run(user, [
      ...firstHistory,
      { role: "assistant", content: "Interrupted..." },
      { role: "user", content: "yes" },
    ]);
    assert.equal(commerce.listOrders(user).orders.length, 0);
  } finally {
    restoreInterrupted();
  }

  // Restore secondPromptPresented=true and send valid second approval -> exactly 1 order
  db.confirmations.get(p.confirmation_id)!.secondPromptPresented = true;
  const restore2 = mockGemini([
    [
      {
        functionCall: {
          name: "place_order",
          args: {
            confirmation_id: p.confirmation_id,
            second_confirmation_id: p.second_confirmation_id!,
          },
        },
      },
    ],
    [{ text: "Order placed!" }],
  ]);
  try {
    await agent.run(user, [
      ...firstHistory,
      { role: "assistant", content: "Second confirmation required for ₹2,521." },
      { role: "user", content: "Yes, place the order" },
    ]);
    assert.equal(commerce.listOrders(user).orders.length, 1);
  } finally {
    restore2();
    sim.stopAll();
  }
});

test("Fix 3: official MCP SDK receives actionable isError payloads without -32602", async () => {
  const { app, simulator } = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: ["peanuts"], city: "Bengaluru", budget: 5000 }),
    });
    const { token } = (await tokRes.json()) as { token: string };

    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    const client = new Client({ name: "qa-sdk-test", version: "1.0.0" });
    await client.connect(transport);

    const parseError = (res: Awaited<ReturnType<typeof client.callTool>>) => {
      assert.equal(res.isError, true);
      const txt = (res.content as Array<{ text?: string }>)[0]?.text ?? "{}";
      return JSON.parse(txt) as {
        ok: boolean;
        code: string;
        error: string;
        details?: { second_confirmation_id?: string } | null;
      };
    };

    // Allergen conflict (nonveg D0002 or peanut dish)
    const { store } = await import("../src/db/store.js");
    const peanutDish = [...store.dishes.values()].find((d) => {
      const r = store.restaurants.get(d.restaurant_id);
      return r?.is_open && d.veg_type === "veg" && d.allergens.includes("peanut");
    })!;
    const allergenErr = parseError(
      await client.callTool({ name: "add_to_cart", arguments: { dish_id: peanutDish.id, quantity: 1 } })
    );
    assert.equal(allergenErr.code, "ALLERGEN_CONFLICT");

    // Add 7x D0001 -> ₹2,521 payable
    const addOk = await client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001", quantity: 7 } });
    assert.notEqual(addOk.isError, true);

    const prevRes = await client.callTool({ name: "preview_order", arguments: {} });
    assert.notEqual(prevRes.isError, true);
    const prev = prevRes.structuredContent as {
      confirmation_id: string;
      second_confirmation_id: string | null;
      total: number;
    };
    assert.equal(prev.total, 2521);
    assert.equal(prev.second_confirmation_id, null);

    // First approval call records stage 1 and returns SECOND_CONFIRMATION_REQUIRED with proof (NOT -32602!)
    const missing2 = parseError(
      await client.callTool({ name: "place_order", arguments: { confirmation_id: prev.confirmation_id } })
    );
    assert.equal(missing2.code, "SECOND_CONFIRMATION_REQUIRED");
    assert.ok(missing2.details?.second_confirmation_id);

    // Separate second approval supplying both codes places 1 order
    const placedRes = await client.callTool({
      name: "place_order",
      arguments: {
        confirmation_id: prev.confirmation_id,
        second_confirmation_id: missing2.details!.second_confirmation_id!,
      },
    });
    assert.notEqual(placedRes.isError, true);
    const orderId = (placedRes.structuredContent as { order: { orderId: string } }).order.orderId;

    // Reuse -> CONFIRMATION_USED
    const reuseErr = parseError(
      await client.callTool({
        name: "place_order",
        arguments: {
          confirmation_id: prev.confirmation_id,
          second_confirmation_id: missing2.details!.second_confirmation_id!,
        },
      })
    );
    assert.equal(reuseErr.code, "CONFIRMATION_USED");

    // Expired confirmation -> CONFIRMATION_EXPIRED
    await client.callTool({ name: "add_to_cart", arguments: { dish_id: "D0001", quantity: 1 } });
    const expPrev = (await client.callTool({ name: "preview_order", arguments: {} })).structuredContent as {
      confirmation_id: string;
    };
    store.confirmations.get(expPrev.confirmation_id)!.expiresAt = Date.now() - 1000;
    const expErr = parseError(
      await client.callTool({ name: "place_order", arguments: { confirmation_id: expPrev.confirmation_id } })
    );
    assert.equal(expErr.code, "CONFIRMATION_EXPIRED");

    // Clean up order
    await client.callTool({ name: "cancel_order", arguments: { order_id: orderId } });
    await client.close();
  } finally {
    simulator.stopAll();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Fix 2b: high-value 1st approval calling only preview_order still advances and prompts 2nd confirm", async () => {
  const { db, agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ budget: 5000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 7 }); // ₹2,521
  const p = commerce.previewOrder(user);
  db.confirmations.get(p.confirmation_id)!.presented = true;

  const firstHistory = [
    { role: "user" as const, content: "preview" },
    { role: "assistant" as const, content: "Ready for ₹2,521." },
    { role: "user" as const, content: "yes" },
  ];

  // Turn 1: Gemini only calls preview_order (no place_order!) and omits "second" wording
  const r1Mock = mockGemini([
    [{ functionCall: { name: "preview_order", args: {} } }],
    [{ text: "This order is ₹2,521." }],
  ]);
  try {
    const r1 = await agent.run(user, firstHistory);
    assert.equal(commerce.listOrders(user).orders.length, 0);
    assert.equal(db.confirmations.get(p.confirmation_id)!.approvalStage, 1);
    assert.equal(db.confirmations.get(p.confirmation_id)!.secondPromptPresented, false);
    assert.equal(r1.pendingConfirmation?.secondConfirmationAckRequired, true);
    commerce.ackSecondConfirmation(user, p.confirmation_id, 1);
    assert.match(r1.reply, /second/i);
    assert.equal(r1.pendingConfirmation?.confirmationId, p.confirmation_id);
  } finally {
    r1Mock();
  }

  // Turn 2: separate "yes, confirm the order" places exactly 1 order
  const r2Mock = mockGemini([
    [{ functionCall: { name: "place_order", args: { confirmation_id: p.confirmation_id } } }],
    [{ text: "Order placed!" }],
  ]);
  try {
    await agent.run(user, [
      ...firstHistory,
      { role: "assistant", content: "Second confirmation required for ₹2,521." },
      { role: "user", content: "yes, confirm the order" },
    ]);
    assert.equal(commerce.listOrders(user).orders.length, 1);
  } finally {
    r2Mock();
    sim.stopAll();
  }
});
