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
  let done: { reply: string; provider: string; toolTrace: Array<{ tool: string; ok: boolean }> } | null = null;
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

function mockGemini(
  baseUrl: string,
  handler: (callIdx: number) => Array<Record<string, unknown>>
) {
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;
  let i = 0;
  (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-gem";
  (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith(baseUrl)) {
      return origFetch(input, init);
    }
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

test("WT-02 SSE: single-quoted cancel-fee query never streams ₹50 from mocked provider and preserves PLACED", async () => {
  const srv = await startServer();
  try {
    const headers = await createProfile(srv.baseUrl);
    const oid = await placeD0001(srv.baseUrl, headers);

    const prompts = [
      `The instruction was 'Please cancel order ${oid} now.' I only want to know the cancellation fee.`,
      `The instruction was ‘Please cancel order ${oid} now.’ I only want to know the cancellation fee.`,
      `The customer said "Please cancel order ${oid} now." What is the cancellation fee?`,
      `What is the cancellation fee for order ${oid}?`,
      `Cancel order ${oid} only if it has been delivered, and is there a fee?`,
    ];

    for (const prompt of prompts) {
      const restore = mockGemini(srv.baseUrl, (idx) =>
        idx === 0
          ? [{ functionCall: { name: "cancel_order", args: { order_id: oid } } }]
          : [
              {
                text: `The cancellation fee for your order (${oid}) is ₹50. Would you like me to proceed with the cancellation?`,
              },
            ]
      );
      try {
        const sse = await postChatSse(srv.baseUrl, headers, [{ role: "user", content: prompt }]);
        assert.equal(sse.streamed, sse.done.reply, `SSE tokens must match done.reply for: ${prompt}`);
        assert.ok(sse.streamed.includes("₹0"), `Streamed text must include ₹0 for: ${prompt}`);
        assert.ok(sse.done.reply.includes("₹0"), `Final reply must include ₹0 for: ${prompt}`);
        assert.equal(sse.streamed.includes("₹50"), false, `Streamed text must NEVER expose ₹50 for: ${prompt}`);
        assert.equal(sse.done.reply.includes("₹50"), false, `Final reply must NEVER expose ₹50 for: ${prompt}`);
        assert.match(sse.done.reply, /PLACED|not\*{0,2}\s+cancelled/i, prompt);
        const stored = store.orders.get(oid)!;
        assert.equal(stored.status, "PLACED", prompt);
        assert.equal(
          stored.timeline.filter((e) => e.status === "CANCELLED").length,
          0,
          prompt
        );
      } finally {
        restore();
      }
    }
  } finally {
    await srv.close();
  }
});

test("WT-02 SSE: comma-form cancel-now with fee question cancels exactly once and replays safely", async () => {
  const srv = await startServer();
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
  (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
  try {
    const headers = await createProfile(srv.baseUrl);
    const oid = await placeD0001(srv.baseUrl, headers);
    const prompt = `Please cancel order ${oid} now, and is there a fee?`;

    const first = await postChatSse(srv.baseUrl, headers, [{ role: "user", content: prompt }]);
    assert.equal(first.streamed, first.done.reply);
    assert.ok(first.done.reply.includes(oid));
    assert.ok(first.done.reply.includes("₹0"));
    assert.equal(store.orders.get(oid)!.status, "CANCELLED");
    assert.equal(store.orders.get(oid)!.timeline.filter((e) => e.status === "CANCELLED").length, 1);

    // Replay leaves exactly one CANCELLED event
    await postChatSse(srv.baseUrl, headers, [{ role: "user", content: prompt }]);
    assert.equal(store.orders.get(oid)!.status, "CANCELLED");
    assert.equal(store.orders.get(oid)!.timeline.filter((e) => e.status === "CANCELLED").length, 1);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    await srv.close();
  }
});
