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

test("Explicit address-change preview builds canonical ₹2,521 / 70 min output and resets approvals", async () => {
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
    ).json()) as { confirmation_id: string; total: number };
    assert.equal(mgPrev.total, 2521);

    // Advance old MG Road preview to stage 1 and ack it so we prove approvals do NOT carry over
    store.confirmations.get(mgPrev.confirmation_id)!.presented = true;
    store.confirmations.get(mgPrev.confirmation_id)!.approvalStage = 1;
    store.confirmations.get(mgPrev.confirmation_id)!.secondPromptPresented = true;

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
      // Deliberately quote wrong price ₹999
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "Updated preview to Electronic City. Total: ₹999." }],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as typeof globalThis.fetch;

    const r = await postChatSse(baseUrl, headers, [
      { role: "user", content: "Change my address to Electronic City, Bengaluru and tell me the ETA" },
    ]);

    assert.equal(r.streamedText.trim(), r.done.reply.trim());
    assert.match(r.done.reply, /2,521/);
    assert.match(r.done.reply, /70\s*min/i);
    assert.match(r.done.reply, /Electronic City/i);
    assert.equal(r.streamedText.includes("999"), false);
    assert.equal(r.done.reply.includes("999"), false);
    assert.ok(r.done.pendingConfirmation);
    assert.notEqual(r.done.pendingConfirmation!.confirmationId, mgPrev.confirmation_id);
    assert.equal(r.done.pendingConfirmation!.approvalStage ?? 0, 0);

    const newConf = store.confirmations.get(r.done.pendingConfirmation!.confirmationId)!;
    assert.equal(newConf.approvalStage, 0);
    assert.equal(newConf.deliveryAddress, "Electronic City, Bengaluru");

    const orders = ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as { orders: unknown[] }).orders;
    assert.equal(orders.length, 0);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    globalThis.fetch = origFetch;
    await close();
  }
});

test("ETA-only requests stay read-only with/without '?' for both live provider and fallback, before and after ack", async () => {
  const { baseUrl, close } = await startServer();
  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  const origFetch = globalThis.fetch;

  try {
    for (const mode of ["live_provider_mock", "fallback"] as const) {
      const headers = await createProfile(baseUrl, 5000);
      await fetch(`${baseUrl}/api/cart/items`, {
        method: "POST",
        headers,
        body: JSON.stringify({ dish_id: "D0001", quantity: 7 }),
      });

      let geminiCalls = 0;
      if (mode === "live_provider_mock") {
        (CONFIG as { geminiApiKey: string }).geminiApiKey = "mock-gem";
        (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
        globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
          const u = typeof url === "string" ? url : url.toString();
          if (!u.includes("generativelanguage.googleapis.com")) return origFetch(url, init);
          geminiCalls++;
          // If ETA accidentally reached the provider, it would call preview_order and supersede cid!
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
        }) as typeof globalThis.fetch;
      } else {
        (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
        (CONFIG as { openaiApiKey: string }).openaiApiKey = "";
      }

      const prev = (await (
        await fetch(`${baseUrl}/api/orders/preview`, {
          method: "POST",
          headers,
          body: JSON.stringify({ delivery_address: "Electronic City, Bengaluru" }),
        })
      ).json()) as { confirmation_id: string };
      const confBefore = store.confirmations.get(prev.confirmation_id)!;
      confBefore.presented = true;
      confBefore.approvalStage = 1;
      confBefore.firstApprovalTurnKey = "first_turn_key";
      confBefore.secondPromptPresented = false;
      const origExpiresAt = confBefore.expiresAt;

      const getOrders = async () =>
        ((await (await fetch(`${baseUrl}/api/orders`, { headers })).json()) as {
          orders: Array<{ orderId: string; total: number; deliveryAddress: string }>;
        }).orders;

      // Ask ETA BEFORE ack (with and without '?')
      for (const q of ["What is the delivery ETA?", "What is the delivery ETA", "Tell me the delivery ETA."]) {
        const r = await postChatSse(baseUrl, headers, [{ role: "user", content: q }]);
        assert.equal(r.streamedText.trim(), r.done.reply.trim(), `${mode} ${q}`);
        assert.match(r.done.reply, /70\s*minutes/i, `${mode} ${q}`);
        assert.match(r.done.reply, /Electronic City/i, `${mode} ${q}`);
        assert.match(r.done.reply, /2,521/, `${mode} ${q}`);
        const after = store.confirmations.get(prev.confirmation_id)!;
        assert.equal(after.used, false, `${mode} ${q}`);
        assert.equal(after.approvalStage, 1, `${mode} ${q}`);
        assert.equal(after.expiresAt, origExpiresAt, `${mode} ${q}`);
        assert.equal(after.secondPromptPresented, false, `${mode} ${q}`);
        assert.equal((await getOrders()).length, 0, `${mode} ${q}`);
        const cart = ((await (await fetch(`${baseUrl}/api/cart`, { headers })).json()) as {
          cart: { items: Array<{ dishId: string; quantity: number }> };
        }).cart;
        assert.equal(cart.items.length, 1, `${mode} ${q}`);
        assert.equal(cart.items[0].dishId, "D0001", `${mode} ${q}`);
        assert.equal(cart.items[0].quantity, 7, `${mode} ${q}`);
      }
      assert.equal(geminiCalls, 0, `${mode} should never invoke provider for ETA-only request`);

      // Ack second prompt
      const ackRes = await fetch(`${baseUrl}/api/orders/confirmations/${prev.confirmation_id}/ack`, {
        method: "POST",
        headers,
        body: JSON.stringify({ approval_stage: 1 }),
      });
      assert.equal(ackRes.status, 200);

      // Ask ETA AFTER ack -> preserves secondPromptPresented=true
      const rAfterAck = await postChatSse(baseUrl, headers, [{ role: "user", content: "What is the delivery ETA" }]);
      assert.equal(rAfterAck.streamedText.trim(), rAfterAck.done.reply.trim());
      assert.match(rAfterAck.done.reply, /70\s*minutes/i);
      const afterAck = store.confirmations.get(prev.confirmation_id)!;
      assert.equal(afterAck.secondPromptPresented, true);
      assert.equal(afterAck.approvalStage, 1);
      assert.equal(afterAck.expiresAt, origExpiresAt);
      assert.equal((await getOrders()).length, 0);

      // Now separate valid 2nd approval places 1 order at Electronic City (only in fallback mode; mock always calls preview_order)
      if (mode === "fallback") {
        const t2 = await postChatSse(baseUrl, headers, [
          { role: "assistant", content: "Second confirmation required for ₹2,521." },
          { role: "user", content: "haan" },
        ]);
        const orders = await getOrders();
        assert.equal(orders.length, 1);
        assert.equal(orders[0].total, 2521);
        assert.equal(orders[0].deliveryAddress, "Electronic City, Bengaluru");
        assert.equal(t2.streamedText.trim(), t2.done.reply.trim());
        assert.ok(t2.done.reply.includes(orders[0].orderId));
        assert.ok(t2.done.reply.includes("₹2521"));

        const { speech, spoken } = createMockSpeech();
        assert.equal(speech.speakTurn(`eta_done_${mode}`, t2.done.reply), true);
        assert.equal(spoken.length, 1);
        assert.ok(spoken[0].text.includes(orders[0].orderId));
        assert.match(spoken[0].text, /rupees 2521/i);

        // Retry creates no duplicate
        await postChatSse(baseUrl, headers, [
          { role: "assistant", content: "Second confirmation required for ₹2,521." },
          { role: "user", content: "haan" },
        ]);
        assert.equal((await getOrders()).length, 1);
      }
    }
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    globalThis.fetch = origFetch;
    await close();
  }
});
