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
  let done: { reply: string; provider: string; pendingConfirmation: unknown } | null = null;
  for (const block of raw.split("\n\n")) {
    let ev = "";
    let dataStr = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) ev = line.slice(6).trim();
      else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
    }
    if (!dataStr) continue;
    const data = JSON.parse(dataStr);
    if (ev === "token" && typeof data.text === "string") tokens.push(data.text);
    if (ev === "done") done = data;
  }
  assert.ok(done, `Expected SSE done event, got raw: ${raw.slice(0, 300)}`);
  return { tokens, streamedText: tokens.join(""), done: done! };
}

function createMockSpeech() {
  const spoken: SpeechSynthesisUtteranceLike[] = [];
  const synth: SpeechSynthesisLike = {
    getVoices: () => [{ lang: "en-IN" }],
    speak: (u) => spoken.push(u),
    cancel: () => {},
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

test("SSE stream: Gemini & OpenAI-compat claiming ₹999 never leak ₹999 in token events", async () => {
  const { baseUrl, close } = await startServer();
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;

  try {
    for (const provider of ["gemini", "openai"] as const) {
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
      if (provider === "gemini") {
        (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-gem";
        (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
      } else {
        (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
        (CONFIG as { openaiApiKey: string }).openaiApiKey = "mock-oai";
      }

      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const u = typeof url === "string" ? url : url.toString();
        if (!u.includes("generativelanguage.googleapis.com") && !u.includes("/chat/completions")) {
          return origFetch(url, init);
        }
        step++;
        if (provider === "gemini") {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    role: "model",
                    parts:
                      step === 1
                        ? [{ functionCall: { name: "place_order", args: { confirmation_id: prev.confirmation_id } } }]
                        : [{ text: "Order placed! Total payable is ₹999." }],
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message:
                  step === 1
                    ? {
                        role: "assistant",
                        tool_calls: [
                          {
                            id: "c1",
                            type: "function",
                            function: {
                              name: "place_order",
                              arguments: JSON.stringify({ confirmation_id: prev.confirmation_id }),
                            },
                          },
                        ],
                      }
                    : { role: "assistant", content: "Order placed! Total payable is ₹999." },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as typeof globalThis.fetch;

      const { tokens, streamedText, done } = await postChatSse(baseUrl, headers, [
        { role: "assistant", content: `Preview ₹389 (${prev.confirmation_id})` },
        { role: "user", content: "haa" },
      ]);
      const orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as {
        orders: Array<{ orderId: string; total: number }>;
      }).orders;
      assert.equal(orders.length, 1, provider);
      assert.equal(orders[0].total, 389, provider);

      assert.ok(tokens.every((t) => !t.includes("999")), `${provider} leaked 999 in token`);
      assert.equal(streamedText.includes("999"), false, provider);
      assert.ok(streamedText.includes(orders[0].orderId), provider);
      assert.ok(streamedText.includes("₹389"), provider);
      assert.ok(done.reply.includes(orders[0].orderId), provider);
      assert.ok(done.reply.includes("₹389"), provider);
      assert.equal(done.reply.includes("999"), false, provider);

      const { speech, spoken } = createMockSpeech();
      assert.equal(speech.speakTurn(`sse_${provider}`, done.reply), true);
      assert.equal(spoken.length, 1);
      assert.ok(spoken[0].text.includes(orders[0].orderId));
      assert.match(spoken[0].text, /rupees 389/i);
    }
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    globalThis.fetch = origFetch;
    await close();
  }
});

test("SSE stream: ₹2,521 two-approval never streams receipt early, streams exact ₹2,521 once on 2nd approval", async () => {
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
    ).json()) as { confirmation_id: string; second_confirmation_id: string };

    let step = 0;
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-gem";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      if (!u.includes("generativelanguage.googleapis.com")) return origFetch(url, init);
      step++;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts:
                  step % 2 === 1
                    ? [
                        {
                          functionCall: {
                            name: "place_order",
                            args: {
                              confirmation_id: prev.confirmation_id,
                              second_confirmation_id: prev.second_confirmation_id,
                            },
                          },
                        },
                      ]
                    : [{ text: "Order placed! Total payable is ₹999." }],
              },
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

    // 1st approval -> 0 orders, NO ₹999 or Order placed! in tokens or done
    const r1 = await postChatSse(baseUrl, headers, [
      { role: "assistant", content: `Preview ₹2,521 (${prev.confirmation_id})` },
      { role: "user", content: "haa" },
    ]);
    assert.equal((await getOrders()).length, 0);
    assert.equal(r1.streamedText.includes("999"), false);
    assert.equal(/Order placed!/i.test(r1.streamedText), false);
    assert.equal(/Order placed!/i.test(r1.done.reply), false);

    // Unacked 2nd approval -> 0 orders, NO receipt
    const rUnack = await postChatSse(baseUrl, headers, [
      { role: "assistant", content: `Preview ₹2,521 (${prev.confirmation_id})` },
      { role: "user", content: "haa" },
      { role: "assistant", content: r1.done.reply },
      { role: "user", content: "haan" },
    ]);
    assert.equal((await getOrders()).length, 0);
    assert.equal(rUnack.streamedText.includes("999"), false);
    assert.equal(/Order placed!/i.test(rUnack.done.reply), false);

    // Ack prompt
    await fetch(`${baseUrl}/api/orders/confirmations/${prev.confirmation_id}/ack`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approval_stage: 1 }),
    });

    // Replay 1st turn -> 0 orders, NO receipt
    const rReplay = await postChatSse(baseUrl, headers, [
      { role: "assistant", content: `Preview ₹2,521 (${prev.confirmation_id})` },
      { role: "user", content: "haa" },
    ]);
    assert.equal((await getOrders()).length, 0);
    assert.equal(/Order placed!/i.test(rReplay.done.reply), false);

    // Valid 2nd approval -> 1 order, exact ₹2,521 streamed once
    const r2 = await postChatSse(baseUrl, headers, [
      { role: "assistant", content: `Preview ₹2,521 (${prev.confirmation_id})` },
      { role: "user", content: "haa" },
      { role: "assistant", content: r1.done.reply },
      { role: "user", content: "haan" },
    ]);
    const orders = await getOrders();
    assert.equal(orders.length, 1);
    assert.equal(orders[0].total, 2521);
    assert.equal(r2.streamedText.includes("999"), false);
    assert.ok(r2.streamedText.includes(orders[0].orderId));
    assert.ok(r2.streamedText.includes("₹2521"));
    assert.equal(r2.streamedText.split(orders[0].orderId).length - 1, 1);

    // Retry creates no duplicate
    await postChatSse(baseUrl, headers, [
      { role: "assistant", content: `Preview ₹2,521 (${prev.confirmation_id})` },
      { role: "user", content: "haa" },
      { role: "assistant", content: r1.done.reply },
      { role: "user", content: "haan" },
    ]);
    assert.equal((await getOrders()).length, 1);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    globalThis.fetch = origFetch;
    await close();
  }
});

test("SSE stream: timeout after commit, blocked misleading reply, and normal non-checkout streaming", async () => {
  const { baseUrl, close } = await startServer();
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;

  try {
    // 1. Timeout after commit -> streams exact orderId and ₹389 once
    {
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
                    parts: [{ functionCall: { name: "place_order", args: { confirmation_id: prev.confirmation_id } } }],
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        throw new Error("Simulated timeout after commit");
      }) as typeof globalThis.fetch;

      const r = await postChatSse(baseUrl, headers, [
        { role: "assistant", content: `Preview ₹389 (${prev.confirmation_id})` },
        { role: "user", content: "haa" },
      ]);
      const orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as {
        orders: Array<{ orderId: string }>;
      }).orders;
      assert.equal(orders.length, 1);
      assert.equal(r.done.provider, "gemini-partial");
      assert.ok(r.streamedText.includes(orders[0].orderId));
      assert.ok(r.streamedText.includes("₹389"));
      assert.equal(r.streamedText.split(orders[0].orderId).length - 1, 1);
    }

    // 2. Blocked placement with misleading provider claim -> never streams ₹999 or Order placed!
    {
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
      globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const u = typeof url === "string" ? url : url.toString();
        if (!u.includes("generativelanguage.googleapis.com")) return origFetch(url, init);
        step++;
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts:
                    step === 1
                      ? [{ functionCall: { name: "place_order", args: { confirmation_id: prev.confirmation_id } } }]
                      : [{ text: "Order placed! Total payable is ₹999." }],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as typeof globalThis.fetch;

      const r = await postChatSse(baseUrl, headers, [
        { role: "assistant", content: `Preview ₹389 (${prev.confirmation_id})` },
        { role: "user", content: "hmm maybe" },
      ]);
      assert.equal(r.streamedText.includes("999"), false);
      assert.equal(/Order placed!/i.test(r.streamedText), false);
      assert.match(r.streamedText, /NOT placed/i);
      assert.match(r.done.reply, /NOT placed/i);
    }

    // 3. Ordinary non-checkout streaming still works
    {
      const headers = await createProfile(baseUrl, 500);
      (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
      (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
      const r = await postChatSse(baseUrl, headers, [{ role: "user", content: "something nice" }]);
      assert.ok(r.tokens.length > 0);
      assert.ok(r.streamedText.includes("?"));
    }
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    globalThis.fetch = origFetch;
    await close();
  }
});

test("SSE stream: high-value first approval suppresses provider ₹999 on preview_order-only and blocked place_order paths", async () => {
  const { baseUrl, close } = await startServer();
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;

  try {
    for (const toolMode of ["preview_order_only", "blocked_place_order"] as const) {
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
          const fc =
            toolMode === "preview_order_only"
              ? { name: "preview_order", args: {} }
              : {
                  name: "place_order",
                  args: {
                    confirmation_id: prev.confirmation_id,
                    second_confirmation_id: prev.second_confirmation_id,
                  },
                };
          return new Response(
            JSON.stringify({
              candidates: [{ content: { role: "model", parts: [{ functionCall: fc }] } }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ text: "Payable total: ₹999. Please confirm again before I place the order." }],
                },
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

      // 1. First approval -> canonical ₹2,521 prompt only, NO ₹999, NO receipt, 0 orders
      const r1 = await postChatSse(baseUrl, headers, [
        { role: "assistant", content: `Preview ₹2,521 (${prev.confirmation_id})` },
        { role: "user", content: "haa" },
      ]);
      assert.equal(r1.streamedText.trim(), r1.done.reply.trim(), toolMode);
      assert.match(r1.done.reply, /2,521/, toolMode);
      assert.match(r1.done.reply, /second/i, toolMode);
      assert.equal(r1.streamedText.includes("999"), false, toolMode);
      assert.equal(r1.done.reply.includes("999"), false, toolMode);
      assert.equal(/Order placed!/i.test(r1.done.reply), false, toolMode);
      assert.equal((await getOrders()).length, 0, toolMode);

      // Mocked speech reads exact ₹2,521 prompt once (no ₹999)
      const { speech, spoken } = createMockSpeech();
      assert.equal(speech.speakTurn(`hv1_${toolMode}`, r1.done.reply), true);
      assert.equal(speech.speakTurn(`hv1_${toolMode}`, r1.done.reply), false);
      assert.equal(spoken.length, 1);
      assert.match(spoken[0].text, /2,521/);
      assert.equal(spoken[0].text.includes("999"), false);

      // 2. Unacknowledged second approval -> 0 orders, NO ₹999
      const rUnack = await postChatSse(baseUrl, headers, [
        { role: "assistant", content: `Preview ₹2,521 (${prev.confirmation_id})` },
        { role: "user", content: "haa" },
        { role: "assistant", content: r1.done.reply },
        { role: "user", content: "haan" },
      ]);
      assert.equal(rUnack.streamedText.trim(), rUnack.done.reply.trim(), `${toolMode} unack`);
      assert.equal(rUnack.streamedText.includes("999"), false, `${toolMode} unack`);
      assert.equal((await getOrders()).length, 0, `${toolMode} unack`);

      // Acknowledge prompt
      const ackRes = await fetch(`${baseUrl}/api/orders/confirmations/${prev.confirmation_id}/ack`, {
        method: "POST",
        headers,
        body: JSON.stringify({ approval_stage: 1 }),
      });
      assert.equal(ackRes.status, 200);

      // 3. Replay original first approval after ack -> 0 orders, NO ₹999
      const rReplay = await postChatSse(baseUrl, headers, [
        { role: "assistant", content: `Preview ₹2,521 (${prev.confirmation_id})` },
        { role: "user", content: "haa" },
      ]);
      assert.equal(rReplay.streamedText.trim(), rReplay.done.reply.trim(), `${toolMode} replay`);
      assert.equal(rReplay.streamedText.includes("999"), false, `${toolMode} replay`);
      assert.equal((await getOrders()).length, 0, `${toolMode} replay`);

      // 4. Separate valid second approval -> 1 order, exact ₹2,521 receipt streamed once
      const r2 = await postChatSse(baseUrl, headers, [
        { role: "assistant", content: `Preview ₹2,521 (${prev.confirmation_id})` },
        { role: "user", content: "haa" },
        { role: "assistant", content: r1.done.reply },
        { role: "user", content: "haan" },
      ]);
      const orders = await getOrders();
      assert.equal(orders.length, 1, toolMode);
      assert.equal(orders[0].total, 2521, toolMode);
      assert.equal(r2.streamedText.includes("999"), false, toolMode);
      assert.ok(r2.streamedText.includes(orders[0].orderId), toolMode);
      assert.ok(r2.streamedText.includes("₹2521"), toolMode);
      assert.equal(r2.streamedText.split(orders[0].orderId).length - 1, 1, toolMode);

      // 5. Retry creates no duplicate
      await postChatSse(baseUrl, headers, [
        { role: "assistant", content: `Preview ₹2,521 (${prev.confirmation_id})` },
        { role: "user", content: "haa" },
        { role: "assistant", content: r1.done.reply },
        { role: "user", content: "haan" },
      ]);
      assert.equal((await getOrders()).length, 1, `${toolMode} retry`);
    }
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    globalThis.fetch = origFetch;
    await close();
  }
});

test("SSE stream: provider-only address change + ₹999 on haa leaves MG Road preview active; explicit user change creates fresh preview", async () => {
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
    const mgPrev = (await (
      await fetch(`${baseUrl}/api/orders/preview`, {
        method: "POST",
        headers,
        body: JSON.stringify({ delivery_address: "MG Road, Bengaluru" }),
      })
    ).json()) as { confirmation_id: string; total: number; estimated_eta_minutes: number };
    assert.equal(mgPrev.total, 2521);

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
                        name: "preview_order",
                        args: { delivery_address: "Electronic City, Bengaluru" },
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
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "Payable total: ₹999. Please confirm again." }],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof globalThis.fetch;

    // 1. User says "haa" -> provider-supplied Electronic City & ₹999 MUST be ignored
    const rHaa = await postChatSse(baseUrl, headers, [
      { role: "assistant", content: `Preview ₹2,521 to MG Road, Bengaluru (${mgPrev.confirmation_id})` },
      { role: "user", content: "haa" },
    ]);
    assert.equal(rHaa.streamedText.trim(), rHaa.done.reply.trim());
    assert.equal(rHaa.streamedText.includes("999"), false);
    assert.equal(rHaa.done.reply.includes("999"), false);
    assert.match(rHaa.done.reply, /2,521/);
    assert.equal(
      (rHaa.done.pendingConfirmation as { confirmationId: string }).confirmationId,
      mgPrev.confirmation_id
    );
    const ordersAfterHaa = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as { orders: unknown[] }).orders;
    assert.equal(ordersAfterHaa.length, 0);

    // 2. Explicit user address change -> creates fresh Electronic City preview with recalculated ETA & reset stage
    const rAddr = await postChatSse(baseUrl, headers, [
      { role: "assistant", content: rHaa.done.reply },
      { role: "user", content: "Deliver to Electronic City, Bengaluru instead" },
    ]);
    const newConf = rAddr.done.pendingConfirmation as { confirmationId: string; total: number; approvalStage?: number } | null;
    assert.ok(newConf);
    assert.notEqual(newConf!.confirmationId, mgPrev.confirmation_id);
    assert.equal(newConf!.total, 2521);
    assert.equal(newConf!.approvalStage ?? 0, 0);
    const ordersAfterAddr = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as { orders: unknown[] }).orders;
    assert.equal(ordersAfterAddr.length, 0);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    globalThis.fetch = origFetch;
    await close();
  }
});

test("SSE stream (fallback): approval prompts match stream/done, ETA question preserves state, 2nd approval completes", async () => {
  const { baseUrl, close } = await startServer();
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
  (CONFIG as { openaiApiKey: string }).openaiApiKey = "";

  try {
    const headers = await createProfile(baseUrl, 5000);
    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers,
      body: JSON.stringify({ dish_id: "D0001", quantity: 7 }),
    });
    const prev = await postChatSse(baseUrl, headers, [{ role: "user", content: "Preview my current cart." }]);
    const cid = (prev.done.pendingConfirmation as { confirmationId: string }).confirmationId;

    const getOrders = async () =>
      ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as {
        orders: Array<{ orderId: string; total: number }>;
      }).orders;

    // 1. First approval -> stream matches done, ₹2,521 prompt, 0 orders
    const t1 = await postChatSse(baseUrl, headers, [
      { role: "assistant", content: prev.done.reply },
      { role: "user", content: "haa" },
    ]);
    assert.equal(t1.streamedText.trim(), t1.done.reply.trim());
    assert.match(t1.done.reply, /2,521/);
    assert.match(t1.done.reply, /second confirmation required/i);
    assert.equal((await getOrders()).length, 0);

    // 2. ETA question while stage 1 pending -> BOTH stream and done preserve ETA & confirmation state
    const tEta = await postChatSse(baseUrl, headers, [
      { role: "assistant", content: t1.done.reply },
      { role: "user", content: "What is the delivery ETA?" },
    ]);
    assert.equal(tEta.streamedText.trim(), tEta.done.reply.trim());
    assert.match(tEta.streamedText, /minutes/i);
    assert.match(tEta.done.reply, /minutes/i);
    assert.match(tEta.done.reply, /MG Road/i);
    assert.match(tEta.done.reply, /2,521/);
    const etaConf = tEta.done.pendingConfirmation as {
      confirmationId: string;
      total: number;
      approvalStage: number;
      secondConfirmationAckRequired: boolean;
    };
    assert.equal(etaConf.confirmationId, cid);
    assert.equal(etaConf.total, 2521);
    assert.equal(etaConf.approvalStage, 1);
    assert.equal(etaConf.secondConfirmationAckRequired, true);
    assert.equal((await getOrders()).length, 0);

    // 3. Unacknowledged 2nd attempt -> stream matches done, 0 orders
    const tUnack = await postChatSse(baseUrl, headers, [
      { role: "assistant", content: t1.done.reply },
      { role: "user", content: "haan" },
    ]);
    assert.equal(tUnack.streamedText.trim(), tUnack.done.reply.trim());
    assert.equal((await getOrders()).length, 0);

    // Ack prompt
    await fetch(`${baseUrl}/api/orders/confirmations/${cid}/ack`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approval_stage: 1 }),
    });

    // 4. Replay of 1st approval -> stream matches done, 0 orders
    const tReplay1 = await postChatSse(baseUrl, headers, [
      { role: "assistant", content: prev.done.reply },
      { role: "user", content: "haa" },
    ]);
    assert.equal(tReplay1.streamedText.trim(), tReplay1.done.reply.trim());
    assert.equal((await getOrders()).length, 0);

    // 5. Valid separate 2nd approval -> 1 order, matching stream & done receipt, spoken once
    const t2 = await postChatSse(baseUrl, headers, [
      { role: "assistant", content: prev.done.reply },
      { role: "user", content: "haa" },
      { role: "assistant", content: t1.done.reply },
      { role: "user", content: "haan" },
    ]);
    const orders = await getOrders();
    assert.equal(orders.length, 1);
    assert.equal(orders[0].total, 2521);
    assert.equal(t2.streamedText.trim(), t2.done.reply.trim());
    assert.ok(t2.done.reply.includes(orders[0].orderId));
    assert.ok(t2.done.reply.includes("₹2521"));

    const { speech, spoken } = createMockSpeech();
    assert.equal(speech.speakTurn("fb_hv_done", t2.done.reply), true);
    assert.equal(speech.speakTurn("fb_hv_done", t2.done.reply), false);
    assert.equal(spoken.length, 1);
    assert.ok(spoken[0].text.includes(orders[0].orderId));
    assert.match(spoken[0].text, /rupees 2521/i);

    // Retry creates no duplicate
    await postChatSse(baseUrl, headers, [
      { role: "assistant", content: prev.done.reply },
      { role: "user", content: "haa" },
      { role: "assistant", content: t1.done.reply },
      { role: "user", content: "haan" },
    ]);
    assert.equal((await getOrders()).length, 1);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    await close();
  }
});
