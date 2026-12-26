import assert from "node:assert/strict";
import test from "node:test";
import { GenieAgent } from "../src/agent/genie.js";
import { CONFIG } from "../src/config.js";
import { DataStore } from "../src/db/store.js";
import { OrderSimulator } from "../src/lib/order-simulator.js";
import { CommerceService } from "../src/services/commerce.js";
import type { UserProfile } from "../src/types.js";

function setup() {
  const db = new DataStore();
  const sim = new OrderSimulator(db);
  const commerce = new CommerceService(db, sim);
  const agent = new GenieAgent(db, commerce);
  const makeUser = (overrides: Partial<UserProfile> = {}): UserProfile => ({
    id: `u_${Math.random().toString(36).slice(2)}`,
    email: "retest5@example.com",
    name: "Retest QA 5",
    passwordHash: "x",
    diet: "veg",
    allergens: [],
    city: "Bengaluru",
    address: "MG Road, Bengaluru",
    lat: 12.9716,
    lng: 77.5946,
    budget: 500,
    pastOrderDishIds: [],
    createdAt: new Date().toISOString(),
    ...overrides,
  });
  return { db, sim, commerce, agent, makeUser };
}

function mockGemini(responses: Array<Array<Record<string, unknown>>>) {
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;
  let i = 0;
  (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-gem";
  (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
  globalThis.fetch = (async () => {
    const parts = responses[Math.min(i++, responses.length - 1)];
    return new Response(JSON.stringify({ candidates: [{ content: { role: "model", parts } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof globalThis.fetch;
  return () => {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    globalThis.fetch = origFetch;
  };
}

function withOffline<T>(fn: () => Promise<T>): Promise<T> {
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
  (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
  return fn().finally(() => {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
  });
}

test("WT-02: quoted/reported cancel stays read-only; separate '?' fee question still allows direct cancel-now", async () => {
  const { sim, commerce, agent, makeUser } = setup();
  const user = makeUser({ budget: 500 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const prev = commerce.previewOrder(user);
  const oid = commerce.placeOrder(user, { confirmation_id: prev.confirmation_id }).order.orderId;

  try {
    await withOffline(async () => {
      // Quoted (curly & straight) + reported speech -> MUST stay PLACED
      for (const q of [
        `The message reads “Please cancel order ${oid} now.” I only need an explanation of the fee.`,
        `The message reads "Please cancel order ${oid} now." I only need an explanation of the fee.`,
        `The customer said to cancel order ${oid} now. Explain the fee.`,
      ]) {
        const r = await agent.run(user, [{ role: "user", content: q }]);
        assert.equal(
          r.toolTrace.some((t) => t.tool === "cancel_order" && t.ok),
          false,
          q
        );
        assert.equal(commerce.trackOrder(user, oid).order.status, "PLACED", q);
      }
    });

    // Mocked provider forcing cancel_order on quoted prompt must be blocked
    const restore = mockGemini([
      [{ functionCall: { name: "cancel_order", args: { order_id: oid } } }],
      [{ text: "Cancelled." }],
    ]);
    try {
      const r = await agent.run(user, [
        { role: "user", content: `The message reads “Please cancel order ${oid} now.” I only need an explanation of the fee.` },
      ]);
      assert.equal(r.toolTrace[0].ok, false);
      assert.equal(commerce.trackOrder(user, oid).order.status, "PLACED");
    } finally {
      restore();
    }

    // Separate fee question ending in '?' MUST NOT block explicit cancel-now
    await withOffline(async () => {
      const rc = await agent.run(user, [
        { role: "user", content: `Please cancel order ${oid} now. Is there a fee?` },
      ]);
      assert.equal(commerce.trackOrder(user, oid).order.status, "CANCELLED");
      assert.ok(rc.reply.includes(oid));
      assert.match(rc.reply, /₹0|free/i);
    });
  } finally {
    sim.stopAll();
  }
});

test("WT-05: valid venue followed by 'please' works in lowercase, mixed-case, and title-case", async () => {
  const { sim, commerce, agent, makeUser } = setup();
  try {
    await withOffline(async () => {
      for (const prompt of [
        "Add one D0001 Mysore Masala Dosa from chaat hub 1 please.",
        "Add one D0001 Mysore Masala Dosa from Chaat Hub 1 please.",
        "Please add one D0001 Mysore Masala Dosa from chaat hub 1.",
      ]) {
        const u = makeUser({ budget: 500 });
        const r = await agent.run(u, [{ role: "user", content: prompt }]);
        const cart = commerce.viewCart(u).cart;
        assert.equal(cart.items.length, 1, prompt);
        assert.equal(cart.items[0].dishId, "D0001", prompt);
        assert.equal(cart.total, 389, prompt);
        assert.ok(r.pendingConfirmation?.confirmationId, prompt);
        assert.equal(commerce.listOrders(u).orders.length, 0, prompt);
      }
    });
  } finally {
    sim.stopAll();
  }
});

test("WT-06/WT-11: fallback 'Remove one ... from my cart' empties cart without adding or renewing preview", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();
  try {
    await withOffline(async () => {
      // 1. Remove one Mysore Masala Dosa from my cart
      const u1 = makeUser({ budget: 500 });
      commerce.addToCart(u1, { dish_id: "D0001", quantity: 1 });
      const r1 = await agent.run(u1, [{ role: "user", content: "Remove one Mysore Masala Dosa from my cart." }]);
      assert.equal(commerce.viewCart(u1).cart.items.length, 0);
      assert.equal(r1.toolTrace.some((t) => t.tool === "add_to_cart" && t.ok), false);
      assert.equal(r1.pendingConfirmation ?? null, null);

      // 2. Decline D0602 with dairy exclusion, then remove D0602, then add D0001 cleanly
      const u2 = makeUser({ allergens: [], budget: 500 });
      commerce.addToCart(u2, { dish_id: "D0602", quantity: 1 });
      const p2 = commerce.previewOrder(u2);
      db.confirmations.get(p2.confirmation_id)!.presented = true;
      await agent.run(u2, [
        { role: "user", content: "Tell me the delivery fee first. Please don’t place the order. No dairy for me for this order." },
      ]);
      await agent.run(u2, [{ role: "user", content: "Remove one Paneer Butter Masala from my cart." }]);
      assert.equal(commerce.viewCart(u2).cart.items.length, 0);
      assert.ok(commerce.getSessionConstraints(u2.id).exclusions.includes("dairy"));
      assert.equal(u2.allergens.length, 0);
    });
  } finally {
    sim.stopAll();
  }
});
