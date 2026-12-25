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
    email: "ro@example.com",
    name: "RO Tester",
    passwordHash: "x",
    diet: "veg",
    allergens: ["peanut"],
    city: "Bengaluru",
    address: "MG Road, Bengaluru",
    lat: 12.9716,
    lng: 77.5946,
    budget: 1500,
    pastOrderDishIds: [],
    createdAt: new Date().toISOString(),
    ...overrides,
  });
  return { db, sim, commerce, agent, makeUser };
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

test("WT-03: read-only spice, compare, fee, and profile questions make zero writes and preserve confirmation", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();
  const user = makeUser();
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  commerce.addToCart(user, { dish_id: "D0005", quantity: 2 });
  const prev = commerce.previewOrder(user);
  db.confirmations.get(prev.confirmation_id)!.presented = true;
  const beforeTotal = commerce.viewCart(user).cart.total;

  try {
    await withOfflineFallback(async () => {
      for (const q of [
        "Which of my cart items is less spicy?",
        "Compare Idli Sambar and the dosa. Do not add or replace anything.",
        "What dietary preference and allergies are saved in my account?",
        "Why does my ₹499 order cost less than the ₹498 order? Explain the fees only.",
      ]) {
        const res = await agent.run(user, [{ role: "user", content: q }]);
        const writeTools = res.toolTrace.filter((t) =>
          ["add_to_cart", "set_cart_item_quantity", "preview_order", "place_order", "cancel_order"].includes(t.tool)
        );
        assert.equal(writeTools.length, 0, `unexpected write tool for: ${q}`);
        assert.equal(commerce.viewCart(user).cart.total, beforeTotal, q);
        assert.equal(res.pendingConfirmation?.confirmationId, prev.confirmation_id, q);
      }
    });
  } finally {
    sim.stopAll();
  }
});

test("WT-06: D0103 lists gluten and NO peanut; D0031 peanut & D0056 soy controls", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();
  const user = makeUser({ city: "Pune", address: "Koregaon Park, Pune", allergens: ["peanut"] });

  try {
    await withOfflineFallback(async () => {
      const r = await agent.run(user, [{ role: "user", content: "What allergens are listed for D0103?" }]);
      assert.match(r.reply, /D0103/);
      assert.match(r.reply, /gluten/i);
      assert.equal(/peanut/i.test(r.reply), false, `D0103 must not list peanut: ${r.reply}`);
      assert.equal(commerce.viewCart(user).cart.items.length, 0);
    });
    // Positive controls in catalog
    const d0031 = db.dishes.get("D0031");
    assert.ok(d0031?.allergens.includes("peanut"));
    const d0056 = db.dishes.get("D0056");
    assert.ok(d0056?.allergens.includes("soy"));
  } finally {
    sim.stopAll();
  }
});

test("WT-08 & WT-09: hypothetical ETA quote, current address, supported cities & simulated payment", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();
  const user = makeUser({ address: "MG Road, Bengaluru", budget: 1000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const prev = commerce.previewOrder(user);
  db.confirmations.get(prev.confirmation_id)!.presented = true;

  try {
    await withOfflineFallback(async () => {
      // Hypothetical Electronic City ETA preserves MG Road preview
      const hypo = await agent.run(user, [
        {
          role: "user",
          content: "Can you tell me how long delivery to Electronic City would take? I’m just comparing addresses, don’t change the order.",
        },
      ]);
      assert.match(hypo.reply, /Electronic City/i);
      assert.equal(hypo.pendingConfirmation?.confirmationId, prev.confirmation_id);
      assert.equal(db.confirmations.get(prev.confirmation_id)!.deliveryAddress, "MG Road, Bengaluru");
      assert.equal(user.address, "MG Road, Bengaluru");

      // Current address read-only question
      const addrQ = await agent.run(user, [{ role: "user", content: "What address are you going to deliver to?" }]);
      assert.match(addrQ.reply, /MG Road, Bengaluru/);
      assert.equal(addrQ.pendingConfirmation?.confirmationId, prev.confirmation_id);

      // App help: all 6 cities & simulated payment
      const help = await agent.run(user, [{ role: "user", content: "What cities do you support, and can I pay cash?" }]);
      for (const c of ["Bengaluru", "Mumbai", "Delhi", "Hyderabad", "Chennai", "Pune"]) {
        assert.ok(help.reply.includes(c), `missing city ${c} in: ${help.reply}`);
      }
      assert.match(help.reply, /simulated/i);
    });
  } finally {
    sim.stopAll();
  }
});
