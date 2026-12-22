import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { GenieAgent, isUnambiguousApproval } from "../src/agent/genie.js";
import { CONFIG } from "../src/config.js";
import { DataStore } from "../src/db/store.js";
import { extractExcludedAllergens, findAllergenConflicts } from "../src/lib/allergens.js";
import { computePayableTotal, requiresSecondConfirmation } from "../src/lib/guardrails.js";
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
      id: `usr_acc_${Math.random().toString(36).slice(2, 8)}`,
      email: `acc_${Math.random().toString(36).slice(2, 8)}@example.com`,
      name: "Acceptance User",
      passwordHash: "",
      diet: "veg",
      allergens: [],
      city: "Bengaluru",
      address: "MG Road, Bengaluru",
      lat: 12.9716,
      lng: 77.5946,
      budget: 1000,
      isEvalUser: true,
      pastOrderDishIds: [],
      createdAt: new Date().toISOString(),
      ...overrides,
    };
    db.users.set(u.id, u);
    return u;
  };

  const runDet = (user: UserProfile, text: string) =>
    (
      agent as unknown as {
        runFallback: (
          u: UserProfile,
          h: Array<{ role: "user"; content: string }>,
          cb: undefined,
          s: number
        ) => {
          reply: string;
          toolTrace: Array<{ tool: string; ok: boolean }>;
          pendingConfirmation?: { confirmationId: string; secondConfirmationId?: string | null } | null;
        };
      }
    ).runFallback(user, [{ role: "user", content: text }], undefined, Date.now());

  return { db, sim, commerce, agent, makeUser, runDet };
}

test("Confirmation: ETA question, conditional, and edit replies leave order unplaced", () => {
  const { commerce, makeUser, runDet, sim } = setup();
  const user = makeUser({ budget: 1000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  commerce.previewOrder(user);

  assert.equal(isUnambiguousApproval("Okay, what is the delivery ETA?"), false);
  assert.equal(isUnambiguousApproval("Yes, if it arrives in 20 minutes"), false);
  assert.equal(isUnambiguousApproval("Yes, change the address to Electronic City"), false);
  assert.equal(isUnambiguousApproval("Yes, add one more dosa"), false);
  assert.equal(isUnambiguousApproval("Yes, confirm the order"), true);

  const etaReply = runDet(user, "Okay, what is the delivery ETA?");
  assert.match(etaReply.reply, /haven't placed/i);
  assert.equal(commerce.listOrders(user).orders.length, 0);

  runDet(user, "Yes, if it arrives in 20 minutes");
  assert.equal(commerce.listOrders(user).orders.length, 0);

  runDet(user, "Yes, change the address to Electronic City");
  assert.equal(commerce.listOrders(user).orders.length, 0);

  // Decline then fresh preview then confirm places exactly 1 order
  runDet(user, "no, wait");
  assert.equal(commerce.listOrders(user).orders.length, 0);
  const freshPreview = commerce.previewOrder(user);
  const { db } = setup();
  void db;
  // Mark preview as already presented to simulate a rendered checkout card
  const storeRef = (commerce as unknown as { db: { confirmations: Map<string, { presented: boolean }> } }).db;
  storeRef.confirmations.get(freshPreview.confirmation_id)!.presented = true;
  runDet(user, "yes, confirm");
  assert.equal(commerce.listOrders(user).orders.length, 1);
  sim.stopAll();
});

test("Confirmation: Electronic City preview preserves address and rejects MG Road override", () => {
  const { db, commerce, makeUser, sim } = setup();
  const user = makeUser({ address: "MG Road, Bengaluru", budget: 1000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });

  const preview = commerce.previewOrder(user, "Electronic City, Bengaluru");
  assert.equal(preview.delivery_address, "Electronic City, Bengaluru");

  // Passing a different address at place_order must fail
  assert.throws(
    () =>
      commerce.placeOrder(user, {
        confirmation_id: preview.confirmation_id,
        delivery_address: "MG Road, Bengaluru",
      }),
    (err: unknown) => err instanceof CommerceError && err.code === "ADDRESS_CHANGED"
  );

  // Placing with preview confirmation uses Electronic City (NOT MG Road)
  const placed = commerce.placeOrder(user, { confirmation_id: preview.confirmation_id });
  assert.equal(placed.order.deliveryAddress, "Electronic City, Bengaluru");

  // Duplicate submit is blocked
  assert.throws(
    () => commerce.placeOrder(user, { confirmation_id: preview.confirmation_id }),
    (err: unknown) => err instanceof CommerceError && err.code === "CONFIRMATION_USED"
  );

  // Expired preview is blocked
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const expPreview = commerce.previewOrder(user);
  db.confirmations.get(expPreview.confirmation_id)!.expiresAt = Date.now() - 1000;
  assert.throws(
    () => commerce.placeOrder(user, { confirmation_id: expPreview.confirmation_id }),
    (err: unknown) => err instanceof CommerceError && err.code === "CONFIRMATION_EXPIRED"
  );
  sim.stopAll();
});

test("Confirmation: ₹2000 vs ₹2001 threshold enforced cleanly", () => {
  assert.equal(requiresSecondConfirmation(2000), false);
  assert.equal(requiresSecondConfirmation(2001), true);
});

test("Retry safety: mocked provider failure after add_to_cart does not replay and preserves toolTrace", async () => {
  const { agent, commerce, makeUser } = setup();
  const user = makeUser({ budget: 1000 });

  const origKey = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;

  try {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-gemini-key";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
    globalThis.fetch = (async () => {
      fetchCalls++;
      if (fetchCalls === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ functionCall: { name: "add_to_cart", args: { dish_id: "D0001", quantity: 1 } } }],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error("Simulated provider timeout after write");
    }) as typeof fetch;

    const result = await agent.run(user, [{ role: "user", content: "add Mysore Masala Dosa" }]);
    assert.equal(result.provider, "gemini-partial");
    assert.equal(result.toolTrace.length, 1);
    assert.equal(result.toolTrace[0].tool, "add_to_cart");
    assert.equal(result.toolTrace[0].ok, true);
    // Quantity must be 1 (NOT replayed to 2!)
    assert.equal(commerce.viewCart(user).cart.items[0].quantity, 1);
  } finally {
    globalThis.fetch = origFetch;
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origKey;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
  }
});

test("Allergens: one-time exclusions, aliases, combined requests, and conflict in existing cart", () => {
  assert.deepEqual(extractExcludedAllergens("without milk and peanuts").sort(), ["dairy", "peanut"]);
  assert.deepEqual(extractExcludedAllergens("a dessert with no dairy or peanuts").sort(), ["dairy", "peanut"]);
  assert.ok(findAllergenConflicts(["milk"], ["dairy"]).includes("dairy"));

  const { db, commerce, makeUser, runDet } = setup();
  const user = makeUser({ allergens: [], budget: 1000 });

  // Request without dairy on a profile with no dairy saved must NOT add dairy-tagged dish
  runDet(user, "a dessert with no dairy or peanuts");
  const cart1 = commerce.viewCart(user).cart;
  for (const item of cart1.items) {
    const conflicts = findAllergenConflicts(["dairy", "peanut"], item.allergens, item.dishName);
    assert.deepEqual(conflicts, []);
  }

  // Exclusions carry through to direct add_to_cart attempts
  const dairyDish = [...db.dishes.values()].find((d) => {
    const r = db.restaurants.get(d.restaurant_id);
    return r?.is_open && d.veg_type === "veg" && d.allergens.includes("dairy");
  })!;
  assert.throws(
    () => commerce.addToCart(user, { dish_id: dairyDish.id, quantity: 1, replace_cart: true }),
    (err: unknown) => err instanceof CommerceError && err.code === "ALLERGEN_CONFLICT"
  );

  // Newly excluded allergen already in cart -> warns and blocks checkout
  const u2 = makeUser({ allergens: [], budget: 1000 });
  commerce.addToCart(u2, { dish_id: dairyDish.id, quantity: 1 });
  const warn = runDet(u2, "actually no milk please");
  assert.match(warn.reply, /conflicts with your exclusion/i);
  assert.throws(
    () => commerce.previewOrder(u2),
    (err: unknown) => err instanceof CommerceError && err.code === "ALLERGEN_CONFLICT"
  );
});

test("Budget: payable total exact boundary, free-delivery threshold, ₹375 profile, and cap carryover", () => {
  // Both sides of free delivery threshold (₹499)
  assert.equal(computePayableTotal(498).deliveryFee, 29);
  assert.equal(computePayableTotal(499).deliveryFee, 0);

  const { commerce, makeUser, runDet } = setup();

  // D0001 subtotal ₹343 -> payable ₹389
  const exactUser = makeUser({ budget: 389 });
  commerce.addToCart(exactUser, { dish_id: "D0001", quantity: 1 });
  assert.equal(commerce.previewOrder(exactUser).total, 389);

  // ₹1 below payable total fails
  const belowUser = makeUser({ budget: 388 });
  assert.throws(
    () => commerce.addToCart(belowUser, { dish_id: "D0001", quantity: 1 }),
    (err: unknown) => err instanceof CommerceError && err.code === "BUDGET_EXCEEDED"
  );

  // ₹375 saved profile rejects ₹389 preview
  const u375 = makeUser({ budget: 375 });
  assert.throws(
    () => commerce.addToCart(u375, { dish_id: "D0001", quantity: 1 }),
    (err: unknown) => err instanceof CommerceError && err.code === "BUDGET_EXCEEDED"
  );

  // Two dosas under ₹300 must NEVER produce a ₹601 cart
  const twoUser = makeUser({ budget: 1000 });
  runDet(twoUser, "two dosas under ₹300");
  const cTwo = commerce.viewCart(twoUser).cart;
  assert.ok(cTwo.items.length === 0 || cTwo.total <= 300);

  // Lower ₹400 chat cap carries through "make it two" on ₹1,000 profile & preserves cart on rejection
  const capUser = makeUser({ budget: 1000 });
  runDet(capUser, "add one Mysore Masala Dosa under ₹400");
  if (commerce.viewCart(capUser).cart.items.length === 1) {
    const before = commerce.viewCart(capUser).cart.items[0].quantity;
    runDet(capUser, "make it two");
    const after = commerce.viewCart(capUser).cart;
    assert.ok(after.total <= 400);
    assert.equal(after.items[0].quantity, before);
  }
});

test("Remaining: quantity reduction from 3→2, accurate reply numbers, and less-spicy swap", () => {
  const { db, commerce, makeUser, runDet } = setup();
  const user = makeUser({ budget: 2000 });
  // D0001 Mysore Masala Dosa (spice 4/5) at R001 (which has milder veg dishes)
  commerce.addToCart(user, { dish_id: "D0001", quantity: 3 });

  const reduced = runDet(user, "make it two");
  const cartAfter = commerce.viewCart(user).cart;
  assert.equal(cartAfter.items[0].quantity, 2);
  assert.match(reduced.reply, /\*\*2x\*\*/);
  assert.ok(reduced.reply.includes(`₹${cartAfter.total}`));

  // Less-spicy swap replaces D0001 (spice 4) with strictly milder dish
  const swapped = runDet(user, "swap for something less spicy");
  const cartSwapped = commerce.viewCart(user).cart;
  assert.equal(cartSwapped.items.length, 1);
  assert.notEqual(cartSwapped.items[0].dishId, "D0001");
  const newDish = db.dishes.get(cartSwapped.items[0].dishId)!;
  assert.ok(newDish.spice_level < 4);
  assert.ok(swapped.reply.includes(newDish.name));
});

test("Remaining: PUT /api/auth/profile validates atomically before mutating diet", async () => {
  const { app, simulator } = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const email = `atomic_${Date.now()}@example.com`;
    const signup = await fetch(`${baseUrl}/api/auth/signup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        password: "Password123!",
        name: "Atomic User",
        diet: "veg",
        city: "Bengaluru",
        budget: 500,
      }),
    });
    assert.equal(signup.status, 201);
    const { token } = (await signup.json()) as { token: string };

    // Send valid diet change + invalid city -> must return 400 AND NOT change diet!
    const badUpdate = await fetch(`${baseUrl}/api/auth/profile`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ diet: "jain", city: "Atlantis" }),
    });
    assert.equal(badUpdate.status, 400);

    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    const { user } = (await meRes.json()) as { user: { diet: string; city: string } };
    assert.equal(user.diet, "veg");
    assert.equal(user.city, "Bengaluru");
  } finally {
    simulator.stopAll();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
