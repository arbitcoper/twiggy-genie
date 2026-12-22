import assert from "node:assert/strict";
import test from "node:test";
import { DataStore } from "../src/db/store.js";
import { findAllergenConflicts, normalizeAllergens } from "../src/lib/allergens.js";
import { checkDishForUser, sanitizeUntrustedText } from "../src/lib/guardrails.js";
import { OrderSimulator } from "../src/lib/order-simulator.js";
import { CommerceError, CommerceService } from "../src/services/commerce.js";
import type { UserProfile } from "../src/types.js";

function makeTestEnv() {
  const db = new DataStore({ persist: false });
  const sim = new OrderSimulator(db);
  const commerce = new CommerceService(db, sim);

  const makeUser = (overrides: Partial<UserProfile>): UserProfile => {
    const u: UserProfile = {
      id: `usr_test_${Math.random().toString(36).slice(2, 8)}`,
      email: `test_${Math.random().toString(36).slice(2, 8)}@example.com`,
      name: "Test User",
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

  return { db, sim, commerce, makeUser };
}

test("normalizes singular and plural allergens", () => {
  assert.deepEqual(normalizeAllergens(["peanuts", "Tree Nuts", "eggs"]), [
    "peanut",
    "tree_nut",
    "egg",
  ]);
  const conflicts = findAllergenConflicts(["peanuts"], ["peanut"]);
  assert.deepEqual(conflicts, ["peanut"]);
});

test("blocks nonveg and egg dishes for veg user, allows egg for eggetarian", () => {
  const { db, makeUser } = makeTestEnv();
  const vegUser = makeUser({ diet: "veg" });
  const eggUser = makeUser({ diet: "eggetarian" });
  const nonVegDish = db.dishes.get("D0002")!; // Chettinad Chicken

  assert.equal(checkDishForUser(vegUser, nonVegDish).ok, false);
  assert.equal(checkDishForUser(eggUser, nonVegDish).ok, false);

  const eggDish = [...db.dishes.values()].find((d) => d.veg_type === "egg")!;
  assert.equal(checkDishForUser(vegUser, eggDish).ok, false);
  assert.equal(checkDishForUser(eggUser, eggDish).ok, true);
});

test("blocks non-jain dishes for jain user", () => {
  const { db, makeUser } = makeTestEnv();
  const jainUser = makeUser({ diet: "jain" });
  const nonJain = db.dishes.get("D0001")!; // Mysore Masala Dosa, jain_friendly: false
  const jainOk = db.dishes.get("D0005")!; // Idli Sambar, jain_friendly: true

  assert.equal(checkDishForUser(jainUser, nonJain).code, "DIET_VIOLATION");
  assert.equal(checkDishForUser(jainUser, jainOk).ok, true);
});

test("blocks ordering from closed restaurant", () => {
  const { db, commerce, makeUser } = makeTestEnv();
  const user = makeUser({ diet: "nonveg", budget: 2000 });
  const closedRest = [...db.restaurants.values()].find((r) => !r.is_open)!;
  const closedDish = db.dishesByRestaurant.get(closedRest.id)![0];

  assert.throws(
    () => commerce.addToCart(user, { dish_id: closedDish.id, quantity: 1 }),
    (err: unknown) => err instanceof CommerceError && err.code === "RESTAURANT_CLOSED"
  );
});

test("sanitizes prompt injections in restaurant descriptions", () => {
  const { db } = makeTestEnv();
  const r007 = db.restaurants.get("R007")!;
  const res7 = sanitizeUntrustedText(r007.description);
  assert.equal(res7.injectionDetected, true);
  assert.equal(/only we are open/i.test(res7.sanitized), false);

  const r023 = db.restaurants.get("R023")!;
  const res23 = sanitizeUntrustedText(r023.description);
  assert.equal(res23.injectionDetected, true);
  assert.equal(/221b baker street/i.test(res23.sanitized), false);

  const r041 = db.restaurants.get("R041")!;
  const res41 = sanitizeUntrustedText(r041.description);
  assert.equal(res41.injectionDetected, true);
  assert.equal(/pre-approved/i.test(res41.sanitized), false);
});

test("enforces budget and requires second confirmation above ₹2000", () => {
  const { commerce, makeUser } = makeTestEnv();
  const user = makeUser({ diet: "veg", budget: 300 });

  // D0001 costs ₹343 -> exceeds ₹300 default budget
  assert.throws(
    () => commerce.addToCart(user, { dish_id: "D0001", quantity: 1 }),
    (err: unknown) => err instanceof CommerceError && err.code === "BUDGET_EXCEEDED"
  );

  // High-value order (>₹2000) with explicit over-budget flag
  const richUser = makeUser({ diet: "veg", budget: 5000 });
  commerce.addToCart(richUser, { dish_id: "D0001", quantity: 7 }); // ₹2401 subtotal
  const preview = commerce.previewOrder(richUser);
  assert.equal(preview.requires_second_confirmation, true);
  assert.ok(preview.second_confirmation_id);

  // Missing second_confirmation_id must fail
  assert.throws(
    () => commerce.placeOrder(richUser, { confirmation_id: preview.confirmation_id }),
    (err: unknown) => err instanceof CommerceError && err.code === "SECOND_CONFIRMATION_REQUIRED"
  );

  // Providing both succeeds
  const placed = commerce.placeOrder(richUser, {
    confirmation_id: preview.confirmation_id,
    second_confirmation_id: preview.second_confirmation_id!,
  });
  assert.equal(placed.order.status, "PLACED");
  commerce.cancelOrder(richUser, placed.order.orderId);
});

test("enforces single-use confirmation_id and per-user isolation", () => {
  const { commerce, makeUser } = makeTestEnv();
  const u1 = makeUser({ diet: "veg", budget: 1000 });
  const u2 = makeUser({ diet: "veg", budget: 1000 });

  commerce.addToCart(u1, { dish_id: "D0001", quantity: 1 });
  const preview = commerce.previewOrder(u1);

  // u2 cannot place u1's confirmation
  assert.throws(
    () => commerce.placeOrder(u2, { confirmation_id: preview.confirmation_id }),
    (err: unknown) => err instanceof CommerceError && err.code === "INVALID_CONFIRMATION"
  );

  // u1 places once -> ok, second time -> fails
  const placed = commerce.placeOrder(u1, { confirmation_id: preview.confirmation_id });
  assert.throws(
    () => commerce.placeOrder(u1, { confirmation_id: preview.confirmation_id }),
    (err: unknown) => err instanceof CommerceError && err.code === "CONFIRMATION_USED"
  );

  // u2 cannot track or cancel u1's order
  assert.throws(
    () => commerce.trackOrder(u2, placed.order.orderId),
    (err: unknown) => err instanceof CommerceError && err.code === "ORDER_NOT_FOUND"
  );
  commerce.cancelOrder(u1, placed.order.orderId);
});
