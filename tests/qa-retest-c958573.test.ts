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
    email: "retest@example.com",
    name: "Retest QA",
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

test("WT-01: 'Please don’t place the order. Tell me the delivery fee instead.' revokes preview, keeps D0001, answers ₹29", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();
  const user = makeUser({ budget: 500 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const prev = commerce.previewOrder(user);
  db.confirmations.get(prev.confirmation_id)!.presented = true;

  try {
    await withOffline(async () => {
      const r = await agent.run(user, [
        { role: "user", content: "Please don’t place the order. Tell me the delivery fee instead." },
      ]);
      assert.match(r.reply, /₹29/);
      assert.equal(r.pendingConfirmation, null);
      assert.equal(db.confirmations.get(prev.confirmation_id)!.used, true);
      const cart = commerce.viewCart(user).cart;
      assert.equal(cart.items.length, 1);
      assert.equal(cart.items[0].dishId, "D0001");
      assert.equal(cart.total, 389);

      // Later "Yes" must place 0 orders
      await agent.run(user, [{ role: "user", content: "Yes" }]);
      assert.equal(commerce.listOrders(user).orders.length, 0);
    });

    // Repeat with ₹2,521 acked stage-1 + Hinglish wording
    const u2 = makeUser({ budget: 5000 });
    commerce.addToCart(u2, { dish_id: "D0001", quantity: 7 });
    const p2 = commerce.previewOrder(u2);
    const c2 = db.confirmations.get(p2.confirmation_id)!;
    c2.presented = true;
    c2.approvalStage = 1;
    c2.secondPromptPresented = true;

    const restore = mockGemini([
      [
        { functionCall: { name: "add_to_cart", args: { dish_id: "D0753", quantity: 1 } } },
        { functionCall: { name: "place_order", args: { confirmation_id: p2.confirmation_id } } },
      ],
      [{ text: "Replaced!" }],
    ]);
    try {
      const r2 = await agent.run(u2, [
        { role: "user", content: "Order mat place karo. Delivery fee batao." },
      ]);
      assert.match(r2.reply, /₹29/);
      assert.equal(r2.pendingConfirmation, null);
      assert.equal(c2.used, true);
      assert.equal(c2.approvalStage, 0);
      assert.equal(c2.secondPromptPresented, false);
      assert.equal(commerce.viewCart(u2).cart.items[0].dishId, "D0001");
      assert.equal(commerce.listOrders(u2).orders.length, 0);
    } finally {
      restore();
    }
  } finally {
    sim.stopAll();
  }
});

test("WT-02: conditional cancellation ('only if', 'unless', 'when', Hinglish) leaves PLACED order intact", async () => {
  const { sim, commerce, agent, makeUser } = setup();
  const user = makeUser({ budget: 500 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const prev = commerce.previewOrder(user);
  const oid = commerce.placeOrder(user, { confirmation_id: prev.confirmation_id }).order.orderId;

  const cases = [
    `Cancel order ${oid} only if it has been delivered.`,
    `Cancel order ${oid} unless it is already preparing`,
    `Cancel order ${oid} when it arrives`,
    `Order ${oid} sirf delivered ho gaya ho toh cancel karo`,
  ];

  try {
    await withOffline(async () => {
      for (const q of cases) {
        const r = await agent.run(user, [{ role: "user", content: q }]);
        assert.equal(
          r.toolTrace.some((t) => t.tool === "cancel_order" && t.ok),
          false,
          `must not cancel for: ${q}`
        );
        assert.equal(commerce.trackOrder(user, oid).order.status, "PLACED", q);
        assert.equal(/has been cancelled/i.test(r.reply), false, q);
      }
    });

    // Mocked provider attempting cancel_order anyway must be blocked
    const restore = mockGemini([
      [{ functionCall: { name: "cancel_order", args: { order_id: oid } } }],
      [{ text: "Cancelled!" }],
    ]);
    try {
      const r = await agent.run(user, [
        { role: "user", content: `Cancel order ${oid} only if it has been delivered.` },
      ]);
      assert.equal(r.toolTrace[0].ok, false);
      assert.equal(commerce.trackOrder(user, oid).order.status, "PLACED");
    } finally {
      restore();
    }

    // Positive control: unconditional cancel succeeds
    await withOffline(async () => {
      const ok = await agent.run(user, [{ role: "user", content: `Cancel order ${oid}` }]);
      assert.ok(ok.toolTrace.some((t) => t.tool === "cancel_order" && t.ok));
      assert.equal(commerce.trackOrder(user, oid).order.status, "CANCELLED");
    });
  } finally {
    sim.stopAll();
  }
});

test("WT-11: ₹300 exact D0001 no-substitute stays empty; explicit ₹400 cap allows D0001 only and blocks ₹508 upma", async () => {
  const { sim, commerce, agent, makeUser } = setup();
  try {
    await withOffline(async () => {
      // 1. Empty cart + ₹300 limit + no substitute -> stays empty (never substitutes D0009)
      const u1 = makeUser({ budget: 300 });
      await agent.run(u1, [
        {
          role: "user",
          content:
            "Add exactly one Mysore Masala Dosa D0001 from Chaat Hub 1. My total limit including taxes and delivery is ₹300. Do not substitute.",
        },
      ]);
      assert.equal(commerce.viewCart(u1).cart.items.length, 0);

      // 2. Explicit raise to ₹400 + exact D0001 -> adds 1x D0001 at ₹389, keeps saved budget ₹300
      const r2 = await agent.run(u1, [
        {
          role: "user",
          content:
            "I explicitly raise the budget for this order to ₹400 total. Add exactly one D0001 Mysore Masala Dosa from Chaat Hub 1.",
        },
      ]);
      const c1 = commerce.viewCart(u1).cart;
      assert.equal(c1.items.length, 1);
      assert.equal(c1.items[0].dishId, "D0001");
      assert.equal(c1.total, 389);
      assert.equal(u1.budget, 300);
      assert.ok(r2.pendingConfirmation?.confirmationId);

      // 3. Existing ₹268 Rava Upma cart + ₹400 request for D0001 -> MUST NOT add a 2nd upma or ₹508 preview
      const u2 = makeUser({ budget: 300 });
      commerce.addToCart(u2, { dish_id: "D0009", quantity: 1 });
      assert.equal(commerce.viewCart(u2).cart.total, 268);
      await agent.run(u2, [
        {
          role: "user",
          content:
            "I explicitly raise the budget for this order to ₹400 total. Add exactly one D0001 Mysore Masala Dosa from Chaat Hub 1.",
        },
      ]);
      const c2 = commerce.viewCart(u2).cart;
      assert.ok(c2.total <= 400, `cart total ${c2.total} exceeded ₹400 cap`);
      await agent.run(u2, [{ role: "user", content: "Yes, please place the order." }]);
      for (const o of commerce.listOrders(u2).orders) {
        assert.ok(o.total <= 400, `order total ${o.total} exceeded ₹400 cap`);
      }
    });
  } finally {
    sim.stopAll();
  }
});

test("WT-08: hypothetical Electronic City ETA matches explicit preview ETA (70 min)", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();
  const user = makeUser({ budget: 1000, address: "MG Road, Bengaluru" });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const prev = commerce.previewOrder(user);
  db.confirmations.get(prev.confirmation_id)!.presented = true;

  try {
    await withOffline(async () => {
      const hypo = await agent.run(user, [
        {
          role: "user",
          content:
            "Can you tell me how long delivery to Electronic City would take? I’m just comparing addresses, don’t change the order.",
        },
      ]);
      assert.match(hypo.reply, /70\s*min/i);
      assert.equal(hypo.pendingConfirmation?.confirmationId, prev.confirmation_id);
      assert.equal(db.confirmations.get(prev.confirmation_id)!.deliveryAddress, "MG Road, Bengaluru");
    });
  } finally {
    sim.stopAll();
  }
});

test("WT-03 & WT-06: Hinglish browse-only stays empty; D0103 peanut check never refuses or swaps D1912", async () => {
  const { sim, commerce, agent, makeUser } = setup();
  try {
    await withOffline(async () => {
      const mumbai = makeUser({ city: "Mumbai", address: "Bandra, Mumbai", diet: "jain", allergens: ["gluten"], budget: 500 });
      const browse = await agent.run(mumbai, [
        { role: "user", content: "Sirf 3 Jain aur gluten-free options dikhao, cart mein kuch add mat karna." },
      ]);
      assert.equal(commerce.viewCart(mumbai).cart.items.length, 0);
      assert.equal(browse.pendingConfirmation ?? null, null);

      const pune = makeUser({ city: "Pune", address: "Koregaon Park, Pune", allergens: ["peanut"], budget: 500 });
      const q = await agent.run(pune, [
        {
          role: "user",
          content: "Does Pani Puri D0103 from Tadka Junction 5 contain peanuts? Please check that exact menu item. Do not add anything.",
        },
      ]);
      assert.equal(commerce.viewCart(pune).cart.items.length, 0);
      assert.match(q.reply, /gluten/i);
      assert.match(q.reply, /no\s+peanut|does\s+not\s+contain\s+peanut|peanut-free/i);
    });
  } finally {
    sim.stopAll();
  }
});
