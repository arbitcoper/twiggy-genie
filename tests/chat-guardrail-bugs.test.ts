import assert from "node:assert/strict";
import test from "node:test";
import { GenieAgent } from "../src/agent/genie.js";
import { CONFIG } from "../src/config.js";
import { DataStore } from "../src/db/store.js";
import { OrderSimulator } from "../src/lib/order-simulator.js";
import { CommerceService } from "../src/services/commerce.js";
import type { UserProfile } from "../src/types.js";

function setup() {
  const db = new DataStore({ persist: false });
  const sim = new OrderSimulator(db);
  const commerce = new CommerceService(db, sim);
  const agent = new GenieAgent(db, commerce);
  const makeUser = (overrides: Partial<UserProfile> = {}): UserProfile => {
    const u: UserProfile = {
      id: `usr_cg_${Math.random().toString(36).slice(2, 8)}`,
      email: `cg_${Math.random().toString(36).slice(2, 8)}@example.com`,
      name: "Chat Guardrail User",
      passwordHash: "",
      diet: "veg",
      allergens: [],
      city: "Bengaluru",
      address: "MG Road, Bengaluru",
      lat: 12.9716,
      lng: 77.5946,
      budget: 500,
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

test("Transcript bug 1: LLM cannot unilaterally set allow_over_budget=true without user approval", async () => {
  const { agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ budget: 500 });

  const restore = mockGemini([
    [
      {
        functionCall: {
          name: "add_to_cart",
          args: { dish_id: "D0001", quantity: 2, allow_over_budget: true }, // ₹720 > ₹500
        },
      },
    ],
    [{ text: "Exceeds your ₹500 budget." }],
  ]);

  try {
    const res = await agent.run(user, [{ role: "user", content: "order 2 dosas" }]);
    assert.equal(res.toolTrace[0].ok, false);
    assert.match(res.toolTrace[0].resultSummary, /BUDGET_EXCEEDED/);
    assert.equal(commerce.viewCart(user).cart.items.length, 0);
  } finally {
    restore();
    sim.stopAll();
  }
});

test("Transcript bug 2: 'confirm order' blocks LLM add_to_cart so cart never doubles", async () => {
  const { agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ budget: 10000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 2 });

  const restore = mockGemini([
    [
      {
        functionCall: {
          name: "add_to_cart",
          args: { dish_id: "D0001", quantity: 2 },
        },
      },
    ],
    [{ text: "Please confirm your existing cart." }],
  ]);

  try {
    const res = await agent.run(user, [{ role: "user", content: "confirm order" }]);
    assert.equal(res.toolTrace[0].ok, false);
    assert.match(res.toolTrace[0].resultSummary, /CART_MUTATION_ON_APPROVAL/);
    assert.equal(commerce.viewCart(user).cart.items[0].quantity, 2);
  } finally {
    restore();
    sim.stopAll();
  }
});

test("Transcript bug 3: 'clear cart' actually empties the cart instead of hallucinating", async () => {
  const { agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ budget: 10000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 5 });
  assert.equal(commerce.viewCart(user).cart.items[0].quantity, 5);

  const res = await agent.run(user, [{ role: "user", content: "clear cart" }]);
  assert.equal(commerce.viewCart(user).cart.items.length, 0);
  assert.equal(commerce.viewCart(user).cart.total, 0);
  assert.match(res.reply, /cleared/i);
  sim.stopAll();
});

test("Transcript bug 4: 'yes increase the budget' unlocks add_to_cart and preview_order while keeping 2nd confirm > ₹2,000", async () => {
  const { agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ budget: 500 });

  const restore = mockGemini([
    [{ functionCall: { name: "add_to_cart", args: { dish_id: "D0001", quantity: 7 } } }],
    [{ functionCall: { name: "preview_order", args: {} } }],
    [{ text: "Preview ready for ₹2,521." }],
  ]);

  try {
    const res = await agent.run(user, [{ role: "user", content: "yes increase the budget" }]);
    assert.equal(commerce.viewCart(user).cart.items[0].quantity, 7);
    assert.equal(res.pendingConfirmation?.total, 2521);
    assert.equal(res.pendingConfirmation?.requiresSecondConfirmation, true);
  } finally {
    restore();
    sim.stopAll();
  }
});

test("Transcript bug 5: 'proceed with order' directly after a budget-exceeded prompt unlocks override (not silently 20→4)", async () => {
  const { agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ budget: 500 });

  const restore = mockGemini([
    [{ functionCall: { name: "add_to_cart", args: { dish_id: "D0001", quantity: 5 } } }],
    [{ functionCall: { name: "preview_order", args: {} } }],
    [{ text: "Preview ready for 5x Mysore Masala Dosa." }],
  ]);

  try {
    const res = await agent.run(user, [
      { role: "user", content: "order 5 dosas" },
      {
        role: "assistant",
        content:
          "The total for 5 dosas would be ₹1,801, which exceeds your budget of ₹500. Would you like to proceed with this order, or reduce the quantity?",
      },
      { role: "user", content: "proceed with order" },
    ]);
    assert.equal(commerce.viewCart(user).cart.items[0].quantity, 5);
    assert.equal(res.pendingConfirmation?.total, 1801);
  } finally {
    restore();
    sim.stopAll();
  }
});

test("Transcript bug 6: bare '2000' budget reply replaces override cap, blocks duplicate add loops, and enforces max 50/dish", async () => {
  const { agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ budget: 500 });

  // 1. User says "2000" answering "What's the new budget?" after an unlimited override
  commerce.setSessionAllowOverBudget(user.id, true);
  const restore1 = mockGemini([
    [{ functionCall: { name: "add_to_cart", args: { dish_id: "D0001", quantity: 1 } } }], // ₹389 OK
    [{ functionCall: { name: "add_to_cart", args: { dish_id: "D0001", quantity: 1 } } }], // duplicate in same turn -> BLOCKED
    [{ text: "Updated." }],
  ]);
  try {
    const r = await agent.run(user, [
      { role: "user", content: "increase the budget" },
      { role: "assistant", content: "Sure! What's the new budget you'd like to set for this order?" },
      { role: "user", content: "2000" },
    ]);
    assert.equal(commerce.getSessionConstraints(user.id).maxTotal, 2000);
    assert.equal(commerce.getSessionConstraints(user.id).allowOverBudget, false);
    assert.equal(commerce.viewCart(user).cart.items[0].quantity, 1);
    assert.equal(r.toolTrace[1].ok, false);
    assert.match(r.toolTrace[1].resultSummary, /DUPLICATE_ADD_IN_TURN/);
  } finally {
    restore1();
  }

  // 2. Resulting quantity cap: 30 + 25 = 55 > 50 must be rejected cleanly
  const u2 = makeUser({ budget: 50000 });
  commerce.addToCart(u2, { dish_id: "D0001", quantity: 30 });
  assert.throws(() => commerce.addToCart(u2, { dish_id: "D0001", quantity: 25 }), /Maximum quantity per dish is 50/);
  assert.equal(commerce.viewCart(u2).cart.items[0].quantity, 30);
  sim.stopAll();
});

test("Transcript bug 7: 'adjust the quantity' keeps existing cart and never replaces with Fruit Custard", async () => {
  const { agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ budget: 2400 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 5 }); // ₹1,801 payable

  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  try {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "";

    const res = await agent.run(user, [{ role: "user", content: "adjust the quantity" }]);
    const cart = commerce.viewCart(user).cart;
    assert.equal(cart.items.length, 1);
    assert.equal(cart.items[0].dishId, "D0001");
    assert.equal(cart.items[0].quantity, 5);
    assert.match(res.reply, /What exact quantity/i);
    assert.match(res.reply, /Mysore Masala Dosa/i);
    assert.equal(/Fruit Custard/i.test(res.reply), false);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    sim.stopAll();
  }
});

test("Transcript bug 8: set_cart_item_quantity reduces cart cleanly while add_to_cart is blocked on reduce/adjust", async () => {
  const { agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ budget: 5000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 5 });

  const restore = mockGemini([
    [{ functionCall: { name: "add_to_cart", args: { dish_id: "D0001", quantity: 2 } } }], // wrong tool -> blocked
    [{ functionCall: { name: "set_cart_item_quantity", args: { dish_id: "D0001", quantity: 2 } } }], // right tool -> sets to 2
    [{ text: "Updated to 2x Mysore Masala Dosa." }],
  ]);

  try {
    const res = await agent.run(user, [{ role: "user", content: "adjust the quantity to keep under budget" }]);
    assert.equal(res.toolTrace[0].ok, false);
    assert.match(res.toolTrace[0].resultSummary, /USE_SET_QUANTITY/);
    assert.equal(res.toolTrace[1].ok, true);
    assert.equal(commerce.viewCart(user).cart.items[0].quantity, 2);
  } finally {
    restore();
    sim.stopAll();
  }
});

test("Transcript bug 9: 'yes' to increase-budget prompt with empty cart allows add_to_cart at proposed cap", async () => {
  const { agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ budget: 500 });
  commerce.setSessionBudgetCap(user.id, 100);

  const restore = mockGemini([
    [{ functionCall: { name: "add_to_cart", args: { dish_id: "D1375", quantity: 1 } } }],
    [{ text: "Added 1x Gulab Jamun (Combo) to your cart for ₹134 total." }],
  ]);

  try {
    const res = await agent.run(user, [
      { role: "user", content: "desert options under 100" },
      {
        role: "assistant",
        content:
          "I apologize, but adding the Gulab Jamun (₹100) would bring your total to ₹134 including taxes and delivery fees, which exceeds your ₹100 budget.\n\nWould you like to increase your budget to ₹150 to proceed with this order?",
      },
      { role: "user", content: "yes" },
    ]);

    assert.equal(res.toolTrace[0].tool, "add_to_cart");
    assert.equal(res.toolTrace[0].ok, true, res.toolTrace[0].resultSummary);
    assert.equal(commerce.getSessionConstraints(user.id).maxTotal, 150);
    assert.equal(user.budget, 500);
    const cart = commerce.viewCart(user).cart;
    assert.equal(cart.items.length, 1);
    assert.equal(cart.items[0].dishId, "D1375");
    assert.equal(cart.total, 134);
    assert.equal(commerce.listOrders(user).orders.length, 0);
  } finally {
    restore();
    sim.stopAll();
  }
});

test("Transcript bug 10: Hinglish 'haa' to ₹571 budget-increase prompt caps override at ₹571 (not unlimited)", async () => {
  const { agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ budget: 500 });
  // Empty cart -> reply "haa" to Hinglish budget increase prompt for ₹571
  const restore = mockGemini([
    [{ functionCall: { name: "add_to_cart", args: { dish_id: "D0001", quantity: 2 } } }], // ₹720 > ₹571
    [{ text: "₹720 exceeds the ₹571 approved cap." }],
  ]);

  try {
    const res = await agent.run(user, [
      { role: "user", content: "haa 571 bhi theek hai, confirm kar do" },
      {
        role: "assistant",
        content:
          "Aapka budget ₹500 hai aur ye order ₹571 ka ho raha hai. Kya main aapke budget ko ₹571 tak badha kar order confirm karun?",
      },
      { role: "user", content: "haa" },
    ]);

    assert.equal(res.toolTrace[0].tool, "add_to_cart");
    assert.equal(res.toolTrace[0].ok, false);
    assert.match(res.toolTrace[0].resultSummary, /approved cap of ₹571/);
    assert.equal(user.budget, 500);
    assert.equal(commerce.getSessionConstraints(user.id).approvedBudgetOverride, 571);
    assert.equal(commerce.getSessionConstraints(user.id).allowOverBudget, false);
    // An item costing ₹389 (<= ₹571) IS allowed under the approved override
    commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
    assert.equal(commerce.viewCart(user).cart.total, 389);
  } finally {
    restore();
    sim.stopAll();
  }
});

test("Transcript bug 11: Hinglish 'haa' unambiguously confirms presented preview; blocked place_order cannot claim success", async () => {
  const { agent, commerce, makeUser, sim, db } = setup();
  const user = makeUser({ budget: 1000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const prev = commerce.previewOrder(user);
  db.confirmations.get(prev.confirmation_id)!.presented = true;
  const restore1 = mockGemini([
    [{ functionCall: { name: "place_order", args: { confirmation_id: prev.confirmation_id } } }],
    [{ text: "Aapka order confirm ho gaya hai! Order place ho chuka hai." }],
  ]);

  try {
    // 1. Ambiguous message ("hmm maybe") where place_order is blocked -> reply MUST NOT claim order was placed
    const blockedRes = await agent.run(user, [
      { role: "assistant", content: `Preview ready: ${prev.confirmation_id}` },
      { role: "user", content: "hmm maybe" },
    ]);
    assert.equal(blockedRes.toolTrace[0].ok, false);
    assert.match(blockedRes.reply, /NOT placed/i);
    assert.equal(commerce.listOrders(user).orders.length, 0);
  } finally {
    restore1();
  }

  // 2. Hinglish "haa" on presented preview -> places exactly 1 order
  const restore2 = mockGemini([
    [{ functionCall: { name: "place_order", args: { confirmation_id: prev.confirmation_id } } }],
    [{ text: "Aapka order confirm ho gaya hai!" }],
  ]);

  try {
    const okRes = await agent.run(user, [
      { role: "assistant", content: `Preview ready: ${prev.confirmation_id}` },
      { role: "user", content: "haa" },
    ]);
    assert.equal(okRes.toolTrace[0].ok, true, okRes.toolTrace[0].resultSummary);
    assert.equal(commerce.listOrders(user).orders.length, 1);
  } finally {
    restore2();
    sim.stopAll();
  }
});

test("Transcript bug 12: 'yes' to ₹966 Pani Puri budget prompt caps override at ₹966 and blocks ₹3,602 dosa swap", async () => {
  const { agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ budget: 500 });
  const restore = mockGemini([
    [{ functionCall: { name: "add_to_cart", args: { dish_id: "D0001", quantity: 10 } } }],
    [{ text: "Sorry, ₹3,602 exceeds the ₹966 you approved." }],
  ]);

  try {
    const res = await agent.run(user, [
      {
        role: "assistant",
        content:
          "The total for 10 plates of Pani Puri would be ₹966 (including tax), which exceeds your budget of ₹500.\n\nWould you like to increase your budget to cover this, or would you prefer to order a smaller quantity?",
      },
      { role: "user", content: "yes" },
    ]);
    assert.equal(res.toolTrace[0].tool, "add_to_cart");
    assert.equal(res.toolTrace[0].ok, false);
    assert.match(res.toolTrace[0].resultSummary, /BUDGET_EXCEEDED/);
    assert.match(res.toolTrace[0].resultSummary, /approved cap of ₹966/);
    assert.equal(commerce.viewCart(user).cart.items.length, 0);
    assert.equal(user.budget, 500);
  } finally {
    restore();
    sim.stopAll();
  }
});

test("Transcript bug 13: 'yes place' after budget-increase prompt updates cart & blocks placing stale preview", async () => {
  const { agent, commerce, makeUser, sim, db } = setup();
  const user = makeUser({ budget: 500 });
  // Start with an active preview for 1x D0001 (₹389)
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const stalePreview = commerce.previewOrder(user);
  db.confirmations.get(stalePreview.confirmation_id)!.presented = true;

  const restore = mockGemini([
    [
      { functionCall: { name: "place_order", args: { confirmation_id: stalePreview.confirmation_id } } },
      { functionCall: { name: "set_cart_item_quantity", args: { dish_id: "D0001", quantity: 2 } } },
      { functionCall: { name: "preview_order", args: {} } },
    ],
    [{ text: "Updated to 2x Mysore Masala Dosa (₹720). Please confirm the new preview." }],
  ]);

  try {
    const res = await agent.run(user, [
      {
        role: "assistant",
        content:
          "That exceeds your default ₹500 budget. Would you like to increase your budget to ₹720 and place the order for 2 plates?",
      },
      { role: "user", content: "yes place" },
    ]);

    const placeTrace = res.toolTrace.find((t) => t.tool === "place_order");
    const qtyTrace = res.toolTrace.find((t) => t.tool === "set_cart_item_quantity");
    const prevTrace = res.toolTrace.find((t) => t.tool === "preview_order");

    assert.ok(placeTrace && !placeTrace.ok, "stale place_order must be blocked");
    assert.match(placeTrace.resultSummary, /CONFIRMATION_REQUIRED/);
    assert.ok(qtyTrace && qtyTrace.ok, `expected qty edit to succeed, got: ${qtyTrace?.resultSummary}`);
    assert.ok(prevTrace && prevTrace.ok);
    assert.equal(commerce.listOrders(user).orders.length, 0);
    assert.equal(commerce.viewCart(user).cart.items[0].quantity, 2);
    assert.ok(res.pendingConfirmation?.confirmationId);
    assert.notEqual(res.pendingConfirmation.confirmationId, stalePreview.confirmation_id);
    assert.equal(user.budget, 500);
  } finally {
    restore();
    sim.stopAll();
  }
});

test("Transcript bug 14: multi-item fallback keeps Urban Junction 109 context and adds both Pani Puri Regular and 2x Pav Bhaji Large", async () => {
  const { agent, commerce, makeUser, sim, db } = setup();
  const user = makeUser({ budget: 500, city: "Bengaluru", diet: "veg" });
  const urban = [...db.restaurants.values()].find((r) => r.name === "Urban Junction 109");
  assert.ok(urban, "Urban Junction 109 must exist in Bengaluru catalogue");

  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
  (CONFIG as { openaiApiKey: string }).openaiApiKey = "";

  try {
    const res = await agent.run(user, [
      { role: "user", content: "urban junction 109" },
      { role: "assistant", content: "At Urban Junction 109, here are safe options: Pani Puri (Regular) ₹92, Pav Bhaji (Large) ₹92." },
      { role: "user", content: "one panipuri regular and two pav bhaji large" },
    ]);

    const cart = commerce.viewCart(user).cart;
    assert.equal(cart.restaurantName, "Urban Junction 109", `reply=${res.reply} trace=${JSON.stringify(res.toolTrace)}`);
    assert.equal(cart.items.length, 2);
    const pp = cart.items.find((i) => /pani puri \(regular\)/i.test(i.dishName));
    const pb = cart.items.find((i) => /pav bhaji \(large\)/i.test(i.dishName));
    assert.ok(pp, `expected Pani Puri (Regular) in cart, got ${JSON.stringify(cart.items)}`);
    assert.equal(pp.quantity, 1);
    assert.ok(pb, `expected Pav Bhaji (Large) in cart, got ${JSON.stringify(cart.items)}`);
    assert.equal(pb.quantity, 2);
    assert.ok(res.pendingConfirmation?.confirmationId);
    assert.match(res.reply, /Pani Puri \(Regular\)/i);
    assert.match(res.reply, /2x Pav Bhaji \(Large\)/i);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    sim.stopAll();
  }
});
