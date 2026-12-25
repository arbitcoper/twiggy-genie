import assert from "node:assert/strict";
import test from "node:test";
import { GenieAgent } from "../src/agent/genie.js";
import { CONFIG } from "../src/config.js";
import { DataStore } from "../src/db/store.js";
import { OrderSimulator } from "../src/lib/order-simulator.js";
import { CommerceError, CommerceService } from "../src/services/commerce.js";
import type { UserProfile } from "../src/types.js";

function setup() {
  const db = new DataStore();
  const sim = new OrderSimulator(db);
  const commerce = new CommerceService(db, sim);
  const agent = new GenieAgent(db, commerce);
  const makeUser = (overrides: Partial<UserProfile> = {}): UserProfile => ({
    id: `u_${Math.random().toString(36).slice(2)}`,
    email: "city@example.com",
    name: "City Tester",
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

test("get_menu rejects another city's restaurant by default (CITY_MISMATCH)", () => {
  const { commerce, makeUser, sim } = setup();
  const user = makeUser({ city: "Bengaluru" });
  try {
    assert.throws(
      () => commerce.getMenu(user, "R101"), // Dosa Darbar 101 in Pune
      (err: unknown) =>
        err instanceof CommerceError &&
        err.code === "CITY_MISMATCH" &&
        /Pune/.test(err.message) &&
        /Bengaluru/.test(err.message)
    );
    // Same-city restaurant works normally
    const blr = commerce.getMenu(user, "R001");
    assert.equal(blr.restaurant.city, "Bengaluru");
  } finally {
    sim.stopAll();
  }
});

test("Session city override: 'consider Pune as my location', browse Pune, reset back to Bengaluru", async () => {
  const { commerce, agent, makeUser, sim } = setup();
  const user = makeUser({ city: "Bengaluru", address: "MG Road, Bengaluru" });
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
  (CONFIG as { openaiApiKey: string }).openaiApiKey = "";

  try {
    // Switch session city to Pune
    const switchRes = await agent.run(user, [{ role: "user", content: "consider Pune as my location" }]);
    assert.match(switchRes.reply, /Pune/);
    assert.equal(user.city, "Bengaluru", "saved profile city must stay unchanged");
    assert.equal(user.address, "MG Road, Bengaluru", "saved profile address must stay unchanged");
    assert.equal(commerce.getEffectiveCity(user), "Pune");

    // Now Pune R101 is allowed and Bengaluru R001 is rejected
    const puneMenu = commerce.getMenu(user, "R101");
    assert.equal(puneMenu.restaurant.city, "Pune");
    assert.equal(commerce.searchRestaurants(user, {}).city, "Pune");
    assert.throws(
      () => commerce.getMenu(user, "R001"),
      (err: unknown) => err instanceof CommerceError && err.code === "CITY_MISMATCH"
    );

    // Unsupported city leaves activeCity as Pune
    const badRes = await agent.run(user, [{ role: "user", content: "consider Mars as my location" }]);
    assert.match(badRes.reply, /not a supported city/i);
    assert.equal(commerce.getEffectiveCity(user), "Pune");

    // Reset back to saved location
    const resetRes = await agent.run(user, [{ role: "user", content: "back to my saved location" }]);
    assert.match(resetRes.reply, /Bengaluru/);
    assert.equal(commerce.getEffectiveCity(user), "Bengaluru");
    assert.equal(commerce.getSessionConstraints(user.id).activeCity, null);
    assert.equal(commerce.searchRestaurants(user, {}).city, "Bengaluru");
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    sim.stopAll();
  }
});

test("Stop turn snapshot/restore reverts session activeCity atomically", () => {
  const { commerce, makeUser, sim } = setup();
  const user = makeUser({ city: "Bengaluru" });
  try {
    const snap = commerce.snapshotUserTurnState(user);
    commerce.setSessionActiveCity(user.id, "Mumbai");
    assert.equal(commerce.getEffectiveCity(user), "Mumbai");
    commerce.restoreUserTurnState(user, snap);
    assert.equal(commerce.getEffectiveCity(user), "Bengaluru");
    assert.equal(commerce.getSessionConstraints(user.id).activeCity, null);
  } finally {
    sim.stopAll();
  }
});
