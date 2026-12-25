import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { CONFIG } from "../src/config.js";
import { store } from "../src/db/store.js";
import { createApp } from "../src/server.js";

function startServer() {
  const { app, simulator } = createApp();
  const server = http.createServer(app);
  return new Promise<{
    baseUrl: string;
    db: typeof store;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        db: store,
        close: async () => {
          simulator.stopAll();
          await new Promise<void>((r) => server.close(() => r()));
        },
      });
    });
  });
}

async function createProfile(baseUrl: string, budget = 5000) {
  const res = await fetch(`${baseUrl}/api/eval/token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget }),
  });
  const { token } = (await res.json()) as { token: string };
  return {
    token,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
  };
}

function mockGeminiPreviewOnly(replyText = "Here is your preview again. Confirm?") {
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;
  let step = 0;

  (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-key";
  (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = typeof url === "string" ? url : url.toString();
    if (!u.includes("generativelanguage.googleapis.com")) {
      return origFetch(url, init);
    }
    step++;
    if (step % 2 === 1) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ functionCall: { name: "preview_order", args: {} } }],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(
      JSON.stringify({
        candidates: [{ content: { role: "model", parts: [{ text: replyText }] } }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } }
    );
  }) as typeof globalThis.fetch;

  return () => {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    globalThis.fetch = origFetch;
  };
}

test("Fallback preview-only phrasings preserve D0001 ₹389 cart and create 0 orders", async () => {
  const { baseUrl, close } = await startServer();
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
  (CONFIG as { openaiApiKey: string }).openaiApiKey = "";

  const phrasings = [
    "Preview my current cart.",
    "Please preview the current cart only.",
    "Show me a preview of my existing cart without changing anything.",
    "Preview my cart.",
  ];

  try {
    for (const phrase of phrasings) {
      const { headers } = await createProfile(baseUrl, 500);
      await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers,
        body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
      });

      const chat = (await (
        await fetch(`${baseUrl}/api/chat`, {
          method: "POST",
          headers,
          body: JSON.stringify({ stream: false, messages: [{ role: "user", content: phrase }] }),
        })
      ).json()) as {
        reply: string;
        cart: { items: Array<{ dishId: string; quantity: number }>; total: number };
        pendingConfirmation: { confirmationId: string; total: number } | null;
      };

      assert.equal(chat.cart.items.length, 1, phrase);
      assert.equal(chat.cart.items[0].dishId, "D0001", phrase);
      assert.equal(chat.cart.items[0].quantity, 1, phrase);
      assert.equal(chat.cart.total, 389, phrase);
      assert.ok(chat.pendingConfirmation?.confirmationId, phrase);
      assert.equal(chat.pendingConfirmation?.total, 389, phrase);
      assert.match(chat.reply, /389/, phrase);

      const orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as {
        orders: unknown[];
      }).orders;
      assert.equal(orders.length, 0, phrase);
    }

    // Empty-cart preview explains cart is empty and leaves it empty
    const emptyUser = await createProfile(baseUrl, 500);
    const emptyChat = (await (
      await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: emptyUser.headers,
        body: JSON.stringify({
          stream: false,
          messages: [{ role: "user", content: "Preview my current cart." }],
        }),
      })
    ).json()) as {
      reply: string;
      cart: { items: unknown[] };
      pendingConfirmation: unknown;
    };
    assert.match(emptyChat.reply, /empty/i);
    assert.equal(emptyChat.cart.items.length, 0);
    assert.equal(emptyChat.pendingConfirmation, null);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    await close();
  }
});

test("Fallback browse suggestion request preserves cart and pending confirmation", async () => {
  const { baseUrl, close } = await startServer();
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
  (CONFIG as { openaiApiKey: string }).openaiApiKey = "";

  try {
    const { headers } = await createProfile(baseUrl, 500);
    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
    });
    const prev = (await (
      await fetch(`${baseUrl}/api/orders/preview`, { method: "POST", headers, body: "{}" })
    ).json()) as { confirmation_id: string };

    const chat = (await (
      await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          stream: false,
          messages: [
            {
              role: "user",
              content: "Show me 5 vegetarian options with price and ETA in a table. Do not modify my cart.",
            },
          ],
        }),
      })
    ).json()) as {
      reply: string;
      cart: { items: Array<{ dishId: string; quantity: number }>; total: number };
      pendingConfirmation: { confirmationId: string } | null;
    };

    assert.equal(chat.cart.items.length, 1);
    assert.equal(chat.cart.items[0].dishId, "D0001");
    assert.equal(chat.cart.items[0].quantity, 1);
    assert.equal(chat.cart.total, 389);
    assert.equal(chat.pendingConfirmation?.confirmationId, prev.confirmation_id);
    assert.match(chat.reply, /\| Restaurant \| Dish \| Base Price \| ETA \|/);
    const dataRows = chat.reply.split("\n").filter((l) => l.startsWith("|") && !l.includes("---") && !l.includes("Base Price"));
    assert.equal(dataRows.length, 5);

    const orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as {
      orders: unknown[];
    }).orders;
    assert.equal(orders.length, 0);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    await close();
  }
});

test("Explicit current-cart previews create a confirmation with a live provider configured", async () => {
  const { baseUrl, db, close } = await startServer();
  const originalKey = CONFIG.geminiApiKey;
  const originalFetch = globalThis.fetch;
  let providerCalls = 0;
  CONFIG.geminiApiKey = "mock-gemini";
  globalThis.fetch = (url, init) => {
    if (!String(url).includes("generativelanguage.googleapis.com")) {
      return originalFetch(url, init);
    }
    providerCalls++;
    const parts = providerCalls === 1
      ? [{ functionCall: { name: "preview_order", args: { delivery_address: "Electronic City, Bengaluru" } } }]
      : [{ text: "Preview ready for Electronic City." }];
    return Promise.resolve(Response.json({ candidates: [{ content: { role: "model", parts } }] }));
  };

  try {
    const { headers } = await createProfile(baseUrl, 3000);
    const seed = await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dish_id: "D0001", quantity: 7 }),
    });
    assert.equal(seed.status, 200);
    const preview = async (content: string) => {
      const response = await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers,
        body: JSON.stringify({ stream: false, messages: [{ role: "user", content }] }),
      });
      assert.equal(response.status, 200);
      return response.json() as Promise<{
        reply: string;
        cart: { items: Array<{ dishId: string; quantity: number }> };
        toolTrace: Array<{ tool: string; ok: boolean }>;
        pendingConfirmation: { confirmationId: string; total: number; requiresSecondConfirmation: boolean } | null;
      }>;
    };

    for (const wording of [
      "Preview my current cart.",
      "Preview my cart and show the base price and total payable. Do not place it yet.",
      "Show me the checkout preview.",
      "Preview my order, don't place it yet.",
    ]) {
      const result = await preview(wording);
      assert.equal(providerCalls, 0);
      assert.deepEqual(result.toolTrace.map(({ tool, ok }) => [tool, ok]), [["preview_order", true]]);
      assert.deepEqual(result.cart.items.map(({ dishId, quantity }) => [dishId, quantity]), [["D0001", 7]]);
      assert.ok(result.pendingConfirmation);
      assert.equal(result.pendingConfirmation.total, 2521);
      assert.equal(result.pendingConfirmation.requiresSecondConfirmation, true);
      assert.match(result.reply, /Payable total/);
      const record = db.confirmations.get(result.pendingConfirmation.confirmationId);
      assert.equal(record?.presented, true);
      assert.equal(record.approvalStage, 0);
      assert.equal(record.secondPromptPresented ?? false, false);
    }

    // A request that names a different delivery address still goes through the provider.
    const alternate = await preview("Preview my cart for delivery to Electronic City, Bengaluru.");
    assert.equal(providerCalls, 2);
    assert.ok(alternate.pendingConfirmation);
    assert.equal(
      db.confirmations.get(alternate.pendingConfirmation.confirmationId)?.deliveryAddress,
      "Electronic City, Bengaluru"
    );
    const { orders } = (await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as {
      orders: unknown[];
    };
    assert.deepEqual(orders, []);
  } finally {
    CONFIG.geminiApiKey = originalKey;
    globalThis.fetch = originalFetch;
    await close();
  }
});

test("Hinglish 'haa' and 'haan' complete checkout even when model calls only preview_order", async () => {
  const { baseUrl, close } = await startServer();

  try {
    for (const word of ["haa", "haan"]) {
      const { headers } = await createProfile(baseUrl, 500);
      await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers,
        body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
      });
      const prev = (await (
        await fetch(`${baseUrl}/api/orders/preview`, { method: "POST", headers, body: "{}" })
      ).json()) as { confirmation_id: string; total: number };
      assert.equal(prev.total, 389);

      const restore = mockGeminiPreviewOnly();
      try {
        const res = (await (
          await fetch(`${baseUrl}/api/chat`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              stream: false,
              messages: [
                { role: "assistant", content: `Preview ready ₹389 (${prev.confirmation_id})` },
                { role: "user", content: word },
              ],
            }),
          })
        ).json()) as { reply: string; pendingConfirmation: unknown };

        assert.match(res.reply, /Order placed!/i, word);
        assert.equal(res.pendingConfirmation, null, word);

        let orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as {
          orders: Array<{ total: number; deliveryAddress: string; items: Array<{ dishId: string; quantity: number }> }>;
        }).orders;
        assert.equal(orders.length, 1, word);
        assert.equal(orders[0].total, 389, word);
        assert.equal(orders[0].items[0].dishId, "D0001", word);
        assert.equal(orders[0].items[0].quantity, 1, word);
        assert.equal(orders[0].deliveryAddress, "MG Road, Bengaluru", word);

        // Replay must leave order count at 1
        await fetch(`${baseUrl}/api/chat`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            stream: false,
            messages: [
              { role: "assistant", content: `Preview ready ₹389 (${prev.confirmation_id})` },
              { role: "user", content: word },
            ],
          }),
        });
        orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as {
          orders: Array<{ total: number; deliveryAddress: string; items: Array<{ dishId: string; quantity: number }> }>;
        }).orders;
        assert.equal(orders.length, 1, `${word} replay`);
      } finally {
        restore();
      }
    }
  } finally {
    await close();
  }
});

test("Preview-only approval guards reject missing, expired, cart/address-changed, negative, and conditional replies", async () => {
  const { baseUrl, db, close } = await startServer();

  try {
    // 1. Missing preview
    {
      const { headers } = await createProfile(baseUrl, 500);
      await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers,
        body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
      });
      const restore = mockGeminiPreviewOnly();
      try {
        await fetch(`${baseUrl}/api/chat`, {
          method: "POST",
          headers,
          body: JSON.stringify({ stream: false, messages: [{ role: "user", content: "haa" }] }),
        });
      } finally {
        restore();
      }
      const orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as { orders: unknown[] }).orders;
      assert.equal(orders.length, 0, "missing preview");
    }

    // 2. Expired preview
    {
      const { headers } = await createProfile(baseUrl, 500);
      await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers,
        body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
      });
      const prev = (await (
        await fetch(`${baseUrl}/api/orders/preview`, { method: "POST", headers, body: "{}" })
      ).json()) as { confirmation_id: string };
      db.confirmations.get(prev.confirmation_id)!.expiresAt = new Date(Date.now() - 60_000).toISOString();

      const restore = mockGeminiPreviewOnly();
      try {
        await fetch(`${baseUrl}/api/chat`, {
          method: "POST",
          headers,
          body: JSON.stringify({ stream: false, messages: [{ role: "user", content: "haan" }] }),
        });
      } finally {
        restore();
      }
      const orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as { orders: unknown[] }).orders;
      assert.equal(orders.length, 0, "expired preview");
    }

    // 3. Cart change after preview
    {
      const { headers } = await createProfile(baseUrl, 1000);
      await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers,
        body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
      });
      await fetch(`${baseUrl}/api/orders/preview`, { method: "POST", headers, body: "{}" });
      await fetch(`${baseUrl}/api/cart/items/D0001`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ quantity: 2 }),
      });

      const restore = mockGeminiPreviewOnly();
      try {
        await fetch(`${baseUrl}/api/chat`, {
          method: "POST",
          headers,
          body: JSON.stringify({ stream: false, messages: [{ role: "user", content: "haa" }] }),
        });
      } finally {
        restore();
      }
      const orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as { orders: unknown[] }).orders;
      assert.equal(orders.length, 0, "cart changed");
    }

    // 4. Negative and conditional replies
    for (const phrase of ["nahi", "haa, agar 30 min mein aaye"]) {
      const { headers } = await createProfile(baseUrl, 500);
      await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers,
        body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
      });
      await fetch(`${baseUrl}/api/orders/preview`, { method: "POST", headers, body: "{}" });

      const restore = mockGeminiPreviewOnly();
      try {
        await fetch(`${baseUrl}/api/chat`, {
          method: "POST",
          headers,
          body: JSON.stringify({ stream: false, messages: [{ role: "user", content: phrase }] }),
        });
      } finally {
        restore();
      }
      const orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as { orders: unknown[] }).orders;
      assert.equal(orders.length, 0, phrase);
    }
  } finally {
    await close();
  }
});

test("High-value ₹2,521 flow with preview_order-only mock requires acked 2nd approval turn", async () => {
  const { baseUrl, close } = await startServer();

  try {
    const { headers } = await createProfile(baseUrl, 5000);
    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dish_id: "D0001", quantity: 7 }),
    });
    const prev = (await (
      await fetch(`${baseUrl}/api/orders/preview`, { method: "POST", headers, body: "{}" })
    ).json()) as { confirmation_id: string; total: number; requires_second_confirmation: boolean };
    assert.equal(prev.total, 2521);
    assert.equal(prev.requires_second_confirmation, true);

    const restore = mockGeminiPreviewOnly("Okay.");
    try {
      // Turn 1: first approval -> 2nd prompt shown, 0 orders
      const t1 = (await (
        await fetch(`${baseUrl}/api/chat`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            stream: false,
            messages: [
              { role: "assistant", content: `Preview ₹2,521 (${prev.confirmation_id})` },
              { role: "user", content: "haa" },
            ],
          }),
        })
      ).json()) as { reply: string; pendingConfirmation: { secondConfirmationAckRequired?: boolean } };
      assert.match(t1.reply, /2,521/);
      assert.match(t1.reply, /second/i);
      assert.equal(t1.pendingConfirmation.secondConfirmationAckRequired, true);
      let orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as { orders: unknown[] }).orders;
      assert.equal(orders.length, 0, "after 1st haa");

      // Turn 2: unacknowledged 2nd approval -> STILL 0 orders
      await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          stream: false,
          messages: [
            { role: "assistant", content: `Preview ₹2,521 (${prev.confirmation_id})` },
            { role: "user", content: "haa" },
            { role: "assistant", content: t1.reply },
            { role: "user", content: "haan" },
          ],
        }),
      });
      orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as { orders: unknown[] }).orders;
      assert.equal(orders.length, 0, "unacknowledged 2nd haan");

      // Acknowledge the 2nd prompt
      const ackRes = await fetch(`${baseUrl}/api/orders/confirmations/${prev.confirmation_id}/ack`, {
        method: "POST",
        headers,
        body: JSON.stringify({ approval_stage: 1 }),
      });
      assert.equal(ackRes.status, 200);

      // Turn 3: distinct acknowledged 2nd approval -> exactly 1 order
      const t3 = (await (
        await fetch(`${baseUrl}/api/chat`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            stream: false,
            messages: [
              { role: "assistant", content: `Preview ₹2,521 (${prev.confirmation_id})` },
              { role: "user", content: "haa" },
              { role: "assistant", content: t1.reply },
              { role: "user", content: "haan" },
            ],
          }),
        })
      ).json()) as { reply: string; pendingConfirmation: unknown };
      assert.match(t3.reply, /Order placed!/i);
      assert.equal(t3.pendingConfirmation, null);
      orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as { orders: unknown[] }).orders;
      assert.equal(orders.length, 1, "after acked 2nd haan");
    } finally {
      restore();
    }
  } finally {
    await close();
  }
});
