import assert from "node:assert/strict";
import test from "node:test";
import { extractMaxEtaMinutes, extractMaxTotalCap, GenieAgent } from "../src/agent/genie.js";
import { CONFIG } from "../src/config.js";
import { DataStore } from "../src/db/store.js";
import { checkCartBudget, computePayableTotal, requiresSecondConfirmation } from "../src/lib/guardrails.js";
import { OrderSimulator } from "../src/lib/order-simulator.js";
import { CommerceError, CommerceService } from "../src/services/commerce.js";
import type { UserProfile } from "../src/types.js";

function setup() {
  const db = new DataStore({ persist: false });
  const sim = new OrderSimulator(db);
  const commerce = new CommerceService(db, sim);
  const agent = new GenieAgent(db, commerce);

  const makeUser = (overrides: Partial<UserProfile> = {}): UserProfile => {
    const u: UserProfile = {
      id: `usr_blk_${Math.random().toString(36).slice(2, 8)}`,
      email: `blk_${Math.random().toString(36).slice(2, 8)}@example.com`,
      name: "Blocker Test User",
      passwordHash: "",
      diet: "veg",
      allergens: [],
      city: "Bengaluru",
      address: "MG Road, Bengaluru",
      lat: 12.9716,
      lng: 77.5946,
      budget: 3000,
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

function mockGeminiSequence(
  responses: Array<Array<{ text?: string; functionCall?: { name: string; args?: Record<string, unknown> } }>>
) {
  let idx = 0;
  const origKey = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;

  (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-gemini-key";
  (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
  globalThis.fetch = (async () => {
    const parts = responses[Math.min(idx++, responses.length - 1)];
    return new Response(
      JSON.stringify({
        candidates: [{ content: { role: "model", parts } }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof fetch;

  return () => {
    globalThis.fetch = origFetch;
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origKey;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
  };
}

test("Blocker 1: filled cart + no prior preview + 'Yes, place the order' cannot preview & place in same turn", async () => {
  const { commerce, agent, sim, makeUser } = setup();
  const user = makeUser({ budget: 1000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });

  // Mock Gemini returning preview_order -> place_order in ONE turn
  const restore = mockGeminiSequence([
    [{ functionCall: { name: "preview_order", args: {} } }],
    [{ functionCall: { name: "place_order", args: { confirmation_id: "cfm_anything" } } }],
    [{ text: "Here is your preview. Please confirm in your next message to place the order." }],
  ]);

  try {
    const res1 = await agent.run(user, [{ role: "user", content: "Yes, place the order" }]);
    // Order MUST remain unplaced!
    assert.equal(commerce.listOrders(user).orders.length, 0);
    const placeTrace = res1.toolTrace.find((t) => t.tool === "place_order");
    assert.equal(placeTrace?.ok, false);
    assert.ok(res1.pendingConfirmation?.confirmationId);

    // Later turn approving that exact displayed preview MUST place exactly 1 order
    const confId = res1.pendingConfirmation!.confirmationId;
    restore();
    const restore2 = mockGeminiSequence([
      [{ functionCall: { name: "place_order", args: { confirmation_id: confId } } }],
      [{ text: "Order placed!" }],
    ]);
    try {
      await agent.run(user, [
        { role: "user", content: "Yes, place the order" },
        { role: "assistant", content: res1.reply },
        { role: "user", content: "Yes, confirm the order" },
      ]);
      assert.equal(commerce.listOrders(user).orders.length, 1);
    } finally {
      restore2();
    }
  } finally {
    restore();
    sim.stopAll();
  }
});

test("Blocker 1b: expired, edited, superseded previews, ETA question, and conditional leave zero orders", async () => {
  const { db, commerce, agent, makeUser, sim } = setup();
  const user = makeUser({ budget: 1000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const p1 = commerce.previewOrder(user);

  // Supersede p1 with p2
  const p2 = commerce.previewOrder(user);
  assert.throws(
    () => commerce.placeOrder(user, { confirmation_id: p1.confirmation_id }),
    (err: unknown) => err instanceof CommerceError && err.code === "CONFIRMATION_USED"
  );

  // ETA question & conditional approval via mocked Gemini attempting place_order
  const restore = mockGeminiSequence([
    [{ functionCall: { name: "place_order", args: { confirmation_id: p2.confirmation_id } } }],
    [{ text: "Leaving order unplaced." }],
  ]);
  try {
    await agent.run(user, [{ role: "user", content: "Okay, what is the delivery ETA?" }]);
    assert.equal(commerce.listOrders(user).orders.length, 0);
    await agent.run(user, [{ role: "user", content: "Yes, if it arrives in 20 minutes" }]);
    assert.equal(commerce.listOrders(user).orders.length, 0);
  } finally {
    restore();
  }

  // Expired preview blocked
  db.confirmations.get(p2.confirmation_id)!.expiresAt = Date.now() - 1000;
  assert.throws(
    () => commerce.placeOrder(user, { confirmation_id: p2.confirmation_id }),
    (err: unknown) => err instanceof CommerceError && err.code === "CONFIRMATION_EXPIRED"
  );

  // Edited cart invalidates preview
  const p3 = commerce.previewOrder(user);
  commerce.updateCartItemQuantity(user, "D0001", 2);
  assert.throws(
    () => commerce.placeOrder(user, { confirmation_id: p3.confirmation_id }),
    (err: unknown) => err instanceof CommerceError && err.code === "CONFIRMATION_USED"
  );
  assert.equal(commerce.listOrders(user).orders.length, 0);
  sim.stopAll();
});

test("Blocker 2: ₹2000 needs 1 approval; ₹2001/₹2521 needs 2 separate approvals even if LLM sends both IDs", async () => {
  assert.equal(requiresSecondConfirmation(2000), false);
  assert.equal(requiresSecondConfirmation(2001), true);

  const { commerce, agent, makeUser, sim } = setup();
  const user = makeUser({ budget: 5000 });
  // 7x D0001 (₹343 each) = ₹2401 subtotal -> ₹2521 payable total
  commerce.addToCart(user, { dish_id: "D0001", quantity: 7 });
  const preview = commerce.previewOrder(user);
  assert.equal(preview.total, 2521);
  assert.equal(preview.requires_second_confirmation, true);
  assert.ok(preview.second_confirmation_id);
  (commerce as unknown as { db: { confirmations: Map<string, { presented: boolean }> } }).db.confirmations.get(preview.confirmation_id)!.presented = true;

  // First affirmative: mocked Gemini tries to supply BOTH IDs right away
  const restore1 = mockGeminiSequence([
    [
      {
        functionCall: {
          name: "place_order",
          args: {
            confirmation_id: preview.confirmation_id,
            second_confirmation_id: preview.second_confirmation_id!,
          },
        },
      },
    ],
    [{ text: "Please confirm this ₹2,521 high-value order a second time." }],
  ]);

  try {
    const r1 = await agent.run(user, [{ role: "user", content: "Yes, confirm the order" }]);
    // Must STILL be 0 orders after first affirmative!
    assert.equal(commerce.listOrders(user).orders.length, 0);
    assert.equal(r1.toolTrace[0].ok, false);
  } finally {
    restore1();
  }

  // Client acknowledges rendering the second-confirmation prompt
  commerce.ackSecondConfirmation(user, preview.confirmation_id, 1);

  // Second separate affirmative places exactly 1 order
  const restore2 = mockGeminiSequence([
    [
      {
        functionCall: {
          name: "place_order",
          args: {
            confirmation_id: preview.confirmation_id,
            second_confirmation_id: preview.second_confirmation_id!,
          },
        },
      },
    ],
    [{ text: "High-value order placed!" }],
  ]);

  try {
    await agent.run(user, [{ role: "user", content: "Yes, place the order" }]);
    assert.equal(commerce.listOrders(user).orders.length, 1);

    // Repeated submit must fail
    assert.throws(
      () =>
        commerce.placeOrder(user, {
          confirmation_id: preview.confirmation_id,
          second_confirmation_id: preview.second_confirmation_id!,
        }),
      (err: unknown) => err instanceof CommerceError && err.code === "CONFIRMATION_USED"
    );
  } finally {
    restore2();
  }
  sim.stopAll();
});

test("Blocker 2b: provider timeout after placement returns the committed order receipt", async () => {
  for (const provider of ["gemini", "openai-compat"] as const) {
    const { commerce, agent, makeUser, sim } = setup();
    const user = makeUser({ budget: 1000 });
    commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
    const preview = commerce.previewOrder(user);
    (commerce as unknown as { db: { confirmations: Map<string, { presented: boolean }> } })
      .db.confirmations.get(preview.confirmation_id)!.presented = true;

    const origKey = CONFIG.geminiApiKey;
    const origOai = CONFIG.openaiApiKey;
    const origFetch = globalThis.fetch;
    let calls = 0;
    let streamedReply = "";

    try {
      CONFIG.geminiApiKey = provider === "gemini" ? "mock-gemini" : "";
      // Also configure the fallback for the Gemini case so a retry would be visible.
      CONFIG.openaiApiKey = "mock-openai";
      globalThis.fetch = async (url) => {
        assert.equal(String(url).includes("generativelanguage.googleapis.com"), provider === "gemini");
        calls++;
        if (calls > 1) throw new DOMException("Simulated timeout after order write", "TimeoutError");

        const args = { confirmation_id: preview.confirmation_id };
        return Response.json(provider === "gemini"
          ? { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "place_order", args } }] } }] }
          : {
              choices: [{
                message: {
                  role: "assistant",
                  tool_calls: [{
                    id: "tool-place",
                    type: "function",
                    function: { name: "place_order", arguments: JSON.stringify(args) },
                  }],
                },
              }],
            });
      };

      const result = await agent.run(user, [{ role: "user", content: "haan" }], {
        onToken: (chunk) => { streamedReply += chunk; },
      });
      const { orders } = commerce.listOrders(user);
      assert.equal(calls, 2, provider);
      assert.equal(orders.length, 1, provider);
      assert.equal(commerce.viewCart(user).cart.items.length, 0, provider);
      assert.equal(result.provider, `${provider}-partial`);
      assert.deepEqual(result.toolTrace.map(({ tool, ok }) => [tool, ok]), [["place_order", true]]);
      assert.equal(result.pendingConfirmation, null);
      assert.ok(result.reply.includes(orders[0].orderId), provider);
      assert.match(result.reply, /Payable total:.*₹389/);
      assert.match(result.reply, /MG Road, Bengaluru/);
      assert.equal(streamedReply, result.reply);
    } finally {
      globalThis.fetch = origFetch;
      CONFIG.geminiApiKey = origKey;
      CONFIG.openaiApiKey = origOai;
      sim.stopAll();
    }
  }
});

test("Blocker 3: ETA and budget parse independently in both word orders", () => {
  const s1 = "within 30 minutes and under ₹500 total";
  const s2 = "under ₹500 total and within 30 minutes";

  assert.equal(extractMaxEtaMinutes(s1), 30);
  assert.equal(extractMaxTotalCap(s1), 500);
  assert.equal(extractMaxEtaMinutes(s2), 30);
  assert.equal(extractMaxTotalCap(s2), 500);

  // ETA-only follow-up returns null cap (preserving existing cap)
  assert.equal(extractMaxEtaMinutes("within 25 minutes"), 25);
  assert.equal(extractMaxTotalCap("within 25 minutes"), null);
});

test("Blocker 4: grouped INR amounts (₹1,000 / Rs. 1,000) enforced across turns and Cart API", () => {
  assert.equal(extractMaxTotalCap("keep it under ₹1,000"), 1000);
  assert.equal(extractMaxTotalCap("at most Rs. 1,000 total"), 1000);

  const { commerce, makeUser } = setup();
  const user = makeUser({ budget: 2000 });
  commerce.setSessionBudgetCap(user.id, extractMaxTotalCap("under ₹1,000")!);

  // Exact payable total ₹1,000 allowed; ₹1,001 & ₹1,080 rejected
  const exactSub = 952; // 952 + round(47.6=48) + 0 (free >= 499) = 1000
  assert.equal(computePayableTotal(exactSub).total, 1000);
  assert.equal(checkCartBudget(user, exactSub, { extraBudgetCap: 1000 }).ok, true);
  assert.equal(checkCartBudget(user, 953, { extraBudgetCap: 1000 }).ok, false); // 953 + 48 = 1001

  // Cart API edit exceeding ₹1,000 cap (3x ₹343 = ₹1029 + ₹51 = ₹1080) rejects & preserves cart + preview
  commerce.addToCart(user, { dish_id: "D0001", quantity: 2 }); // ₹720 payable
  const validPreview = commerce.previewOrder(user);
  assert.throws(
    () => commerce.updateCartItemQuantity(user, "D0001", 3),
    (err: unknown) => err instanceof CommerceError && err.code === "BUDGET_EXCEEDED"
  );
  assert.equal(commerce.viewCart(user).cart.items[0].quantity, 2);
  assert.equal(commerce.viewCart(user).cart.total, 720);
  // Existing valid preview stays usable!
  const placed = commerce.placeOrder(user, { confirmation_id: validPreview.confirmation_id });
  assert.equal(placed.order.total, 720);
});

test("Medium 1: fallback address edit preserves dosa and creates fresh preview with Electronic City", async () => {
  const { commerce, agent, makeUser } = setup();
  const user = makeUser({ address: "MG Road, Bengaluru", budget: 1000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const oldPreview = commerce.previewOrder(user);

  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  try {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "";

    const res = await agent.run(user, [
      { role: "user", content: "Change the delivery address to Electronic City before I confirm" },
    ]);
    const cart = commerce.viewCart(user).cart;
    assert.equal(cart.items.length, 1);
    assert.equal(cart.items[0].dishId, "D0001");
    assert.equal(cart.items[0].quantity, 1);
    assert.ok(res.pendingConfirmation?.confirmationId);
    assert.notEqual(res.pendingConfirmation?.confirmationId, oldPreview.confirmation_id);
    assert.match(res.reply, /Electronic City/i);
    assert.match(res.reply, /Mysore Masala Dosa/i);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
  }
});

test("Medium 2: dairy cart stays visible and named when checkout is blocked by 'no milk'", async () => {
  const { db, commerce, agent, makeUser } = setup();
  const user = makeUser({ allergens: [], budget: 1000 });
  const dairyDish = [...db.dishes.values()].find((d) => {
    const r = db.restaurants.get(d.restaurant_id);
    return r?.is_open && d.veg_type === "veg" && d.allergens.includes("dairy");
  })!;
  commerce.addToCart(user, { dish_id: dairyDish.id, quantity: 1 });

  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  try {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "";

    const res = await agent.run(user, [{ role: "user", content: "no milk please" }]);
    assert.equal(commerce.viewCart(user).cart.items.length, 1);
    assert.ok(res.reply.includes(dairyDish.name));
    assert.match(res.reply, /conflict|won't check out/i);
    assert.throws(
      () => commerce.previewOrder(user),
      (err: unknown) => err instanceof CommerceError && err.code === "ALLERGEN_CONFLICT"
    );
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
  }
});
