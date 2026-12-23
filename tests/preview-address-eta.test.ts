import assert from "node:assert/strict";
import test from "node:test";
import { resolveAddressCoordinates } from "../src/config.js";
import { DataStore } from "../src/db/store.js";
import { OrderSimulator } from "../src/lib/order-simulator.js";
import { CommerceError, CommerceService } from "../src/services/commerce.js";
import type { UserProfile } from "../src/types.js";

function setup() {
  const db = new DataStore({ persist: false });
  const sim = new OrderSimulator(db);
  const commerce = new CommerceService(db, sim);
  const makeUser = (overrides: Partial<UserProfile> = {}): UserProfile => {
    const u: UserProfile = {
      id: `usr_eta_${Math.random().toString(36).slice(2, 8)}`,
      email: `eta_${Math.random().toString(36).slice(2, 8)}@example.com`,
      name: "ETA User",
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
  return { db, sim, commerce, makeUser };
}

test("Alternate-address preview computes ETA from preview address without mutating saved profile", () => {
  const { commerce, sim, makeUser } = setup();
  const mgUser = makeUser({ address: "MG Road, Bengaluru" });
  const ecCoords = resolveAddressCoordinates("Bengaluru", "Electronic City, Bengaluru");
  const ecProfileUser = makeUser({
    address: "Electronic City, Bengaluru",
    lat: ecCoords.lat,
    lng: ecCoords.lng,
  });

  // Baseline ETAs
  commerce.addToCart(mgUser, { dish_id: "D0001", quantity: 1 });
  const mgPreview = commerce.previewOrder(mgUser);

  commerce.addToCart(ecProfileUser, { dish_id: "D0001", quantity: 1 });
  const ecProfilePreview = commerce.previewOrder(ecProfileUser);
  assert.notEqual(mgPreview.estimated_eta_minutes, ecProfilePreview.estimated_eta_minutes);

  // Override preview address on MG Road profile to Electronic City
  const overridePreview = commerce.previewOrder(mgUser, "Electronic City, Bengaluru");
  assert.equal(overridePreview.delivery_address, "Electronic City, Bengaluru");
  assert.equal(overridePreview.estimated_eta_minutes, ecProfilePreview.estimated_eta_minutes);
  assert.notEqual(overridePreview.estimated_eta_minutes, mgPreview.estimated_eta_minutes);

  // Saved profile address & coords MUST remain unchanged!
  assert.equal(mgUser.address, "MG Road, Bengaluru");
  assert.equal(mgUser.lat, 12.9716);
  assert.equal(mgUser.lng, 77.5946);

  // Reject genuine address change on place_order
  assert.throws(
    () =>
      commerce.placeOrder(mgUser, {
        confirmation_id: overridePreview.confirmation_id,
        delivery_address: "Indiranagar, Bengaluru",
      }),
    (err: unknown) => err instanceof CommerceError && err.code === "ADDRESS_CHANGED"
  );
  assert.equal(commerce.listOrders(mgUser).orders.length, 0);

  // Place with formatting-equivalent address -> stores previewed address & previewed ETA
  const placed = commerce.placeOrder(mgUser, {
    confirmation_id: overridePreview.confirmation_id,
    delivery_address: "  electronic city,   bengaluru. ",
  });
  assert.equal(placed.order.deliveryAddress, "Electronic City, Bengaluru");
  assert.equal(placed.order.estimatedEtaMinutes, ecProfilePreview.estimated_eta_minutes);

  // Tracking returns the exact same ETA as the preview & stored order
  const tracked = commerce.trackOrder(mgUser, placed.order.orderId);
  assert.equal(tracked.order.estimatedEtaMinutes, ecProfilePreview.estimated_eta_minutes);
  assert.equal(tracked.order.deliveryAddress, "Electronic City, Bengaluru");

  // Profile still untouched after placement
  assert.equal(mgUser.address, "MG Road, Bengaluru");
  sim.stopAll();
});
