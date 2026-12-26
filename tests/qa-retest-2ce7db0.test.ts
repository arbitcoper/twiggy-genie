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
    email: "retest4@example.com",
    name: "Retest QA 4",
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

test("WT-01/WT-06: mixed decline with NEW dairy exclusion blocks subsequent preview & placement of D0602", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();
  const user = makeUser({ allergens: [], budget: 500 });
  commerce.addToCart(user, { dish_id: "D0602", quantity: 1 }); // Paneer Butter Masala (dairy, ₹315)
  const prev = commerce.previewOrder(user);
  db.confirmations.get(prev.confirmation_id)!.presented = true;

  try {
    await withOffline(async () => {
      const r = await agent.run(user, [
        {
          role: "user",
          content: "Tell me the delivery fee first. Please don’t place the order. No dairy for me for this order.",
        },
      ]);
      assert.match(r.reply, /₹29/);
      assert.match(r.reply, /dairy/i);
      assert.equal(r.pendingConfirmation, null);
      assert.equal(db.confirmations.get(prev.confirmation_id)!.used, true);
      assert.ok(commerce.getSessionConstraints(user.id).exclusions.includes("dairy"));
      assert.equal(user.allergens.length, 0, "saved profile must not be mutated");

      // Next preview MUST be blocked for dairy
      const p2 = await agent.run(user, [{ role: "user", content: "Preview my current cart." }]);
      assert.equal(p2.pendingConfirmation ?? null, null);
      assert.match(p2.reply, /dairy/i);

      // Approval places 0 orders
      await agent.run(user, [{ role: "user", content: "Yes, please place the order." }]);
      assert.equal(commerce.listOrders(user).orders.length, 0);
    });
  } finally {
    sim.stopAll();
  }
});

test("WT-02: explicit cancel-now + fee question cancels order and reports orderId & ₹0 fee", async () => {
  const { sim, commerce, agent, makeUser } = setup();
  const user = makeUser({ budget: 500 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const prev = commerce.previewOrder(user);
  const oid = commerce.placeOrder(user, { confirmation_id: prev.confirmation_id }).order.orderId;

  try {
    await withOffline(async () => {
      const r = await agent.run(user, [
        { role: "user", content: `Please cancel order ${oid} now, and tell me whether there is a fee.` },
      ]);
      assert.equal(commerce.trackOrder(user, oid).order.status, "CANCELLED");
      assert.ok(r.reply.includes(oid));
      assert.match(r.reply, /₹0|free/i);
      assert.match(r.reply, /cancelled/i);
    });

    // Paired negative control: fee/progress inquiry stays PLACED
    commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
    const p2 = commerce.previewOrder(user);
    const oid2 = commerce.placeOrder(user, { confirmation_id: p2.confirmation_id }).order.orderId;
    await withOffline(async () => {
      const r2 = await agent.run(user, [
        { role: "user", content: `Show delivery progress for order ${oid2}. I want to know the fee to cancel it.` },
      ]);
      assert.equal(commerce.trackOrder(user, oid2).order.status, "PLACED");
      assert.equal(r2.toolTrace.some((t) => t.tool === "cancel_order" && t.ok), false);
    });
  } finally {
    sim.stopAll();
  }
});

test("WT-05: lowercase plain 'from totally imaginary dosa palace' never substitutes Chaat Hub 1 dosa", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();
  const prompt = "add one mysore masala dosa from totally imaginary dosa palace. don’t substitute.";

  try {
    await withOffline(async () => {
      const u1 = makeUser({ budget: 1000 });
      commerce.addToCart(u1, { dish_id: "D0001", quantity: 1 });
      const p1 = commerce.previewOrder(u1);
      db.confirmations.get(p1.confirmation_id)!.presented = true;

      const r1 = await agent.run(u1, [{ role: "user", content: prompt }]);
      const c1 = commerce.viewCart(u1).cart;
      assert.equal(c1.items.length, 1);
      assert.equal(c1.items[0].dishId, "D0001");
      assert.equal(c1.items[0].quantity, 1);
      assert.equal(c1.total, 389);
      assert.equal(r1.pendingConfirmation?.confirmationId, p1.confirmation_id);
      assert.match(r1.reply, /couldn't find|not found|doesn't exist/i);
    });

    // Mocked provider trying to add D0001 from Chaat Hub 1 must be blocked
    const u2 = makeUser({ budget: 1000 });
    commerce.addToCart(u2, { dish_id: "D0001", quantity: 1 });
    const restore = mockGemini([
      [{ functionCall: { name: "add_to_cart", args: { dish_id: "D0001", quantity: 1 } } }],
      [{ text: "Not found." }],
    ]);
    try {
      const r2 = await agent.run(u2, [{ role: "user", content: prompt }]);
      assert.equal(r2.toolTrace[0].ok, false);
      assert.equal(commerce.viewCart(u2).cart.items[0].quantity, 1);
    } finally {
      restore();
    }
  } finally {
    sim.stopAll();
  }
});
