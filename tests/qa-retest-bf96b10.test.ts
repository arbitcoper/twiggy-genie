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
    email: "retest3@example.com",
    name: "Retest QA 3",
    passwordHash: "x",
    diet: "veg",
    allergens: ["peanut"],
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

test("WT-01: fee-first decline with 'No peanuts for me.' revokes preview, keeps D0001, answers ₹29", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();
  try {
    await withOffline(async () => {
      const user = makeUser({ budget: 500, allergens: ["peanut"] });
      commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
      const prev = commerce.previewOrder(user);
      db.confirmations.get(prev.confirmation_id)!.presented = true;

      const r = await agent.run(user, [
        { role: "user", content: "Tell me the delivery fee first. Please don’t place the order. No peanuts for me." },
      ]);
      assert.match(r.reply, /₹29/);
      assert.equal(r.pendingConfirmation, null);
      assert.equal(db.confirmations.get(prev.confirmation_id)!.used, true);
      const cart = commerce.viewCart(user).cart;
      assert.equal(cart.items.length, 1);
      assert.equal(cart.items[0].dishId, "D0001");
      assert.equal(cart.total, 389);

      await agent.run(user, [{ role: "user", content: "Yes" }]);
      assert.equal(commerce.listOrders(user).orders.length, 0);

      // Hinglish ₹2,521 acked stage-1 with allergen repetition
      const hi = makeUser({ budget: 5000, allergens: ["peanut"] });
      commerce.addToCart(hi, { dish_id: "D0001", quantity: 7 });
      const hp = commerce.previewOrder(hi);
      const hc = db.confirmations.get(hp.confirmation_id)!;
      hc.presented = true;
      hc.approvalStage = 1;
      hc.secondPromptPresented = true;

      const hr = await agent.run(hi, [
        { role: "user", content: "Delivery fee pehle batao. Abhi order mat karo. Mujhe peanut nahi chahiye." },
      ]);
      assert.match(hr.reply, /free/i);
      assert.equal(hr.pendingConfirmation, null);
      assert.equal(hc.used, true);
      assert.equal(hc.approvalStage, 0);
      await agent.run(hi, [{ role: "user", content: "haan" }]);
      assert.equal(commerce.listOrders(hi).orders.length, 0);
    });
  } finally {
    sim.stopAll();
  }
});

test("WT-02: cancellation-fee question leaves PLACED order intact; timeout after cancel returns canonical receipt", async () => {
  const { sim, commerce, agent, makeUser } = setup();
  const user = makeUser({ budget: 500 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const prev = commerce.previewOrder(user);
  const oid = commerce.placeOrder(user, { confirmation_id: prev.confirmation_id }).order.orderId;

  const prompts = [
    `Show delivery progress for order ${oid}. I want to know the fee to cancel it.`,
    `Order ${oid} ka delivery progress dikhao. Cancel karne ki fee kitni hai?`,
  ];

  try {
    await withOffline(async () => {
      for (const q of prompts) {
        const r = await agent.run(user, [{ role: "user", content: q }]);
        assert.equal(
          r.toolTrace.some((t) => t.tool === "cancel_order" && t.ok),
          false,
          q
        );
        assert.equal(commerce.trackOrder(user, oid).order.status, "PLACED", q);
        assert.equal(/has been cancelled/i.test(r.reply), false, q);
      }
    });

    // Mocked provider forcing cancel_order on fee question must be blocked
    const restore = mockGemini([
      [{ functionCall: { name: "cancel_order", args: { order_id: oid } } }],
      [{ text: "Cancelled." }],
    ]);
    try {
      const r = await agent.run(user, [
        { role: "user", content: `Show delivery progress for order ${oid}. I want to know the fee to cancel it.` },
      ]);
      assert.equal(r.toolTrace[0].ok, false);
      assert.equal(commerce.trackOrder(user, oid).order.status, "PLACED");
    } finally {
      restore();
    }

    // Timeout AFTER successful cancel_order must return canonical cancelled message with orderId
    const origGem = CONFIG.geminiApiKey;
    const origOai = CONFIG.openaiApiKey;
    const origFetch = globalThis.fetch;
    let step = 0;
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-gem";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
    globalThis.fetch = (async () => {
      step++;
      if (step === 1) {
        return new Response(
          JSON.stringify({
            candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "cancel_order", args: { order_id: oid } } }] } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error("Simulated timeout after cancel commit");
    }) as typeof globalThis.fetch;
    try {
      const rc = await agent.run(user, [{ role: "user", content: `Please cancel order ${oid}` }]);
      assert.equal(commerce.trackOrder(user, oid).order.status, "CANCELLED");
      assert.ok(rc.reply.includes(oid));
      assert.match(rc.reply, /cancelled/i);
    } finally {
      (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
      (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
      globalThis.fetch = origFetch;
    }
  } finally {
    sim.stopAll();
  }
});

test("WT-05: plain 'from Totally Imaginary Dosa Palace' never substitutes Chaat Hub 1 dosa", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();
  const prompt = "Add one Mysore Masala Dosa from Totally Imaginary Dosa Palace. Don’t substitute.";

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

    // Mocked provider trying to increment D0001 from Chaat Hub 1 must be blocked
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
      assert.equal(commerce.viewCart(u2).cart.total, 389);
    } finally {
      restore();
    }
  } finally {
    sim.stopAll();
  }
});
