import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { CONFIG } from "../src/config.js";
import { store } from "../src/db/store.js";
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
  let done: {
    reply: string;
    provider: string;
    toolTrace: Array<{ tool: string; ok: boolean }>;
    pendingConfirmation: {
      confirmationId: string;
      total: number;
      approvalStage?: number;
      secondConfirmationAckRequired?: boolean;
    } | null;
  } | null = null;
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
  assert.ok(done);
  return { streamedText: tokens.join(""), done: done! };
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

test("Fallback: 'What is the ETA for my order' (with/without '?') stays read-only; explicit order ID still tracks", async () => {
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
    const prev = (await (
      await fetch(`${baseUrl}/api/orders/preview`, {
        method: "POST",
        headers,
        body: JSON.stringify({ delivery_address: "MG Road, Bengaluru" }),
      })
    ).json()) as { confirmation_id: string };
    const conf = store.confirmations.get(prev.confirmation_id)!;
    conf.presented = true;
    conf.approvalStage = 1;
    conf.firstApprovalTurnKey = "t1";
    conf.secondPromptPresented = false;
    const origExp = conf.expiresAt;

    // Before ack: with and without '?' (including "What is my order ETA")
    for (const q of [
      "What is the ETA for my order",
      "What is the ETA for my order?",
      "What is my order ETA",
      "What is my order ETA?",
    ]) {
      const r = await postChatSse(baseUrl, headers, [{ role: "user", content: q }]);
      assert.equal(r.streamedText.trim(), r.done.reply.trim(), q);
      assert.match(r.done.reply, /minutes/i, q);
      assert.match(r.done.reply, /2,521/, q);
      const after = store.confirmations.get(prev.confirmation_id)!;
      assert.equal(after.used, false, q);
      assert.equal(after.approvalStage, 1, q);
      assert.equal(after.expiresAt, origExp, q);
      assert.equal(after.secondPromptPresented, false, q);
      const cart = ((await (await fetch(`${baseUrl}/api/cart`, { headers })).json()) as {
        cart: { items: Array<{ dishId: string; quantity: number }>; total: number };
      }).cart;
      assert.equal(cart.items.length, 1, q);
      assert.equal(cart.items[0].dishId, "D0001", q);
      assert.equal(cart.items[0].quantity, 7, q);
      assert.equal(cart.total, 2521, q);
      const orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as { orders: unknown[] }).orders;
      assert.equal(orders.length, 0, q);
    }

    // After ack: state stays preserved (both phrasings)
    await fetch(`${baseUrl}/api/orders/confirmations/${prev.confirmation_id}/ack`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approval_stage: 1 }),
    });
    for (const q of ["What is the ETA for my order", "What is my order ETA", "What is my order ETA?"]) {
      const rAfter = await postChatSse(baseUrl, headers, [{ role: "user", content: q }]);
      assert.equal(rAfter.streamedText.trim(), rAfter.done.reply.trim(), q);
      assert.equal(store.confirmations.get(prev.confirmation_id)!.secondPromptPresented, true, q);
      assert.equal(store.confirmations.get(prev.confirmation_id)!.approvalStage, 1, q);
      assert.equal(store.confirmations.get(prev.confirmation_id)!.expiresAt, origExp, q);
    }

    // Positive control: explicit order ID still uses track_order
    const trackUser = await createProfile(baseUrl, 500);
    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers: trackUser,
      body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
    });
    const tp = (await (
      await fetch(`${baseUrl}/api/orders/preview`, { method: "POST", headers: trackUser, body: "{}" })
    ).json()) as { confirmation_id: string };
    const placed = (await (
      await fetch(`${baseUrl}/api/orders`, {
        method: "POST",
        headers: trackUser,
        body: JSON.stringify({ confirmation_id: tp.confirmation_id }),
      })
    ).json()) as { order: { orderId: string } };
    const tr = await postChatSse(baseUrl, trackUser, [
      { role: "user", content: `What is the ETA for ${placed.order.orderId}` },
    ]);
    assert.ok(tr.done.toolTrace.some((t) => t.tool === "track_order" && t.ok));
    assert.ok(tr.done.reply.includes(placed.order.orderId));
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    await close();
  }
});

test("Combined address edit + ETA question updates preview to Electronic City 70 min and completes with 2 approvals", async () => {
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
    const mgPrev = (await (
      await fetch(`${baseUrl}/api/orders/preview`, {
        method: "POST",
        headers,
        body: JSON.stringify({ delivery_address: "MG Road, Bengaluru" }),
      })
    ).json()) as { confirmation_id: string };
    store.confirmations.get(mgPrev.confirmation_id)!.presented = true;
    store.confirmations.get(mgPrev.confirmation_id)!.approvalStage = 1;
    store.confirmations.get(mgPrev.confirmation_id)!.secondPromptPresented = true;

    const rEdit = await postChatSse(baseUrl, headers, [
      {
        role: "user",
        content: "Change the delivery address to Electronic City, Bengaluru and tell me the delivery ETA?",
      },
    ]);
    assert.equal(rEdit.streamedText.trim(), rEdit.done.reply.trim());
    assert.match(rEdit.done.reply, /Electronic City, Bengaluru/);
    assert.match(rEdit.done.reply, /70\s*min/i);
    assert.match(rEdit.done.reply, /2,521/);
    const ecCid = rEdit.done.pendingConfirmation!.confirmationId;
    assert.notEqual(ecCid, mgPrev.confirmation_id);
    assert.equal(store.confirmations.get(ecCid)!.deliveryAddress, "Electronic City, Bengaluru");
    assert.equal(store.confirmations.get(ecCid)!.estimatedEtaMinutes, 70);
    assert.equal(store.confirmations.get(ecCid)!.approvalStage, 0);

    // Stale ack for old MG Road preview fails with 409
    const staleAck = await fetch(`${baseUrl}/api/orders/confirmations/${mgPrev.confirmation_id}/ack`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approval_stage: 1 }),
    });
    assert.equal(staleAck.status, 409);

    const getOrders = async () =>
      ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as {
        orders: Array<{ orderId: string; total: number; deliveryAddress: string }>;
      }).orders;

    // 1st approval & unacked 2nd attempt -> 0 orders
    const t1 = await postChatSse(baseUrl, headers, [
      { role: "assistant", content: rEdit.done.reply },
      { role: "user", content: "haa" },
    ]);
    assert.equal((await getOrders()).length, 0);
    await postChatSse(baseUrl, headers, [
      { role: "assistant", content: rEdit.done.reply },
      { role: "user", content: "haa" },
      { role: "assistant", content: t1.done.reply },
      { role: "user", content: "haan" },
    ]);
    assert.equal((await getOrders()).length, 0);

    // Ack new Electronic City preview -> separate 2nd approval places 1 order
    const okAck = await fetch(`${baseUrl}/api/orders/confirmations/${ecCid}/ack`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approval_stage: 1 }),
    });
    assert.equal(okAck.status, 200);
    const t2 = await postChatSse(baseUrl, headers, [
      { role: "assistant", content: rEdit.done.reply },
      { role: "user", content: "haa" },
      { role: "assistant", content: t1.done.reply },
      { role: "user", content: "haan" },
    ]);
    const orders = await getOrders();
    assert.equal(orders.length, 1);
    assert.equal(orders[0].deliveryAddress, "Electronic City, Bengaluru");
    assert.equal(orders[0].total, 2521);
    assert.ok(t2.done.reply.includes(orders[0].orderId));
    assert.ok(t2.done.reply.includes("₹2521"));

    // Replay creates no duplicate
    await postChatSse(baseUrl, headers, [
      { role: "assistant", content: rEdit.done.reply },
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

test("Provider calling only view_cart on address edit cannot leak Electronic City or ₹999", async () => {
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
    ).json()) as { confirmation_id: string };
    store.confirmations.get(mgPrev.confirmation_id)!.presented = true;
    store.confirmations.get(mgPrev.confirmation_id)!.approvalStage = 1;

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
              { content: { role: "model", parts: [{ functionCall: { name: "view_cart", args: {} } }] } },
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
                parts: [{ text: "Address changed to Electronic City! Payable total: ₹999." }],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof globalThis.fetch;

    const r = await postChatSse(baseUrl, headers, [
      { role: "assistant", content: `Preview ₹2,521 (${mgPrev.confirmation_id})` },
      { role: "user", content: "Change the delivery address to Electronic City, Bengaluru" },
    ]);

    assert.equal(r.streamedText.trim(), r.done.reply.trim());
    assert.equal(r.streamedText.includes("Electronic City"), false);
    assert.equal(r.done.reply.includes("Electronic City"), false);
    assert.equal(r.streamedText.includes("999"), false);
    assert.equal(r.done.reply.includes("999"), false);
    assert.match(r.done.reply, /MG Road/i);
    assert.match(r.done.reply, /2,521/);
    assert.equal(r.done.pendingConfirmation?.confirmationId, mgPrev.confirmation_id);
    assert.equal(r.done.pendingConfirmation?.approvalStage, 1);

    const { speech, spoken } = createMockSpeech();
    speech.speakTurn("false_addr_guard", r.done.reply);
    assert.equal(spoken.length, 1);
    assert.equal(spoken[0].text.includes("Electronic City"), false);
    assert.equal(spoken[0].text.includes("999"), false);
    assert.match(spoken[0].text, /MG Road/i);
    assert.match(spoken[0].text, /2,521/);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    globalThis.fetch = origFetch;
    await close();
  }
});

test("Combined address edit + ETA runs deterministically even when Gemini is configured", async () => {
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
    ).json()) as { confirmation_id: string };
    store.confirmations.get(mgPrev.confirmation_id)!.presented = true;
    store.confirmations.get(mgPrev.confirmation_id)!.approvalStage = 1;
    store.confirmations.get(mgPrev.confirmation_id)!.secondPromptPresented = true;

    let llmCalls = 0;
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-gem";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      if (u.includes("generativelanguage.googleapis.com")) {
        llmCalls++;
        throw new Error("LLM should not be called for deterministic combined address+ETA");
      }
      return origFetch(url, init);
    }) as typeof globalThis.fetch;

    const r = await postChatSse(baseUrl, headers, [
      {
        role: "user",
        content: "Change the delivery address to Electronic City, Bengaluru and tell me the delivery ETA?",
      },
    ]);
    assert.equal(llmCalls, 0);
    assert.equal(r.done.provider, "local-action");
    assert.equal(r.streamedText.trim(), r.done.reply.trim());
    assert.match(r.done.reply, /Electronic City, Bengaluru/);
    assert.match(r.done.reply, /70\s*min/i);
    assert.match(r.done.reply, /2,521/);
    const ecCid = r.done.pendingConfirmation!.confirmationId;
    assert.notEqual(ecCid, mgPrev.confirmation_id);
    assert.equal(store.confirmations.get(ecCid)!.deliveryAddress, "Electronic City, Bengaluru");
    assert.equal(store.confirmations.get(ecCid)!.estimatedEtaMinutes, 70);
    assert.equal(store.confirmations.get(ecCid)!.approvalStage, 0);
    assert.equal(store.confirmations.get(ecCid)!.secondPromptPresented, false);

    // One-off override must NOT mutate the saved profile address
    const profile = ((await (await fetch(`${baseUrl}/api/auth/me`, { headers })).json()) as {
      user: { address: string };
    }).user;
    assert.equal(profile.address, "MG Road, Bengaluru");

    const orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as { orders: unknown[] }).orders;
    assert.equal(orders.length, 0);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    globalThis.fetch = origFetch;
    await close();
  }
});

test("'Send to Electronic City, Bengaluru and tell me the delivery ETA?' works in fallback and with provider configured", async () => {
  const { baseUrl, close } = await startServer();
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;

  const runScenario = async (withProvider: boolean) => {
    let llmCalls = 0;
    (CONFIG as { geminiApiKey: string }).geminiApiKey = withProvider ? "mock-gem" : "";
    (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const u = typeof url === "string" ? url : url.toString();
      if (u.includes("generativelanguage.googleapis.com")) {
        llmCalls++;
        throw new Error("LLM should not be called for deterministic 'Send to ... and tell me the delivery ETA?'");
      }
      return origFetch(url, init);
    }) as typeof globalThis.fetch;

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
    ).json()) as { confirmation_id: string };
    store.confirmations.get(mgPrev.confirmation_id)!.presented = true;
    store.confirmations.get(mgPrev.confirmation_id)!.approvalStage = 1;
    store.confirmations.get(mgPrev.confirmation_id)!.secondPromptPresented = true;

    const rEdit = await postChatSse(baseUrl, headers, [
      {
        role: "user",
        content: "Send to Electronic City, Bengaluru and tell me the delivery ETA?",
      },
    ]);
    assert.equal(llmCalls, 0);
    assert.equal(rEdit.done.provider, "local-action");
    assert.equal(rEdit.streamedText.trim(), rEdit.done.reply.trim());
    assert.match(rEdit.done.reply, /Electronic City, Bengaluru/);
    assert.match(rEdit.done.reply, /70\s*min/i);
    assert.match(rEdit.done.reply, /2,521/);
    const ecCid = rEdit.done.pendingConfirmation!.confirmationId;
    assert.notEqual(ecCid, mgPrev.confirmation_id);
    assert.equal(store.confirmations.get(ecCid)!.deliveryAddress, "Electronic City, Bengaluru");
    assert.equal(store.confirmations.get(ecCid)!.estimatedEtaMinutes, 70);
    assert.equal(store.confirmations.get(ecCid)!.approvalStage, 0);
    assert.equal(store.confirmations.get(ecCid)!.secondPromptPresented, false);

    // Saved profile address remains MG Road
    const profile = ((await (await fetch(`${baseUrl}/api/auth/me`, { headers })).json()) as {
      user: { address: string };
    }).user;
    assert.equal(profile.address, "MG Road, Bengaluru");

    // Stale ack for old MG Road confirmation returns 409
    const staleAck = await fetch(`${baseUrl}/api/orders/confirmations/${mgPrev.confirmation_id}/ack`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approval_stage: 1 }),
    });
    assert.equal(staleAck.status, 409);

    const getOrders = async () =>
      ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as {
        orders: Array<{ orderId: string; total: number; deliveryAddress: string; estimatedEtaMinutes: number }>;
      }).orders;
    assert.equal((await getOrders()).length, 0);

    // Complete with two separate approvals (offline fallback to test deterministic state machine)
    (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
    const t1 = await postChatSse(baseUrl, headers, [
      { role: "assistant", content: rEdit.done.reply },
      { role: "user", content: "haa" },
    ]);
    assert.equal((await getOrders()).length, 0);
    await postChatSse(baseUrl, headers, [
      { role: "assistant", content: rEdit.done.reply },
      { role: "user", content: "haa" },
      { role: "assistant", content: t1.done.reply },
      { role: "user", content: "haan" },
    ]);
    assert.equal((await getOrders()).length, 0);

    const ackOk = await fetch(`${baseUrl}/api/orders/confirmations/${ecCid}/ack`, {
      method: "POST",
      headers,
      body: JSON.stringify({ approval_stage: 1 }),
    });
    assert.equal(ackOk.status, 200);
    const t2 = await postChatSse(baseUrl, headers, [
      { role: "assistant", content: rEdit.done.reply },
      { role: "user", content: "haa" },
      { role: "assistant", content: t1.done.reply },
      { role: "user", content: "haan" },
    ]);
    const orders = await getOrders();
    assert.equal(orders.length, 1);
    assert.equal(orders[0].deliveryAddress, "Electronic City, Bengaluru");
    assert.equal(orders[0].estimatedEtaMinutes, 70);
    assert.equal(orders[0].total, 2521);
    assert.equal(t2.streamedText.trim(), t2.done.reply.trim());
    assert.ok(t2.done.reply.includes(orders[0].orderId));
    assert.ok(t2.done.reply.includes("₹2521"));

    // Replay leaves 1 order
    await postChatSse(baseUrl, headers, [
      { role: "assistant", content: rEdit.done.reply },
      { role: "user", content: "haa" },
      { role: "assistant", content: t1.done.reply },
      { role: "user", content: "haan" },
    ]);
    assert.equal((await getOrders()).length, 1);
  };

  try {
    await runScenario(false);
    await runScenario(true);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    globalThis.fetch = origFetch;
    await close();
  }
});
