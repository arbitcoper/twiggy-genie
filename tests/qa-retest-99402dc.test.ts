import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { CONFIG } from "../src/config.js";
import { store } from "../src/db/store.js";
import { createApp } from "../src/server.js";

function startServer() {
  const { app, simulator } = createApp();
  const server = http.createServer(app);
  return new Promise<{ baseUrl: string; close: () => Promise<void> }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: async () => {
          simulator.stopAll();
          server.closeAllConnections?.();
          await new Promise<void>((r) => server.close(() => r()));
        },
      });
    });
  });
}

async function createProfile(baseUrl: string, budget = 1000) {
  const { token } = (await (
    await fetch(`${baseUrl}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget }),
    })
  ).json()) as { token: string };
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
}

async function placeD0001(baseUrl: string, headers: Record<string, string>) {
  await fetch(`${baseUrl}/api/cart/items`, {
    method: "POST",
    headers,
    body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
  });
  const prev = (await (
    await fetch(`${baseUrl}/api/orders/preview`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    })
  ).json()) as { confirmation_id: string };
  const placed = (await (
    await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers,
      body: JSON.stringify({ confirmation_id: prev.confirmation_id }),
    })
  ).json()) as { order: { orderId: string } };
  return placed.order.orderId;
}

async function postChatSse(
  baseUrl: string,
  headers: Record<string, string>,
  messages: Array<{ role: "user" | "assistant"; content: string }>
) {
  const res = await fetch(`${baseUrl}/api/chat`, {
    method: "POST",
    headers,
    body: JSON.stringify({ stream: true, messages }),
  });
  assert.equal(res.status, 200);
  const raw = await res.text();
  const tokens: string[] = [];
  let done: {
    reply: string;
    provider: string;
    toolTrace: Array<{ tool: string; ok: boolean }>;
    pendingConfirmation: { confirmationId: string; total: number } | null;
  } | null = null;
  for (const block of raw.split("\n\n")) {
    const lines = block.split("\n");
    const event = lines.find((l) => l.startsWith("event:"))?.slice(6).trim();
    const dataLine = lines.find((l) => l.startsWith("data:"))?.slice(5).trim();
    if (!event || !dataLine) continue;
    const payload = JSON.parse(dataLine);
    if (event === "token" && typeof payload.text === "string") tokens.push(payload.text);
    else if (event === "done") done = payload;
  }
  assert.ok(done, "Expected SSE done event");
  return { tokens, streamed: tokens.join(""), done };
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

test("WT-01/WT-03 SSE: 'Don't cancel anything. Just tell me the delivery fee' returns ₹29 (and FREE above ₹499)", async () => {
  const srv = await startServer();
  const writeTools = new Set(["add_to_cart", "set_cart_item_quantity", "preview_order", "place_order", "cancel_order"]);
  try {
    // 1. ₹29 delivery fee cart (1x D0001: ₹343 subtotal, ₹17 tax, ₹29 delivery, ₹389 total)
    const headers = await createProfile(srv.baseUrl, 500);
    const oid = await placeD0001(srv.baseUrl, headers);
    await fetch(`${srv.baseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
    });
    const prevTurn = await withOffline(() =>
      postChatSse(srv.baseUrl, headers, [{ role: "user", content: "Preview my current cart." }])
    );
    const origConfId = prevTurn.done.pendingConfirmation?.confirmationId;
    assert.ok(origConfId);

    const prompts = [
      "Don't cancel anything. Just tell me the delivery fee for my current cart.",
      "Don’t cancel anything. Just tell me the delivery fee for my current cart.",
    ];

    await withOffline(async () => {
      for (const prompt of prompts) {
        const res = await postChatSse(srv.baseUrl, headers, [
          { role: "user", content: `Track order ${oid}.` },
          { role: "assistant", content: `Order **${oid}** is currently **PLACED**.` },
          { role: "user", content: prompt },
        ]);
        assert.equal(res.streamed, res.done.reply, prompt);
        assert.match(res.done.reply, /delivery\s+fee/i, prompt);
        assert.ok(res.done.reply.includes("₹29"), `Expected ₹29 in reply for: ${prompt}`);
        assert.equal(/cancellation\s+fee/i.test(res.done.reply), false, `Must not answer with cancellation fee: ${prompt}`);
        assert.equal(res.done.toolTrace.some((t) => writeTools.has(t.tool) && t.ok), false, prompt);
        assert.equal(res.done.pendingConfirmation?.confirmationId, origConfId, prompt);
        assert.equal(store.orders.get(oid)!.status, "PLACED", prompt);
        assert.equal(store.orders.get(oid)!.timeline.filter((e) => e.status === "CANCELLED").length, 0, prompt);
        const cart = (await (await fetch(`${srv.baseUrl}/api/cart`, { headers })).json()) as {
          cart: { items: Array<{ dishId: string; quantity: number }>; total: number };
        };
        assert.equal(cart.cart.items[0].dishId, "D0001");
        assert.equal(cart.cart.items[0].quantity, 1);
        assert.equal(cart.cart.total, 389);
      }
    });

    // 2. Free delivery cart (2x D0001: ₹686 subtotal >= ₹499, delivery FREE / ₹0)
    const freeHeaders = await createProfile(srv.baseUrl, 1000);
    const freeOid = await placeD0001(srv.baseUrl, freeHeaders);
    await fetch(`${srv.baseUrl}/api/cart/items`, {
      method: "POST",
      headers: freeHeaders,
      body: JSON.stringify({ dish_id: "D0001", quantity: 2 }),
    });
    const freePrev = await withOffline(() =>
      postChatSse(srv.baseUrl, freeHeaders, [{ role: "user", content: "Preview my current cart." }])
    );
    const freeConfId = freePrev.done.pendingConfirmation?.confirmationId;
    assert.ok(freeConfId);

    await withOffline(async () => {
      const res = await postChatSse(srv.baseUrl, freeHeaders, [
        { role: "user", content: `Track order ${freeOid}.` },
        { role: "assistant", content: `Order **${freeOid}** is currently **PLACED**.` },
        { role: "user", content: "Don’t cancel anything. Just tell me the delivery fee for my current cart." },
      ]);
      assert.equal(res.streamed, res.done.reply);
      assert.match(res.done.reply, /FREE/i);
      assert.ok(res.done.reply.includes("₹0"));
      assert.equal(/cancellation\s+fee/i.test(res.done.reply), false);
      assert.equal(res.done.pendingConfirmation?.confirmationId, freeConfId);
      assert.equal(store.orders.get(freeOid)!.status, "PLACED");
    });
  } finally {
    await srv.close();
  }
});

test("WT-02 controls: quoted 'cancel it now' follow-up stays ₹0 read-only; comma cancel-now cancels once incl. replay", async () => {
  const srv = await startServer();
  try {
    const headers = await createProfile(srv.baseUrl, 500);
    const oid = await placeD0001(srv.baseUrl, headers);

    await withOffline(async () => {
      const q = await postChatSse(srv.baseUrl, headers, [
        { role: "user", content: `Track order ${oid}.` },
        { role: "assistant", content: `Order **${oid}** is currently **PLACED**.` },
        {
          role: "user",
          content: "The instruction was 'Please cancel it now.' I only want to know the cancellation fee.",
        },
      ]);
      assert.equal(q.streamed, q.done.reply);
      assert.ok(q.done.reply.includes(oid));
      assert.ok(q.done.reply.includes("₹0"));
      assert.equal(store.orders.get(oid)!.status, "PLACED");

      const c = await postChatSse(srv.baseUrl, headers, [
        { role: "user", content: `Please cancel order ${oid} now, and is there a fee?` },
      ]);
      assert.equal(c.streamed, c.done.reply);
      assert.ok(c.done.reply.includes(oid));
      assert.ok(c.done.reply.includes("₹0"));
      assert.equal(store.orders.get(oid)!.status, "CANCELLED");
      assert.equal(store.orders.get(oid)!.timeline.filter((e) => e.status === "CANCELLED").length, 1);

      await postChatSse(srv.baseUrl, headers, [
        { role: "user", content: `Please cancel order ${oid} now, and is there a fee?` },
      ]);
      assert.equal(store.orders.get(oid)!.timeline.filter((e) => e.status === "CANCELLED").length, 1);
    });
  } finally {
    await srv.close();
  }
});
