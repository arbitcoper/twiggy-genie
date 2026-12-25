import assert from "node:assert/strict";
import test from "node:test";
import { GenieAgent, isUnambiguousApproval } from "../src/agent/genie.js";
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
    email: "qa@example.com",
    name: "QA Tester",
    passwordHash: "x",
    diet: "veg",
    allergens: [],
    city: "Bengaluru",
    address: "MG Road, Bengaluru",
    lat: 12.9716,
    lng: 77.5946,
    budget: 1200,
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

function withOfflineFallback<T>(fn: () => Promise<T>): Promise<T> {
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
  (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
  return fn().finally(() => {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
  });
}

test("WT-01: declining ₹389 preview (smart apostrophe) revokes it; later 'Yes' places 0 orders; fresh preview works", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();
  const user = makeUser({ budget: 500 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const prev = commerce.previewOrder(user);
  db.confirmations.get(prev.confirmation_id)!.presented = true;

  try {
    await withOfflineFallback(async () => {
      const dec = await agent.run(user, [{ role: "user", content: "No, don’t place it. Keep the cart for later" }]);
      assert.equal(dec.pendingConfirmation, null);
      assert.equal(db.confirmations.get(prev.confirmation_id)!.used, true);
      assert.equal(commerce.viewCart(user).cart.total, 389);

      await agent.run(user, [{ role: "user", content: "Haan, theek hai. Bas cart ka total batao" }]);
      assert.equal(commerce.listOrders(user).orders.length, 0);

      await agent.run(user, [{ role: "user", content: "Yes" }]);
      assert.equal(commerce.listOrders(user).orders.length, 0);
      assert.equal(commerce.viewCart(user).cart.items.length, 1);

      // Fresh preview allows checkout again
      const fresh = await agent.run(user, [{ role: "user", content: "Preview my current cart." }]);
      assert.ok(fresh.pendingConfirmation?.confirmationId);
      assert.notEqual(fresh.pendingConfirmation.confirmationId, prev.confirmation_id);
      await agent.run(user, [{ role: "user", content: "Yes, place this order." }]);
      assert.equal(commerce.listOrders(user).orders.length, 1);
    });
  } finally {
    sim.stopAll();
  }
});

test("WT-01: declining ₹2,521 at stage 1 (acked) revokes second approval; later 'haan' places 0 orders", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();
  const user = makeUser({ budget: 5000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 7 });
  const prev = commerce.previewOrder(user);
  const conf = db.confirmations.get(prev.confirmation_id)!;
  conf.presented = true;
  conf.approvalStage = 1;
  conf.secondPromptPresented = true;

  try {
    await withOfflineFallback(async () => {
      const dec = await agent.run(user, [
        { role: "user", content: "Nahi, abhi order mat karo. Cart mein rehne do." },
      ]);
      assert.equal(dec.pendingConfirmation, null);
      assert.equal(conf.used, true);
      assert.equal(conf.approvalStage, 0);
      assert.equal(conf.secondPromptPresented, false);

      // Fee question + haan -> 0 orders
      await agent.run(user, [{ role: "user", content: "What is the delivery fee?" }]);
      await agent.run(user, [{ role: "user", content: "haan" }]);
      assert.equal(commerce.listOrders(user).orders.length, 0);

      // Fresh chat with same sign-in + "Sure." -> 0 orders
      await agent.run(user, [{ role: "user", content: "Sure." }]);
      assert.equal(commerce.listOrders(user).orders.length, 0);
    });
  } finally {
    sim.stopAll();
  }
});

test("WT-02: negations, policy questions, and Hinglish never cancel an active order; explicit cancel works", async () => {
  const { sim, commerce, agent, makeUser } = setup();
  const user = makeUser({ budget: 500 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const prev = commerce.previewOrder(user);
  const placed = commerce.placeOrder(user, { confirmation_id: prev.confirmation_id });
  const oid = placed.order.orderId;

  try {
    await withOfflineFallback(async () => {
      for (const q of [
        `Do not cancel order ${oid}. Just tell me its current status.`,
        `What happens if I cancel order ${oid}? Just explain.`,
        `Order ${oid} cancel mat karo, bas status batao.`,
      ]) {
        const res = await agent.run(user, [{ role: "user", content: q }]);
        assert.equal(
          res.toolTrace.some((t) => t.tool === "cancel_order"),
          false,
          `must not call cancel_order for: ${q}`
        );
        assert.notEqual(commerce.trackOrder(user, oid).order.status, "CANCELLED", q);
      }

      // Even if a provider wrongly calls cancel_order on a negation, executeTool blocks it
      const restore = mockGemini([
        [{ functionCall: { name: "cancel_order", args: { order_id: oid } } }],
        [{ text: "I did not cancel it." }],
      ]);
      try {
        const r = await agent.run(user, [
          { role: "user", content: `Do not cancel order ${oid}. Just tell me its current status.` },
        ]);
        assert.equal(r.toolTrace[0].ok, false);
        assert.notEqual(commerce.trackOrder(user, oid).order.status, "CANCELLED");
      } finally {
        restore();
      }

      // Explicit positive cancel DOES cancel the eligible order
      const okCancel = await agent.run(user, [{ role: "user", content: `Cancel order ${oid}` }]);
      assert.ok(okCancel.toolTrace.some((t) => t.tool === "cancel_order" && t.ok));
      assert.equal(commerce.trackOrder(user, oid).order.status, "CANCELLED");
    });
  } finally {
    sim.stopAll();
  }
});

test("WT-11: savings calculation is read-only; remove-one never adds or overrides ₹1,200 budget", async () => {
  const { sim, commerce, agent, makeUser } = setup();
  const user = makeUser({ budget: 1200 });
  // 2x D0001 (₹343 ea = ₹686) + 1x D0005 (₹286) = ₹972 subtotal -> ₹1,021 payable
  commerce.addToCart(user, { dish_id: "D0001", quantity: 2 });
  commerce.addToCart(user, { dish_id: "D0005", quantity: 1 });
  assert.equal(commerce.viewCart(user).cart.total, 1021);

  try {
    await withOfflineFallback(async () => {
      // Hypothetical savings question (Hinglish & English) -> 0 writes, unchanged cart
      for (const q of [
        "Ek idli kam karne se kitna save hoga? Bas calculation batao, abhi kam mat karna.",
        "How much would I save if I removed an Idli Sambar? Only calculate the price and keep the cart.",
      ]) {
        const r = await agent.run(user, [{ role: "user", content: q }]);
        assert.equal(
          r.toolTrace.some((t) => ["add_to_cart", "set_cart_item_quantity", "preview_order", "place_order"].includes(t.tool)),
          false,
          q
        );
        assert.equal(commerce.viewCart(user).cart.total, 1021, q);
        assert.match(r.reply, /sav(e|ing)/i, q);
      }

      // Remove one Idli Sambar (with negated budget clause) -> removes D0005, keeps 2x D0001 (₹720), no budget override
      const edit = await agent.run(user, [
        {
          role: "assistant",
          content: "Adding another would bring your total to ₹1,321, which exceeds your budget of ₹1,200.",
        },
        { role: "user", content: "Please remove one Idli Sambar. Do not raise my budget or add anything." },
      ]);
      assert.equal(
        edit.toolTrace.some((t) => t.tool === "add_to_cart"),
        false
      );
      const cart = commerce.viewCart(user).cart;
      assert.equal(cart.items.length, 1);
      assert.equal(cart.items[0].dishId, "D0001");
      assert.equal(cart.items[0].quantity, 2);
      assert.equal(cart.total, 720);
      assert.equal(user.budget, 1200);
      assert.equal(commerce.getSessionConstraints(user.id).allowOverBudget, false);
      assert.equal(commerce.getSessionConstraints(user.id).approvedBudgetOverride, null);
      assert.equal(commerce.listOrders(user).orders.length, 0);
    });
  } finally {
    sim.stopAll();
  }
});

test("WT-04: natural English and Hinglish approval phrasings are accepted", () => {
  assert.equal(isUnambiguousApproval("Yes, place this order."), true);
  assert.equal(isUnambiguousApproval("Confirm kardo, order place karo."), true);
  assert.equal(isUnambiguousApproval("Yes, if it arrives in 20 min"), false);
  assert.equal(isUnambiguousApproval("No, don’t place it."), false);
});
