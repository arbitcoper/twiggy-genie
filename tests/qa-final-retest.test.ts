import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { extractMaxEtaMinutes, extractMaxTotalCap, GenieAgent } from "../src/agent/genie.js";
import { CONFIG } from "../src/config.js";
import { DataStore } from "../src/db/store.js";
import { checkCartBudget, computePayableTotal, requiresSecondConfirmation } from "../src/lib/guardrails.js";
import { OrderSimulator } from "../src/lib/order-simulator.js";
import { createApp } from "../src/server.js";
import { CommerceError, CommerceService } from "../src/services/commerce.js";
import type { UserProfile } from "../src/types.js";

function setup() {
  const db = new DataStore({ persist: false });
  const sim = new OrderSimulator(db);
  const commerce = new CommerceService(db, sim);
  const agent = new GenieAgent(db, commerce);

  const makeUser = (overrides: Partial<UserProfile> = {}): UserProfile => {
    const u: UserProfile = {
      id: `usr_fr_${Math.random().toString(36).slice(2, 8)}`,
      email: `fr_${Math.random().toString(36).slice(2, 8)}@example.com`,
      name: "Final Retest User",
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
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = typeof url === "string" ? url : url.toString();
    if (!u.includes("generativelanguage.googleapis.com")) {
      return origFetch(url, init);
    }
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

test("Final 1: HTTP /api/chat requires presented preview, then places 1 order on plain 'yes' without ID in prose", async () => {
  const { app, simulator } = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  try {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "";

    const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 }),
    });
    const { token } = (await tokRes.json()) as { token: string };
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
    });

    // First "yes" with NO presented preview -> 0 orders
    const r1 = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({ stream: false, messages: [{ role: "user", content: "yes" }] }),
    });
    assert.equal(r1.status, 200);
    const o1 = (await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as { orders: unknown[] };
    assert.equal(o1.orders.length, 0);

    // Present preview via chat (normal assistant prose without manually passing confirmation_id)
    const r2 = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        stream: false,
        messages: [{ role: "user", content: "show me the order preview" }],
      }),
    });
    const d2 = (await r2.json()) as { pendingConfirmation?: { confirmationId: string } | null };
    assert.ok(d2.pendingConfirmation?.confirmationId);

    // Later plain "yes" places exactly 1 order even with plain prose history containing NO confirmation ID
    await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        stream: false,
        messages: [
          { role: "user", content: "show me the order preview" },
          { role: "assistant", content: "Your preview is ready. Shall I place it?" },
          { role: "user", content: "yes" },
        ],
      }),
    });
    const o2 = (await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as { orders: unknown[] };
    assert.equal(o2.orders.length, 1);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    simulator.stopAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Final 2: provider refreshing preview or passing wrong ID on approval still completes prior preview", async () => {
  const { agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ budget: 1000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });

  // Turn 1: present preview cleanly
  const restore1 = mockGemini([
    [{ functionCall: { name: "preview_order", args: {} } }],
    [{ text: "Preview ready — total ₹389." }],
  ]);
  let priorId = "";
  try {
    const r1 = await agent.run(user, [{ role: "user", content: "preview order" }]);
    priorId = r1.pendingConfirmation!.confirmationId;
    assert.ok(priorId);
  } finally {
    restore1();
  }

  // Turn 2: on approval, provider tries to refresh preview AND pass a bogus confirmation_id
  const restore2 = mockGemini([
    [{ functionCall: { name: "preview_order", args: {} } }],
    [{ functionCall: { name: "place_order", args: { confirmation_id: "cfm_wrong_id" } } }],
    [{ text: "Order placed!" }],
  ]);
  try {
    await agent.run(user, [
      { role: "user", content: "preview order" },
      { role: "assistant", content: "Preview ready — total ₹389." },
      { role: "user", content: "yes" },
    ]);
    const orders = commerce.listOrders(user).orders;
    assert.equal(orders.length, 1);
  } finally {
    restore2();
    sim.stopAll();
  }
});

test("Final 3: unpublished preview (presented=false) cannot be placed by next 'yes'", async () => {
  const { db, agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ budget: 1000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });

  // Simulate a preview record created by a provider that timed out before returning a card
  const unpublished = commerce.previewOrder(user);
  assert.equal(db.confirmations.get(unpublished.confirmation_id)!.presented, false);

  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  try {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "";

    // Next "yes" must NOT place that unpublished preview!
    const res = await agent.run(user, [{ role: "user", content: "yes" }]);
    assert.equal(commerce.listOrders(user).orders.length, 0);
    assert.match(res.reply, /no active order preview/i);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    sim.stopAll();
  }
});

test("Final 4: ₹2,521 double place_order call in first affirmative turn and replay stay at 0 orders", async () => {
  assert.equal(requiresSecondConfirmation(2000), false);
  assert.equal(requiresSecondConfirmation(2001), true);

  const { agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ budget: 5000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 7 }); // ₹2,521 payable

  // Turn 1: show preview
  const rPrev = mockGemini([
    [{ functionCall: { name: "preview_order", args: {} } }],
    [{ text: "Preview ready for ₹2,521." }],
  ]);
  let preview: { confirmationId: string; secondConfirmationId?: string | null };
  try {
    const res = await agent.run(user, [{ role: "user", content: "preview my order" }]);
    preview = res.pendingConfirmation!;
    assert.equal(preview.total ?? 2521, 2521);
  } finally {
    rPrev();
  }

  const firstHistory = [
    { role: "user" as const, content: "preview my order" },
    { role: "assistant" as const, content: "Preview ready for ₹2,521." },
    { role: "user" as const, content: "Yes, place the order" },
  ];

  // Turn 2: provider calls place_order TWICE with BOTH IDs in the SAME first affirmative turn
  const rDouble = mockGemini([
    [
      {
        functionCall: {
          name: "place_order",
          args: {
            confirmation_id: preview.confirmationId,
            second_confirmation_id: preview.secondConfirmationId!,
          },
        },
      },
    ],
    [
      {
        functionCall: {
          name: "place_order",
          args: {
            confirmation_id: preview.confirmationId,
            second_confirmation_id: preview.secondConfirmationId!,
          },
        },
      },
    ],
    [{ text: "Please confirm ₹2,521 a second time." }],
  ]);
  try {
    await agent.run(user, firstHistory);
    assert.equal(commerce.listOrders(user).orders.length, 0);
  } finally {
    rDouble();
  }

  // Replaying the exact same first affirmative turn must STILL leave 0 orders!
  const rReplay = mockGemini([
    [
      {
        functionCall: {
          name: "place_order",
          args: {
            confirmation_id: preview.confirmationId,
            second_confirmation_id: preview.secondConfirmationId!,
          },
        },
      },
    ],
    [{ text: "Still waiting for your separate second confirmation." }],
  ]);
  try {
    await agent.run(user, firstHistory);
    assert.equal(commerce.listOrders(user).orders.length, 0);
  } finally {
    rReplay();
  }

  // Acknowledge the second-confirmation prompt as the client would after rendering it
  commerce.ackSecondConfirmation(user, preview.confirmationId, 1);

  // Separate second approval turn places EXACTLY 1 order
  const rSecond = mockGemini([
    [
      {
        functionCall: {
          name: "place_order",
          args: {
            confirmation_id: preview.confirmationId,
            second_confirmation_id: preview.secondConfirmationId!,
          },
        },
      },
    ],
    [{ text: "Order placed!" }],
  ]);
  try {
    await agent.run(user, [
      ...firstHistory,
      { role: "assistant", content: "Please confirm ₹2,521 a second time." },
      { role: "user", content: "Yes, confirm the order" },
    ]);
    assert.equal(commerce.listOrders(user).orders.length, 1);
  } finally {
    rSecond();
  }

  // Replacing preview between approvals resets approval state
  commerce.addToCart(user, { dish_id: "D0001", quantity: 7 });
  const pOld = commerce.previewOrder(user);
  const pNew = commerce.previewOrder(user);
  assert.notEqual(pOld.confirmation_id, pNew.confirmation_id);
  assert.throws(
    () => commerce.placeOrder(user, { confirmation_id: pOld.confirmation_id, second_confirmation_id: pOld.second_confirmation_id! }),
    (err: unknown) => err instanceof CommerceError && err.code === "CONFIRMATION_USED"
  );
  sim.stopAll();
});

test("Final 5: natural-language INR budget wording enforced across Cart API & follow-ups", () => {
  assert.equal(extractMaxTotalCap("My budget for this order is ₹1,000 total"), 1000);
  assert.equal(extractMaxTotalCap("My budget is Rs. 1,000"), 1000);
  assert.equal(extractMaxTotalCap("The budget for this order is INR 1,000"), 1000);
  assert.equal(extractMaxEtaMinutes("within 25 minutes"), 25);
  assert.equal(extractMaxTotalCap("within 25 minutes"), null);

  const { commerce, makeUser } = setup();
  const user = makeUser({ budget: 2000 });
  const cap = extractMaxTotalCap("Show my cart. My budget for this order is ₹1,000 total")!;
  commerce.setSessionBudgetCap(user.id, cap);

  assert.equal(commerce.viewCart(user).user_budget, 1000);
  assert.equal(computePayableTotal(952).total, 1000);
  assert.equal(checkCartBudget(user, 952, { extraBudgetCap: 1000 }).ok, true);
  assert.equal(checkCartBudget(user, 953, { extraBudgetCap: 1000 }).ok, false); // ₹1,001

  commerce.addToCart(user, { dish_id: "D0001", quantity: 2 }); // ₹720
  const validPreview = commerce.previewOrder(user);
  assert.throws(
    () => commerce.updateCartItemQuantity(user, "D0001", 3), // ₹1,080
    (err: unknown) => err instanceof CommerceError && err.code === "BUDGET_EXCEEDED"
  );
  // Preserves cart AND valid preview
  assert.equal(commerce.viewCart(user).cart.items[0].quantity, 2);
  assert.equal(commerce.placeOrder(user, { confirmation_id: validPreview.confirmation_id }).order.total, 720);
});

test("Final 6: preview-only fallback preserves 7 dosas (₹2,521) without replacing cart or placing order", async () => {
  const { agent, commerce, makeUser, sim } = setup();
  const user = makeUser({ budget: 5000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 7 });

  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  try {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "";

    const res = await agent.run(user, [
      {
        role: "user",
        content: "Show me the order preview for my existing cart. Do not add any food or place the order yet",
      },
    ]);
    const cart = commerce.viewCart(user).cart;
    assert.equal(cart.items.length, 1);
    assert.equal(cart.items[0].dishId, "D0001");
    assert.equal(cart.items[0].quantity, 7);
    assert.equal(cart.total, 2521);
    assert.equal(commerce.listOrders(user).orders.length, 0);
    assert.equal(res.pendingConfirmation?.total, 2521);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    sim.stopAll();
  }
});
