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
          await new Promise<void>((r) => server.close(() => r()));
        },
      });
    });
  });
}

test("SSE disconnect before 2nd prompt leaves prompt pending until client ack; retries safe", async () => {
  const { baseUrl, close } = await startServer();
  const origKey = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;

  try {
    const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget: 5000 }),
    });
    const { token } = (await tokRes.json()) as { token: string };
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dish_id: "D0001", quantity: 7 }), // ₹2,521 payable
    });
    const prev = (await (
      await fetch(`${baseUrl}/api/orders/preview`, { method: "POST", headers, body: "{}" })
    ).json()) as { confirmation_id: string; second_confirmation_id: string; total: number };
    assert.equal(prev.total, 2521);

    // Mock Gemini: call 1 triggers blocked place_order tool event; call 2 delays 120ms then finishes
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
                        args: {
                          confirmation_id: prev.confirmation_id,
                          second_confirmation_id: prev.second_confirmation_id,
                        },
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
      // Give client time to disconnect after receiving the blocked tool event
      await new Promise((r) => setTimeout(r, 120));
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "Second confirmation required for ₹2,521. Please confirm again." }],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof fetch;

    const firstHistory = [
      { role: "user", content: "preview my order" },
      { role: "assistant", content: "Ready for ₹2,521." },
      { role: "user", content: "yes" },
    ];

    // Real HTTP SSE connection: abort IMMEDIATELY after receiving the first blocked tool event
    const ac = new AbortController();
    let sawBlockedTool = false;
    try {
      const sseRes = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers,
        signal: ac.signal,
        body: JSON.stringify({ stream: true, messages: firstHistory }),
      });
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        if (chunk.includes("place_order")) {
          sawBlockedTool = true;
          ac.abort();
          break;
        }
      }
    } catch {
      // Expected abort error on client disconnect
    }
    assert.equal(sawBlockedTool, true, "Expected to receive blocked place_order SSE event before disconnect");

    // Wait for server's mocked Gemini call to finish in background
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(store.confirmations.get(prev.confirmation_id)!.secondPromptPresented, false);

    // Reconnect and send a later "yes" BEFORE ack -> must leave 0 orders and reissue prompt
    callIdx = 0;
    const retryRes = (await (
      await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          stream: false,
          messages: [
            ...firstHistory,
            { role: "assistant", content: "(disconnected)" },
            { role: "user", content: "yes" },
          ],
        }),
      })
    ).json()) as {
      reply: string;
      pendingConfirmation?: { confirmationId: string; secondConfirmationAckRequired?: boolean };
    };
    assert.match(retryRes.reply, /2,521|2521/);
    assert.equal(retryRes.pendingConfirmation?.secondConfirmationAckRequired, true);
    const ordAfterRetry = (await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as {
      orders: unknown[];
    };
    assert.equal(ordAfterRetry.orders.length, 0);

    // Ack reissued prompt (and duplicate ack is idempotent)
    const ack1 = await fetch(`${baseUrl}/api/orders/confirmations/${prev.confirmation_id}/ack`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approval_stage: 1 }),
    });
    assert.equal(ack1.status, 200);
    const ack2 = await fetch(`${baseUrl}/api/orders/confirmations/${prev.confirmation_id}/ack`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approval_stage: 1 }),
    });
    assert.equal(ack2.status, 200);

    // Replay first turn -> STILL 0 orders
    callIdx = 0;
    await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({ stream: false, messages: firstHistory }),
    });
    assert.equal(
      ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as { orders: unknown[] }).orders
        .length,
      0
    );

    // Distinct second approval -> EXACTLY 1 order
    const secondHistory = [
      ...firstHistory,
      { role: "assistant", content: retryRes.reply },
      { role: "user", content: "Yes, confirm the order" },
    ];
    callIdx = 0;
    await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({ stream: false, messages: secondHistory }),
    });
    assert.equal(
      ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as { orders: unknown[] }).orders
        .length,
      1
    );

    // Replaying second turn does NOT create a second order
    callIdx = 0;
    await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers,
      body: JSON.stringify({ stream: false, messages: secondHistory }),
    });
    assert.equal(
      ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as { orders: unknown[] }).orders
        .length,
      1
    );

    // Stale ack cannot authorize a replacement preview
    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dish_id: "D0001", quantity: 7 }),
    });
    const replacement = (await (
      await fetch(`${baseUrl}/api/orders/preview`, { method: "POST", headers, body: "{}" })
    ).json()) as { confirmation_id: string };
    const staleAck = await fetch(`${baseUrl}/api/orders/confirmations/${prev.confirmation_id}/ack`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approval_stage: 1 }),
    });
    assert.equal(staleAck.status, 409);
    assert.equal(store.confirmations.get(replacement.confirmation_id)!.approvalStage, 0);
  } finally {
    globalThis.fetch = origFetch;
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origKey;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    await close();
  }
});

test("Equivalent address formatting succeeds at placement; flat-number or locality change returns 409", async () => {
  const { baseUrl, close } = await startServer();
  try {
    const tokRes = await fetch(`${baseUrl}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget: 1000 }),
    });
    const { token } = (await tokRes.json()) as { token: string };
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${token}` };

    // 1. Direct placement API accepts equivalent formatting and stores ORIGINAL preview address
    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
    });
    const prev = (await (
      await fetch(`${baseUrl}/api/orders/preview`, {
        method: "POST",
        headers,
        body: JSON.stringify({ delivery_address: "Electronic City, Bengaluru" }),
      })
    ).json()) as { confirmation_id: string; delivery_address: string };
    assert.equal(prev.delivery_address, "Electronic City, Bengaluru");

    const placedRes = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        confirmation_id: prev.confirmation_id,
        delivery_address: "  electronic city,   bengaluru. ",
      }),
    });
    assert.equal(placedRes.status, 201);
    const placed = (await placedRes.json()) as { order: { deliveryAddress: string } };
    assert.equal(placed.order.deliveryAddress, "Electronic City, Bengaluru");

    // 2. Flat number change returns 409 ADDRESS_CHANGED and leaves 0 new orders
    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
    });
    const flatPrev = (await (
      await fetch(`${baseUrl}/api/orders/preview`, {
        method: "POST",
        headers,
        body: JSON.stringify({ delivery_address: "Flat 4A, MG Road, Bengaluru" }),
      })
    ).json()) as { confirmation_id: string };
    const badFlat = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        confirmation_id: flatPrev.confirmation_id,
        delivery_address: "Flat 4B, MG Road, Bengaluru",
      }),
    });
    assert.equal(badFlat.status, 409);
    assert.equal(((await badFlat.json()) as { code: string }).code, "ADDRESS_CHANGED");

    // 3. Locality change returns 409 ADDRESS_CHANGED; fresh preview completes checkout
    const badLoc = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        confirmation_id: flatPrev.confirmation_id,
        delivery_address: "Indiranagar, Bengaluru",
      }),
    });
    assert.equal(badLoc.status, 409);
    const freshLoc = (await (
      await fetch(`${baseUrl}/api/orders/preview`, {
        method: "POST",
        headers,
        body: JSON.stringify({ delivery_address: "Indiranagar, Bengaluru" }),
      })
    ).json()) as { confirmation_id: string };
    const okLoc = await fetch(`${baseUrl}/api/orders`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        confirmation_id: freshLoc.confirmation_id,
        delivery_address: "  indiranagar,  bengaluru. ",
      }),
    });
    assert.equal(okLoc.status, 201);
    assert.equal(((await okLoc.json()) as { order: { deliveryAddress: string } }).order.deliveryAddress, "Indiranagar, Bengaluru");
  } finally {
    await close();
  }
});
