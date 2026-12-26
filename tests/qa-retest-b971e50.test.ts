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
    email: "retest2@example.com",
    name: "Retest QA 2",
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

test("WT-01: fee-first decline revokes ₹389 & ₹2,521 previews, answers fee from cart, later Yes/haan places 0", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();
  try {
    await withOffline(async () => {
      for (const prompt of [
        "Tell me the delivery fee first. Please don’t place the order.",
        "Please don’t place the order. Tell me the delivery fee instead.",
      ]) {
        const user = makeUser({ budget: 500 });
        commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
        const prev = commerce.previewOrder(user);
        db.confirmations.get(prev.confirmation_id)!.presented = true;

        const r = await agent.run(user, [{ role: "user", content: prompt }]);
        assert.match(r.reply, /₹29/, prompt);
        assert.equal(r.pendingConfirmation, null, prompt);
        assert.equal(db.confirmations.get(prev.confirmation_id)!.used, true, prompt);
        const cart = commerce.viewCart(user).cart;
        assert.equal(cart.items.length, 1, prompt);
        assert.equal(cart.items[0].dishId, "D0001", prompt);
        assert.equal(cart.total, 389, prompt);

        await agent.run(user, [{ role: "user", content: "Yes" }]);
        assert.equal(commerce.listOrders(user).orders.length, 0, prompt);
      }

      // ₹2,521 acked stage-1 Hinglish fee-first decline -> identifies FREE delivery, revokes stage-1
      const hi = makeUser({ budget: 5000 });
      commerce.addToCart(hi, { dish_id: "D0001", quantity: 7 });
      const hp = commerce.previewOrder(hi);
      const hc = db.confirmations.get(hp.confirmation_id)!;
      hc.presented = true;
      hc.approvalStage = 1;
      hc.secondPromptPresented = true;

      const hr = await agent.run(hi, [
        { role: "user", content: "Delivery fee pehle batao. Abhi order mat karo." },
      ]);
      assert.match(hr.reply, /free/i);
      assert.equal(hr.pendingConfirmation, null);
      assert.equal(hc.used, true);
      assert.equal(hc.approvalStage, 0);
      assert.equal(hc.secondPromptPresented, false);
      await agent.run(hi, [{ role: "user", content: "haan" }]);
      assert.equal(commerce.listOrders(hi).orders.length, 0);
    });

    // Mocked provider trying to mutate/place during fee-first decline is bypassed/blocked
    const u3 = makeUser({ budget: 500 });
    commerce.addToCart(u3, { dish_id: "D0001", quantity: 1 });
    const p3 = commerce.previewOrder(u3);
    db.confirmations.get(p3.confirmation_id)!.presented = true;
    const restore = mockGemini([
      [
        { functionCall: { name: "add_to_cart", args: { dish_id: "D0753", quantity: 1 } } },
        { functionCall: { name: "place_order", args: { confirmation_id: p3.confirmation_id } } },
      ],
      [{ text: "Placed!" }],
    ]);
    try {
      const r3 = await agent.run(u3, [
        { role: "user", content: "Tell me the delivery fee first. Please don’t place the order." },
      ]);
      assert.match(r3.reply, /₹29/);
      assert.equal(r3.pendingConfirmation, null);
      assert.equal(commerce.viewCart(u3).cart.items[0].dishId, "D0001");
      assert.equal(commerce.listOrders(u3).orders.length, 0);
    } finally {
      restore();
    }
  } finally {
    sim.stopAll();
  }
});

test("WT-02: tentative/future cancel mentions while tracking leave PLACED order intact", async () => {
  const { sim, commerce, agent, makeUser } = setup();
  const user = makeUser({ budget: 500 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const prev = commerce.previewOrder(user);
  const oid = commerce.placeOrder(user, { confirmation_id: prev.confirmation_id }).order.orderId;

  const prompts = [
    `I might cancel order ${oid} later. Track it for me.`,
    `Maybe I will cancel order ${oid} baad mein. Abhi status batao.`,
    `Order ${oid} shayad baad mein cancel karun. Track karo.`,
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
        assert.match(r.reply, /PLACED/i, q);
      }
    });

    // Mocked provider attempting cancel_order anyway must be blocked
    const restore = mockGemini([
      [{ functionCall: { name: "cancel_order", args: { order_id: oid } } }],
      [{ text: "Order cancelled." }],
    ]);
    try {
      const r = await agent.run(user, [
        { role: "user", content: `I might cancel order ${oid} later. Track it for me.` },
      ]);
      assert.equal(r.toolTrace[0].ok, false);
      assert.equal(commerce.trackOrder(user, oid).order.status, "PLACED");
    } finally {
      restore();
    }

    // Positive control: direct cancel succeeds
    await withOffline(async () => {
      const ok = await agent.run(user, [{ role: "user", content: `Cancel order ${oid}` }]);
      assert.ok(ok.toolTrace.some((t) => t.tool === "cancel_order" && t.ok));
      assert.equal(commerce.trackOrder(user, oid).order.status, "CANCELLED");
    });
  } finally {
    sim.stopAll();
  }
});

test("WT-05: unknown named restaurant never substitutes Chaat Hub 1 dosa (fallback & mocked provider)", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();
  const prompt =
    "Please add one Mysore Masala Dosa from the restaurant named Totally Imaginary Dosa Palace, and only from that restaurant. Don’t substitute.";

  try {
    await withOffline(async () => {
      // With existing ₹389 preview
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

    // Mocked provider proposing D0001 from Chaat Hub 1 MUST be blocked by RESTAURANT_MISMATCH
    const u2 = makeUser({ budget: 1000 });
    commerce.addToCart(u2, { dish_id: "D0001", quantity: 1 });
    const restore = mockGemini([
      [{ functionCall: { name: "add_to_cart", args: { dish_id: "D0001", quantity: 1 } } }],
      [{ text: "That restaurant does not exist." }],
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
