import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { CONFIG } from "../src/config.js";
import { createApp } from "../src/server.js";
import {
  SpeechOutputController,
  type SpeechSynthesisLike,
  type SpeechSynthesisUtteranceLike,
} from "../web/src/voice.js";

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

function createMockSpeech() {
  const spoken: SpeechSynthesisUtteranceLike[] = [];
  const synth: SpeechSynthesisLike = {
    getVoices: () => [{ lang: "en-IN", name: "Indian English" }],
    speak(u) {
      spoken.push(u);
    },
    cancel() {},
  };
  const speech = new SpeechOutputController({
    lang: "en-IN",
    getSynthesis: () => synth,
    createUtterance: (text) => ({
      text,
      lang: "",
      rate: 1,
      pitch: 1,
      onstart: null,
      onend: null,
      onerror: null,
    }),
  });
  speech.setEnabled(true);
  return { speech, spoken };
}

async function createProfile(baseUrl: string, budget = 5000) {
  const { token } = (await (
    await fetch(`${baseUrl}/api/eval/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget }),
    })
  ).json()) as { token: string };
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
}

test("Receipt: Gemini omitting payable total still returns and speaks stored orderId and ₹389 once", async () => {
  const { baseUrl, close } = await startServer();
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;

  try {
    const headers = await createProfile(baseUrl, 500);
    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
    });
    const prev = (await (
      await fetch(`${baseUrl}/api/orders/preview`, { method: "POST", headers, body: "{}" })
    ).json()) as { confirmation_id: string };

    let step = 0;
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-gem";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      if (!u.includes("generativelanguage.googleapis.com")) return origFetch(url, init);
      step++;
      if (step === 1) {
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
      // Deliberately omit payable total in Gemini prose
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "Order placed! ETA is 38 minutes. Enjoy!" }],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof globalThis.fetch;

    const chat = (await (
      await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          stream: false,
          messages: [
            { role: "assistant", content: `Preview ready (${prev.confirmation_id}) ₹389` },
            { role: "user", content: "haa" },
          ],
        }),
      })
    ).json()) as { reply: string; pendingConfirmation: unknown };

    const orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as {
      orders: Array<{ orderId: string; total: number }>;
    }).orders;
    assert.equal(orders.length, 1);
    assert.equal(orders[0].total, 389);
    assert.equal(chat.pendingConfirmation, null);
    assert.ok(chat.reply.includes(orders[0].orderId), `reply missing orderId: ${chat.reply}`);
    assert.ok(chat.reply.includes("₹389"), `reply missing ₹389: ${chat.reply}`);

    const { speech, spoken } = createMockSpeech();
    assert.equal(speech.speakTurn("turn_gem", chat.reply), true);
    assert.equal(speech.speakTurn("turn_gem", chat.reply), false);
    assert.equal(spoken.length, 1);
    assert.ok(spoken[0].text.includes(orders[0].orderId));
    assert.match(spoken[0].text, /rupees 389/i);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    globalThis.fetch = origFetch;
    await close();
  }
});

test("Receipt: OpenAI-compat misstating total still returns and speaks stored ₹389", async () => {
  const { baseUrl, close } = await startServer();
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;

  try {
    const headers = await createProfile(baseUrl, 500);
    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
    });
    const prev = (await (
      await fetch(`${baseUrl}/api/orders/preview`, { method: "POST", headers, body: "{}" })
    ).json()) as { confirmation_id: string };

    let step = 0;
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "mock-oai";
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      if (!u.includes("/chat/completions")) return origFetch(url, init);
      step++;
      if (step === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: {
                        name: "place_order",
                        arguments: JSON.stringify({ confirmation_id: prev.confirmation_id }),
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
      // Deliberately return WRONG amount (₹999 instead of ₹389)
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "Order done! Total was ₹999." } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof globalThis.fetch;

    const chat = (await (
      await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          stream: false,
          messages: [
            { role: "assistant", content: `Preview ready (${prev.confirmation_id}) ₹389` },
            { role: "user", content: "haan" },
          ],
        }),
      })
    ).json()) as { reply: string };

    const orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as {
      orders: Array<{ orderId: string; total: number }>;
    }).orders;
    assert.equal(orders.length, 1);
    assert.ok(chat.reply.includes(orders[0].orderId));
    assert.ok(chat.reply.includes("₹389"));
    assert.equal(chat.reply.includes("999"), false);

    const { speech, spoken } = createMockSpeech();
    speech.speakTurn("turn_oai", chat.reply);
    assert.equal(spoken.length, 1);
    assert.ok(spoken[0].text.includes(orders[0].orderId));
    assert.match(spoken[0].text, /rupees 389/i);
    assert.equal(spoken[0].text.includes("999"), false);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    globalThis.fetch = origFetch;
    await close();
  }
});

test("Receipt: ₹2,521 two-approval flow emits no receipt until acked 2nd approval, then emits exact ₹2,521 receipt once", async () => {
  const { baseUrl, close } = await startServer();
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;

  try {
    const headers = await createProfile(baseUrl, 5000);
    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dish_id: "D0001", quantity: 7 }),
    });
    const prev = (await (
      await fetch(`${baseUrl}/api/orders/preview`, { method: "POST", headers, body: "{}" })
    ).json()) as { confirmation_id: string; second_confirmation_id: string; total: number };
    assert.equal(prev.total, 2521);

    let step = 0;
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-gem";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      if (!u.includes("generativelanguage.googleapis.com")) return origFetch(url, init);
      step++;
      if (step % 2 === 1) {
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
      // Always omit total in model prose
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: { role: "model", parts: [{ text: "Done! Order placed, arriving soon." }] },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof globalThis.fetch;

    const getOrders = async () =>
      ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as {
        orders: Array<{ orderId: string; total: number }>;
      }).orders;

    // 1st approval -> 0 orders, NO success receipt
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
    ).json()) as { reply: string };
    assert.equal((await getOrders()).length, 0);
    assert.equal(/Order placed!/i.test(t1.reply), false);

    // Unacknowledged 2nd approval -> 0 orders, NO success receipt
    const tUnack = (await (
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
    ).json()) as { reply: string };
    assert.equal((await getOrders()).length, 0);
    assert.equal(/Order placed!/i.test(tUnack.reply), false);

    // Ack prompt
    await fetch(`${baseUrl}/api/orders/confirmations/${prev.confirmation_id}/ack`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approval_stage: 1 }),
    });

    // Replay of 1st approval after ack -> 0 orders, NO success receipt
    const tReplay1 = (await (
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
    ).json()) as { reply: string };
    assert.equal((await getOrders()).length, 0);
    assert.equal(/Order placed!/i.test(tReplay1.reply), false);

    // Separate valid 2nd approval -> exactly 1 order + canonical ₹2,521 receipt
    const t2 = (await (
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
    const orders = await getOrders();
    assert.equal(orders.length, 1);
    assert.equal(orders[0].total, 2521);
    assert.equal(t2.pendingConfirmation, null);
    assert.ok(t2.reply.includes(orders[0].orderId));
    assert.ok(t2.reply.includes("₹2521"));

    const { speech, spoken } = createMockSpeech();
    assert.equal(speech.speakTurn("turn_hv_final", t2.reply), true);
    assert.equal(spoken.length, 1);
    assert.ok(spoken[0].text.includes(orders[0].orderId));
    assert.match(spoken[0].text, /rupees 2521/i);

    // Replay of 2nd approval -> still 1 order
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
    assert.equal((await getOrders()).length, 1);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    globalThis.fetch = origFetch;
    await close();
  }
});
