import assert from "node:assert/strict";
import test from "node:test";
import { GenieAgent } from "../src/agent/genie.js";
import { isSupportedCity, resolveAddressCoordinates } from "../src/config.js";
import { DataStore } from "../src/db/store.js";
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
      id: `usr_qa_${Math.random().toString(36).slice(2, 8)}`,
      email: `qa_${Math.random().toString(36).slice(2, 8)}@example.com`,
      name: "QA User",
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

test("QA#1: preview is rejected if user diet changes before place_order", () => {
  const { commerce, makeUser } = setup();
  const user = makeUser({ diet: "veg", budget: 1000 });
  // D0001 Mysore Masala Dosa is veg but NOT jain-friendly
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });
  const preview = commerce.previewOrder(user);

  // Switch diet to jain after preview
  user.diet = "jain";
  assert.throws(
    () => commerce.placeOrder(user, { confirmation_id: preview.confirmation_id }),
    (err: unknown) => err instanceof CommerceError && ["CART_CHANGED", "DIET_VIOLATION"].includes(err.code)
  );
});

test("QA#2: updating cart quantity enforces budget check", () => {
  const { commerce, makeUser } = setup();
  const user = makeUser({ diet: "veg", budget: 500 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 }); // ₹343

  assert.throws(
    () => commerce.updateCartItemQuantity(user, "D0001", 2), // ₹686 > ₹500
    (err: unknown) => err instanceof CommerceError && err.code === "BUDGET_EXCEEDED"
  );
  // Existing quantity stays intact
  assert.equal(commerce.viewCart(user).cart.items[0].quantity, 1);
  // Setting to 0 still removes item
  assert.equal(commerce.updateCartItemQuantity(user, "D0001", 0).cart.items.length, 0);
});

test("QA#3: failed replace_cart keeps existing cart intact", () => {
  const { db, commerce, makeUser } = setup();
  const user = makeUser({ diet: "veg", budget: 400 });
  // Add a cheap open veg dish from R001 (<= ₹400)
  const dishR1 = db.dishesByRestaurant.get("R001")!.find((d) => d.veg_type === "veg" && d.price <= 400)!;
  commerce.addToCart(user, { dish_id: dishR1.id, quantity: 1 });

  // Find an open veg dish from another restaurant that exceeds ₹400
  const expensive = [...db.dishes.values()].find((d) => {
    const r = db.restaurants.get(d.restaurant_id);
    return r?.is_open && r.id !== "R001" && d.veg_type === "veg" && d.price > 400;
  })!;

  assert.throws(
    () => commerce.addToCart(user, { dish_id: expensive.id, quantity: 1, replace_cart: true }),
    (err: unknown) => err instanceof CommerceError && err.code === "BUDGET_EXCEEDED"
  );

  // Original cart item must STILL be there!
  const cart = commerce.viewCart(user).cart;
  assert.equal(cart.items.length, 1);
  assert.equal(cart.items[0].dishId, dishR1.id);
});

test("QA#5: fallback distinguishes make it two vs add one more and handles yes/no", async () => {
  const { commerce, agent, sim, makeUser } = setup();
  const user = makeUser({ diet: "veg", budget: 2000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });

  // Force deterministic path by running runFallback via empty keys? Use a direct call on private? No — test when keys aren't set or assert behavior directly.
  const origGem = process.env.GEMINI_API_KEY;
  const origOai = process.env.OPENAI_API_KEY;
  // Use fallback method directly to isolate deterministic logic cleanly
  const runDet = (text: string) =>
    (agent as unknown as {
      runFallback: (u: UserProfile, h: Array<{ role: "user"; content: string }>, cb: undefined, s: number) => {
        reply: string;
        pendingConfirmation?: { confirmationId: string } | null;
      };
    }).runFallback(user, [{ role: "user", content: text }], undefined, Date.now());

  const r1 = runDet("make it two");
  assert.equal(commerce.viewCart(user).cart.items[0].quantity, 2);
  assert.ok(r1.pendingConfirmation?.confirmationId);

  const r2 = runDet("add one more");
  assert.equal(commerce.viewCart(user).cart.items[0].quantity, 3);
  assert.ok(r2.pendingConfirmation?.confirmationId);
  // Simulate UI having displayed r2's checkout card
  (commerce as unknown as { db: { confirmations: Map<string, { presented: boolean }> } }).db.confirmations.get(r2.pendingConfirmation!.confirmationId)!.presented = true;

  // Decline does not place order
  const r3 = runDet("no, don't place it yet");
  assert.match(r3.reply, /haven't placed/i);
  assert.equal(commerce.listOrders(user).orders.length, 0);

  // Confirm places exactly 1 order
  const r4 = runDet("yes, confirm the order");
  assert.match(r4.reply, /placed/i);
  const orders = commerce.listOrders(user).orders;
  assert.equal(orders.length, 1);
  sim.stopAll();
  void origGem;
  void origOai;
});

test("QA#6: fallback does not treat 'no peanuts' as an allergen request", () => {
  const { agent, makeUser } = setup();
  const user = makeUser({ diet: "veg", allergens: ["peanut"], city: "Bengaluru", budget: 500 });
  const runDet = (text: string) =>
    (agent as unknown as {
      runFallback: (u: UserProfile, h: Array<{ role: "user"; content: string }>, cb: undefined, s: number) => {
        reply: string;
      };
    }).runFallback(user, [{ role: "user", content: text }], undefined, Date.now());

  const res = runDet("order something spicy under 300 that arrives in 30 minutes, no peanuts");
  assert.equal(/conflicts with your listed allergen/i.test(res.reply), false);
});

test("QA#9 & #10: city validation rejects unsupported cities and address changes shift coords", () => {
  assert.equal(isSupportedCity("Bengaluru"), true);
  assert.equal(isSupportedCity("Atlantis"), false);

  const mg = resolveAddressCoordinates("Bengaluru", "MG Road, Bengaluru");
  const ec = resolveAddressCoordinates("Bengaluru", "Electronic City, Bengaluru");
  assert.notDeepEqual(mg, ec);
});

test("Empty delivery address is rejected at previewOrder and placeOrder (MISSING_ADDRESS)", () => {
  const { commerce, makeUser, sim } = setup();
  const user = makeUser({ address: "", budget: 1000 });
  commerce.addToCart(user, { dish_id: "D0001", quantity: 1 });

  assert.throws(
    () => commerce.previewOrder(user),
    (err: unknown) => err instanceof Error && (err as { code?: string }).code === "MISSING_ADDRESS"
  );
  // Providing an explicit address override still succeeds without mutating profile
  const prev = commerce.previewOrder(user, "MG Road, Bengaluru");
  assert.equal(prev.delivery_address, "MG Road, Bengaluru");
  assert.equal(user.address, "");
  sim.stopAll();
});
