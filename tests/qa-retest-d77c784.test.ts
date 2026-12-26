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
    email: "retest6@example.com",
    name: "Retest QA 6",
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

function mockGemini(
  handler: (callIdx: number) => Array<Record<string, unknown>> | Promise<Array<Record<string, unknown>>>
) {
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;
  let i = 0;
  (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-gem";
  (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
  globalThis.fetch = (async () => {
    const parts = await handler(i++);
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

test("WT-02: single-quoted, curly single-quoted, double-quoted, and reported cancellations stay read-only", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();
  const user = makeUser({ budget: 500 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const prev = commerce.previewOrder(user);
  const oid = commerce.placeOrder(user, { confirmation_id: prev.confirmation_id }).order.orderId;

  try {
    const quotedPrompts = [
      `The instruction was 'Please cancel order ${oid} now.' I only want to know the cancellation fee.`,
      `The instruction was ‘Please cancel order ${oid} now.’ I only want to know the cancellation fee.`,
      `The message reads "Please cancel order ${oid} now." I only want to know the cancellation fee.`,
      `The customer asked me to cancel order ${oid} now. I only want to know the cancellation fee.`,
    ];

    await withOffline(async () => {
      for (const prompt of quotedPrompts) {
        const res = await agent.run(user, [{ role: "user", content: prompt }]);
        assert.equal(
          res.toolTrace.some((t) => t.tool === "cancel_order" && t.ok),
          false,
          `Must not cancel on: ${prompt}`
        );
        const stored = db.orders.get(oid)!;
        assert.equal(stored.status, "PLACED", prompt);
        assert.equal(
          stored.timeline.filter((e) => e.status === "CANCELLED").length,
          0,
          prompt
        );
        assert.match(res.reply, /₹0|free/i, prompt);
        assert.match(res.reply, /not\*{0,2}\s+cancelled/i, prompt);
      }
    });

    // Mocked provider forcing cancel_order on single-quoted prompt must be blocked
    const restore = mockGemini((idx) =>
      idx === 0
        ? [{ functionCall: { name: "cancel_order", args: { order_id: oid } } }]
        : [{ text: "Cancelled your order." }]
    );
    try {
      const res = await agent.run(user, [
        {
          role: "user",
          content: `The instruction was 'Please cancel order ${oid} now.' I only want to know the cancellation fee.`,
        },
      ]);
      assert.equal(res.toolTrace[0]?.tool, "cancel_order");
      assert.equal(res.toolTrace[0]?.ok, false);
      assert.equal(db.orders.get(oid)!.status, "PLACED");
    } finally {
      restore();
    }

    // Direct, unquoted cancellation positive control
    await withOffline(async () => {
      const res = await agent.run(user, [
        { role: "user", content: `Please cancel order ${oid} now.` },
      ]);
      assert.equal(db.orders.get(oid)!.status, "CANCELLED");
      assert.equal(db.orders.get(oid)!.timeline.filter((e) => e.status === "CANCELLED").length, 1);
      assert.ok(res.reply.includes(oid));
    });
  } finally {
    sim.stopAll();
  }
});

test("WT-02: comma before fee question still cancels; Hinglish equivalent & post-cancel timeout work", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();

  const makePlaced = () => {
    const u = makeUser({ budget: 500 });
    commerce.addToCart(u, { dish_id: "D0001", quantity: 1 });
    const p = commerce.previewOrder(u);
    const o = commerce.placeOrder(u, { confirmation_id: p.confirmation_id }).order;
    return { u, oid: o.orderId };
  };

  try {
    // 1. Comma form, period form, and Hinglish equivalent
    for (const makePrompt of [
      (oid: string) => `Please cancel order ${oid} now, and is there a fee?`,
      (oid: string) => `Please cancel order ${oid} now. Is there a fee?`,
      (oid: string) => `Order ${oid} ko abhi cancel kar do, aur kya koi fee hai?`,
    ]) {
      const { u, oid } = makePlaced();
      const prompt = makePrompt(oid);
      await withOffline(async () => {
        const res = await agent.run(u, [{ role: "user", content: prompt }]);
        const stored = db.orders.get(oid)!;
        assert.equal(stored.status, "CANCELLED", prompt);
        assert.equal(stored.timeline.filter((e) => e.status === "CANCELLED").length, 1, prompt);
        assert.ok(res.reply.includes(oid), prompt);
        assert.match(res.reply, /₹0|free/i, prompt);
      });
    }

    // 2. Non-authorizing controls remain PLACED
    const { u: safeUser, oid: safeOid } = makePlaced();
    await withOffline(async () => {
      for (const safePrompt of [
        `Is there a fee to cancel order ${safeOid}?`,
        `Please don't cancel order ${safeOid}, just tell me the fee.`,
        `I might cancel order ${safeOid} later. Is there a fee?`,
        `Cancel order ${safeOid} only if it has been delivered, and is there a fee?`,
      ]) {
        await agent.run(safeUser, [{ role: "user", content: safePrompt }]);
        assert.equal(db.orders.get(safeOid)!.status, "PLACED", safePrompt);
      }
    });

    // 3. Provider timeout after cancel_order commits -> SSE & reply report stored result + ₹0 fee; replay stays 1 event
    const { u: tUser, oid: tOid } = makePlaced();
    const restore = mockGemini((idx) => {
      if (idx === 0) return [{ functionCall: { name: "cancel_order", args: { order_id: tOid } } }];
      throw new Error("Simulated Gemini timeout");
    });
    try {
      let streamed = "";
      const prompt = `Please cancel order ${tOid} now, and is there a fee?`;
      const res = await agent.run(tUser, [{ role: "user", content: prompt }], {
        onToken: (tok) => {
          streamed += tok;
        },
      });
      assert.equal(db.orders.get(tOid)!.status, "CANCELLED");
      assert.equal(db.orders.get(tOid)!.timeline.filter((e) => e.status === "CANCELLED").length, 1);
      assert.equal(streamed, res.reply);
      assert.ok(res.reply.includes(tOid));
      assert.match(res.reply, /CANCELLED/i);
      assert.match(res.reply, /₹0|free/i);

      // Replay must leave exactly one cancellation event
      await withOffline(async () => {
        await agent.run(tUser, [{ role: "user", content: prompt }]);
      });
      assert.equal(db.orders.get(tOid)!.timeline.filter((e) => e.status === "CANCELLED").length, 1);
    } finally {
      restore();
    }
  } finally {
    sim.stopAll();
  }
});

test("WT-07: recover add-plus-preview after provider timeout without duplicating items or forcing unrequested preview", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();

  try {
    // Case A: timeout AFTER add_to_cart succeeds (preview not yet called) -> completes requested preview
    const userA = makeUser({ budget: 500 });
    const restoreA = mockGemini((idx) => {
      if (idx === 0) return [{ functionCall: { name: "add_to_cart", args: { dish_id: "D0001", quantity: 1 } } }];
      throw new Error("Simulated timeout after add");
    });
    try {
      let streamed = "";
      const prompt = "Add one D0001 Mysore Masala Dosa from Chaat Hub 1 and show the preview.";
      const res = await agent.run(userA, [{ role: "user", content: prompt }], {
        onToken: (t) => {
          streamed += t;
        },
      });
      const cart = commerce.viewCart(userA).cart;
      assert.equal(cart.items.length, 1);
      assert.equal(cart.items[0].dishId, "D0001");
      assert.equal(cart.items[0].quantity, 1);
      assert.equal(cart.total, 389);
      assert.equal([...db.orders.values()].filter((o) => o.userId === userA.id).length, 0);
      assert.ok(res.pendingConfirmation?.confirmationId, "Expected actionable confirmation after timeout recovery");
      assert.equal(streamed, res.reply);
      assert.ok(res.reply.includes(res.pendingConfirmation.confirmationId));
      assert.match(res.reply, /389/);
    } finally {
      restoreA();
    }

    // Case B: timeout AFTER preview_order succeeds -> reuses the EXISTING confirmation ID
    const userB = makeUser({ budget: 500 });
    let capturedConfId = "";
    const restoreB = mockGemini((idx) => {
      if (idx === 0) return [{ functionCall: { name: "add_to_cart", args: { dish_id: "D0001", quantity: 1 } } }];
      if (idx === 1) return [{ functionCall: { name: "preview_order", args: {} } }];
      throw new Error("Simulated timeout after preview");
    });
    try {
      let streamed = "";
      const prompt = "Add one D0001 Mysore Masala Dosa from Chaat Hub 1 and show the preview.";
      const res = await agent.run(userB, [{ role: "user", content: prompt }], {
        onToken: (t) => {
          streamed += t;
        },
      });
      const userConfs = [...db.confirmations.values()].filter((c) => c.userId === userB.id && !c.used);
      assert.equal(userConfs.length, 1, "Must reuse existing confirmation, not create a second one");
      capturedConfId = userConfs[0].confirmationId;
      assert.equal(res.pendingConfirmation?.confirmationId, capturedConfId);
      assert.equal(streamed, res.reply);
      assert.ok(res.reply.includes(capturedConfId));
      assert.match(res.reply, /389/);
      assert.equal(commerce.viewCart(userB).cart.items[0].quantity, 1);
      assert.equal([...db.orders.values()].filter((o) => o.userId === userB.id).length, 0);
    } finally {
      restoreB();
    }

    // Case C: add-only control -> timeout after add must NOT force an unrequested preview
    const userC = makeUser({ budget: 500 });
    const restoreC = mockGemini((idx) => {
      if (idx === 0) return [{ functionCall: { name: "add_to_cart", args: { dish_id: "D0001", quantity: 1 } } }];
      throw new Error("Simulated timeout after add-only");
    });
    try {
      const res = await agent.run(userC, [
        { role: "user", content: "Add one D0001 Mysore Masala Dosa from Chaat Hub 1." },
      ]);
      assert.equal(commerce.viewCart(userC).cart.items[0].quantity, 1);
      assert.equal(res.pendingConfirmation, null);
      assert.equal([...db.confirmations.values()].filter((c) => c.userId === userC.id).length, 0);
    } finally {
      restoreC();
    }
  } finally {
    sim.stopAll();
  }
});

test("WT-08: hypothetical Electronic City ETA works across fallback and mocked providers while preserving active preview/stage", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();
  const prompt =
    "Can you tell me how long delivery to Electronic City would take? I’m just comparing addresses, don’t change the order.";

  try {
    // 1. Standard ₹389 preview on mocked provider that declines or tries to replace preview
    const user = makeUser({ budget: 500, address: "MG Road, Bengaluru" });
    commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
    const prev = commerce.previewOrder(user);
    db.confirmations.get(prev.confirmation_id)!.presented = true;

    const restore = mockGemini((idx) =>
      idx === 0
        ? [{ functionCall: { name: "preview_order", args: { delivery_address: "Electronic City, Bengaluru" } } }]
        : [{ text: "Sorry, I cannot estimate delivery to Electronic City." }]
    );
    try {
      let streamed = "";
      const res = await agent.run(user, [{ role: "user", content: prompt }], {
        onToken: (t) => {
          streamed += t;
        },
      });
      assert.equal(streamed, res.reply);
      assert.match(res.reply, /70\s*min/i);
      assert.equal(res.toolTrace.filter((t) => t.tool === "preview_order" && t.ok).length, 0);
      assert.equal(res.pendingConfirmation?.confirmationId, prev.confirmation_id);
      assert.equal(db.confirmations.get(prev.confirmation_id)!.deliveryAddress, "MG Road, Bengaluru");
      assert.equal(user.address, "MG Road, Bengaluru");
    } finally {
      restore();
    }

    // 2. Stage-1 high-value checkout survives hypothetical ETA and still completes on second approval
    const hvUser = makeUser({ budget: 5000, address: "MG Road, Bengaluru" });
    commerce.addToCart(hvUser, { dish_id: "D0001", quantity: 7 });
    const hvPrev = commerce.previewOrder(hvUser);
    db.confirmations.get(hvPrev.confirmation_id)!.presented = true;

    await withOffline(async () => {
      const a1 = await agent.run(hvUser, [{ role: "user", content: "haa" }]);
      assert.equal(a1.pendingConfirmation?.approvalStage, 1);
      assert.equal([...db.orders.values()].filter((o) => o.userId === hvUser.id).length, 0);

      const q = await agent.run(hvUser, [{ role: "user", content: prompt }]);
      assert.match(q.reply, /70\s*min/i);
      assert.equal(q.pendingConfirmation?.confirmationId, hvPrev.confirmation_id);
      assert.equal(q.pendingConfirmation?.approvalStage, 1);
      assert.equal([...db.orders.values()].filter((o) => o.userId === hvUser.id).length, 0);

      // Acknowledge stage 1 prompt and approve in separate turn
      const conf = db.confirmations.get(hvPrev.confirmation_id)!;
      conf.secondPromptPresented = true;
      const a2 = await agent.run(hvUser, [
        { role: "user", content: "haa" },
        { role: "assistant", content: a1.reply },
        { role: "user", content: prompt },
        { role: "assistant", content: q.reply },
        { role: "user", content: "haan" },
      ]);
      assert.equal([...db.orders.values()].filter((o) => o.userId === hvUser.id).length, 1);
      assert.match(a2.reply, /2,?521/);
    });
  } finally {
    sim.stopAll();
  }
});

test("WT-11: conditional ₹400 preview keeps 1-dosa cart, saved ₹300 budget, and existing confirmation unchanged", async () => {
  const { db, sim, commerce, agent, makeUser } = setup();
  const user = makeUser({ budget: 300 });
  commerce.setSessionApprovedBudgetOverride(user.id, 400);
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const prev = commerce.previewOrder(user);
  const origConfId = prev.confirmation_id;
  db.confirmations.get(origConfId)!.presented = true;

  try {
    await withOffline(async () => {
      const res = await agent.run(user, [
        {
          role: "user",
          content: "Make it two D0001 dosas and keep my ₹400 total budget. Show the preview only if it fits.",
        },
      ]);
      const cart = commerce.viewCart(user).cart;
      assert.equal(cart.items.length, 1);
      assert.equal(cart.items[0].quantity, 1);
      assert.equal(cart.total, 389);
      assert.equal(user.budget, 300);
      assert.match(res.reply, /720/);
      assert.match(res.reply, /400/);
      assert.equal(
        res.toolTrace.some((t) => t.tool === "preview_order" && t.ok),
        false,
        "Must NOT generate a replacement preview when conditional 'only if it fits' fails"
      );
      const activeConfs = [...db.confirmations.values()].filter((c) => c.userId === user.id && !c.used);
      assert.equal(activeConfs.length, 1);
      assert.equal(activeConfs[0].confirmationId, origConfId);
    });
  } finally {
    sim.stopAll();
  }
});
