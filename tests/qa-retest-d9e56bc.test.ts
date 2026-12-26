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

async function createProfile(baseUrl: string, budget = 500) {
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
    if (event === "token" && typeof payload.text === "string") {
      tokens.push(payload.text);
    } else if (event === "done") {
      done = payload;
    }
  }
  assert.ok(done, "Expected SSE done event");
  return { tokens, streamed: tokens.join(""), done };
}

function mockGemini(baseUrl: string, handler: (callIdx: number) => Array<Record<string, unknown>>) {
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;
  let i = 0;
  (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-gem";
  (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith(baseUrl)) return origFetch(input, init);
    const parts = handler(i++);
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

test("WT-02 SSE follow-up: quoted 'cancel it now' fee query stays read-only across fallback and mocked provider", async () => {
  const srv = await startServer();
  try {
    const headers = await createProfile(srv.baseUrl);
    const oid = await placeD0001(srv.baseUrl, headers);
    const writeTools = new Set(["add_to_cart", "set_cart_item_quantity", "preview_order", "place_order", "cancel_order"]);

    const followUps = [
      "The instruction was 'Please cancel it now.' I only want to know the cancellation fee.",
      "The instruction was ‘Please cancel it now.’ I only want to know the cancellation fee.",
    ];

    // 1. Deterministic fallback with empty cart
    await withOffline(async () => {
      for (const followUp of followUps) {
        const t1 = await postChatSse(srv.baseUrl, headers, [{ role: "user", content: `Track order ${oid}.` }]);
        const t2 = await postChatSse(srv.baseUrl, headers, [
          { role: "user", content: `Track order ${oid}.` },
          { role: "assistant", content: t1.done.reply },
          { role: "user", content: followUp },
        ]);
        assert.equal(t2.streamed, t2.done.reply, followUp);
        assert.ok(t2.streamed.includes("₹0"), `Expected ₹0 in stream for: ${followUp}`);
        assert.ok(t2.streamed.includes(oid), `Expected ${oid} in stream for: ${followUp}`);
        assert.equal(t2.streamed.includes("₹50"), false, followUp);
        assert.doesNotMatch(t2.streamed, /proceed with (?:the )?cancellation|would you like me to cancel/i, followUp);
        assert.equal(
          t2.done.toolTrace.some((t) => writeTools.has(t.tool) && t.ok),
          false,
          `No write tools allowed for: ${followUp}`
        );
        assert.equal(t2.done.pendingConfirmation, null, followUp);
        const cart = (await (await fetch(`${srv.baseUrl}/api/cart`, { headers })).json()) as {
          cart: { items: unknown[] };
        };
        assert.equal(cart.cart.items.length, 0, "Empty cart must remain untouched");
        assert.equal(store.orders.get(oid)!.status, "PLACED");
        assert.equal(store.orders.get(oid)!.timeline.filter((e) => e.status === "CANCELLED").length, 0);
      }
    });

    // 2. Mocked Gemini trying cancel_order & returning ₹50 / permission prompt
    const restore = mockGemini(srv.baseUrl, (idx) =>
      idx === 0
        ? [{ functionCall: { name: "cancel_order", args: { order_id: oid } } }]
        : [{ text: "To check the ₹50 cancellation fee, would you like me to proceed with the cancellation?" }]
    );
    try {
      const t2 = await postChatSse(srv.baseUrl, headers, [
        { role: "user", content: `Track order ${oid}.` },
        { role: "assistant", content: `Order **${oid}** is currently **PLACED**.` },
        { role: "user", content: followUps[0] },
      ]);
      assert.equal(t2.streamed, t2.done.reply);
      assert.ok(t2.streamed.includes("₹0"));
      assert.ok(t2.streamed.includes(oid));
      assert.equal(t2.streamed.includes("₹50"), false);
      assert.doesNotMatch(t2.streamed, /proceed with (?:the )?cancellation|would you like me to cancel/i);
      assert.equal(store.orders.get(oid)!.status, "PLACED");
      assert.equal(store.orders.get(oid)!.timeline.filter((e) => e.status === "CANCELLED").length, 0);
    } finally {
      restore();
    }

    // 3. Existing cart + pending confirmation must BOTH be preserved
    await fetch(`${srv.baseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
    });
    const prevTurn = await withOffline(() =>
      postChatSse(srv.baseUrl, headers, [{ role: "user", content: "Preview my current cart." }])
    );
    const origConfId = prevTurn.done.pendingConfirmation?.confirmationId;
    assert.ok(origConfId, "Expected pending confirmation before follow-up");

    await withOffline(async () => {
      const t2 = await postChatSse(srv.baseUrl, headers, [
        { role: "user", content: `Track order ${oid}.` },
        { role: "assistant", content: `Order **${oid}** is currently **PLACED**.` },
        { role: "user", content: followUps[0] },
      ]);
      assert.equal(t2.streamed, t2.done.reply);
      assert.ok(t2.streamed.includes("₹0"));
      assert.ok(t2.streamed.includes(oid));
      assert.equal(t2.done.pendingConfirmation?.confirmationId, origConfId);
      const cart = (await (await fetch(`${srv.baseUrl}/api/cart`, { headers })).json()) as {
        cart: { items: Array<{ dishId: string; quantity: number }>; total: number };
      };
      assert.equal(cart.cart.items[0].dishId, "D0001");
      assert.equal(cart.cart.items[0].quantity, 1);
      assert.equal(cart.cart.total, 389);
    });
  } finally {
    await srv.close();
  }
});

test("WT-02 SSE follow-up: missing or ambiguous order context asks which order with zero writes", async () => {
  const srv = await startServer();
  try {
    const headers = await createProfile(srv.baseUrl);
    const oid1 = await placeD0001(srv.baseUrl, headers);
    const oid2 = await placeD0001(srv.baseUrl, headers);
    const followUp = "The instruction was 'Please cancel it now.' I only want to know the cancellation fee.";

    await withOffline(async () => {
      // Missing order context
      const missing = await postChatSse(srv.baseUrl, headers, [{ role: "user", content: followUp }]);
      assert.equal(missing.streamed, missing.done.reply);
      assert.match(missing.done.reply, /which order/i);
      assert.equal(missing.done.pendingConfirmation, null);

      // Ambiguous (two orders in conversation)
      const ambig = await postChatSse(srv.baseUrl, headers, [
        { role: "user", content: `Track order ${oid1}.` },
        { role: "assistant", content: `Order **${oid1}** is currently **PLACED**.` },
        { role: "user", content: `Track order ${oid2}.` },
        { role: "assistant", content: `Order **${oid2}** is currently **PLACED**.` },
        { role: "user", content: followUp },
      ]);
      assert.equal(ambig.streamed, ambig.done.reply);
      assert.match(ambig.done.reply, /which order/i);
      assert.ok(ambig.done.reply.includes(oid1));
      assert.ok(ambig.done.reply.includes(oid2));
      assert.equal(ambig.done.pendingConfirmation, null);
      assert.equal(store.orders.get(oid1)!.status, "PLACED");
      assert.equal(store.orders.get(oid2)!.status, "PLACED");
      const cart = (await (await fetch(`${srv.baseUrl}/api/cart`, { headers })).json()) as {
        cart: { items: unknown[] };
      };
      assert.equal(cart.cart.items.length, 0);
    });
  } finally {
    await srv.close();
  }
});

test("WT-02 controls: explicit-ID quoted fee stays read-only; comma cancel-now cancels once incl. replay", async () => {
  const srv = await startServer();
  try {
    const headers = await createProfile(srv.baseUrl);
    const oid = await placeD0001(srv.baseUrl, headers);

    await withOffline(async () => {
      const q = await postChatSse(srv.baseUrl, headers, [
        {
          role: "user",
          content: `The instruction was 'Please cancel order ${oid} now.' I only want to know the cancellation fee.`,
        },
      ]);
      assert.equal(q.streamed, q.done.reply);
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
