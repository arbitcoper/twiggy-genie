import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { CONFIG } from "../src/config.js";
import { createApp } from "../src/server.js";

function startServer() {
  const { app, simulator, commerce } = createApp();
  const server = http.createServer(app);
  return new Promise<{
    baseUrl: string;
    commerce: typeof commerce;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        commerce,
        close: async () => {
          simulator.stopAll();
          await new Promise<void>((r) => server.close(() => r()));
        },
      });
    });
  });
}

async function readSseUntil(
  res: Response,
  predicate: (event: string, data: Record<string, unknown>) => boolean,
  timeoutMs = 4000
): Promise<{ events: Array<{ event: string; data: Record<string, unknown> }> }> {
  assert.ok(res.body);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const readP = reader.read();
    const timerP = new Promise<{ done: true; value: undefined }>((resolve) =>
      setTimeout(() => resolve({ done: true, value: undefined }), Math.max(50, deadline - Date.now()))
    );
    const { done, value } = await Promise.race([readP, timerP]);
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      let ev = "";
      let dataStr = "";
      for (const line of block.split("\n")) {
        if (line.startsWith("event:")) ev = line.slice(6).trim();
        else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
      }
      if (!dataStr) continue;
      const data = JSON.parse(dataStr) as Record<string, unknown>;
      events.push({ event: ev, data });
      if (predicate(ev, data)) {
        return { events };
      }
    }
  }
  return { events };
}

test("Stop mid-turn reverts cart, preview, and session cap atomically", async () => {
  const { baseUrl, close } = await startServer();
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;

  try {
    const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget: 2000 }),
    });
    const { token } = (await tokRes.json()) as { token: string };
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

    // Pre-existing cart is empty
    let cart = ((await (await fetch(`${baseUrl}/api/cart`, { headers })).json()) as {
      cart: { items: unknown[]; total: number };
    }).cart;
    assert.equal(cart.items.length, 0);

    // Mock Gemini: step 1 adds D0001; step 2 hangs until aborted so user can click Stop mid-turn
    let callIdx = 0;
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-key";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      if (!u.includes("generativelanguage.googleapis.com")) {
        return origFetch(url, init);
      }
      callIdx++;
      if (callIdx === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    { functionCall: { name: "add_to_cart", args: { dish_id: "D0001", quantity: 1 } } },
                    { functionCall: { name: "preview_order", args: {} } },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      // Step 2: wait until AbortSignal fires
      return await new Promise<Response>((_, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        sig?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
          once: true,
        });
      });
    }) as typeof globalThis.fetch;

    const chatRes = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        stream: true,
        turnId: "turn_atomic_1",
        messages: [{ role: "user", content: "add dosa under ₹500 no dairy" }],
      }),
    });

    const { events } = await readSseUntil(chatRes, (ev, data) => ev === "tool" && data.tool === "preview_order");
    assert.ok(events.some((e) => e.event === "tool" && e.data.tool === "add_to_cart" && e.data.ok === true));
    assert.ok(events.some((e) => e.event === "tool" && e.data.tool === "preview_order" && e.data.ok === true));

    // User clicks Stop mid-turn
    const stopRes = await fetch(`${baseUrl}/api/chat/stop`, {
      method: "POST",
      headers,
      body: JSON.stringify({ turnId: "turn_atomic_1" }),
    });
    const stopData = (await stopRes.json()) as {
      ok: boolean;
      stopped: boolean;
      rolledBack: boolean;
      committedOrderIds: string[];
      cart: { items: unknown[]; total: number };
      orders: unknown[];
    };
    assert.equal(stopData.ok, true);
    assert.equal(stopData.stopped, true);
    assert.equal(stopData.rolledBack, true);
    assert.deepEqual(stopData.committedOrderIds, []);
    assert.equal(stopData.cart.items.length, 0);
    assert.equal(stopData.cart.total, 0);
    assert.equal(stopData.orders.length, 0);

    // Double-stop is idempotent
    const stopAgain = (await (
      await fetch(`${baseUrl}/api/chat/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ turnId: "turn_atomic_1" }),
      })
    ).json()) as { ok: boolean; cart: { items: unknown[] } };
    assert.equal(stopAgain.ok, true);
    assert.equal(stopAgain.cart.items.length, 0);

    // Server cart really reverted
    cart = ((await (await fetch(`${baseUrl}/api/cart`, { headers })).json()) as {
      cart: { items: unknown[]; total: number };
    }).cart;
    assert.equal(cart.items.length, 0);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    globalThis.fetch = origFetch;
    await close();
  }
});

test("Stop after place_order already committed reports committedOrderIds instead of deleting order", async () => {
  const { baseUrl, close } = await startServer();
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;

  try {
    const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget: 2000 }),
    });
    const { token } = (await tokRes.json()) as { token: string };
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
    });
    const prev = (await (
      await fetch(`${baseUrl}/api/orders/preview`, { method: "POST", headers, body: "{}" })
    ).json()) as { confirmation_id: string };

    let callIdx = 0;
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-key";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      if (!u.includes("generativelanguage.googleapis.com")) {
        return origFetch(url, init);
      }
      callIdx++;
      if (callIdx === 1) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall: {
                        name: "place_order",
                        args: { confirmation_id: prev.confirmation_id },
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      // Hang after order committed so Stop arrives before completion
      return await new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
          once: true,
        });
      });
    }) as typeof globalThis.fetch;

    const chatRes = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        stream: true,
        turnId: "turn_committed_1",
        messages: [
          { role: "assistant", content: `Preview ready: ${prev.confirmation_id}` },
          { role: "user", content: "yes" },
        ],
      }),
    });

    await readSseUntil(chatRes, (ev, data) => ev === "tool" && data.tool === "place_order" && data.ok === true);

    const stopData = (await (
      await fetch(`${baseUrl}/api/chat/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ turnId: "turn_committed_1" }),
      })
    ).json()) as {
      ok: boolean;
      committedOrderIds: string[];
      orders: Array<{ orderId: string }>;
    };

    assert.equal(stopData.ok, true);
    assert.equal(stopData.committedOrderIds.length, 1);
    assert.equal(stopData.orders.length, 1);
    assert.equal(stopData.orders[0].orderId, stopData.committedOrderIds[0]);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    globalThis.fetch = origFetch;
    await close();
  }
});

test("Stop after turn already completed returns alreadyCompleted without reverting", async () => {
  const { baseUrl, close } = await startServer();
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;

  try {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "";

    const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget: 2000 }),
    });
    const { token } = (await tokRes.json()) as { token: string };
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

    const chatRes = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        stream: true,
        turnId: "turn_done_1",
        messages: [{ role: "user", content: "something nice" }],
      }),
    });
    await readSseUntil(chatRes, (ev) => ev === "done");

    const stopData = (await (
      await fetch(`${baseUrl}/api/chat/stop`, {
        method: "POST",
        headers,
        body: JSON.stringify({ turnId: "turn_done_1" }),
      })
    ).json()) as { ok: boolean; stopped: boolean; alreadyCompleted: boolean; rolledBack: boolean };

    assert.equal(stopData.ok, true);
    assert.equal(stopData.stopped, false);
    assert.equal(stopData.alreadyCompleted, true);
    assert.equal(stopData.rolledBack, false);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    await close();
  }
});
