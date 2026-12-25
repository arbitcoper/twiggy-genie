import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { CONFIG } from "../src/config.js";
import { createApp } from "../src/server.js";
import {
  SpeechOutputController,
  stripMarkdownForSpeech,
  VoiceInputController,
  type SpeechRecognitionLike,
  type SpeechSynthesisLike,
  type SpeechSynthesisUtteranceLike,
} from "../web/src/voice.js";

function createMockRecognition() {
  let instance: MockRecognition | null = null;
  class MockRecognition implements SpeechRecognitionLike {
    lang = "";
    continuous = false;
    interimResults = false;
    maxAlternatives = 1;
    onstart: (() => void) | null = null;
    onresult: SpeechRecognitionLike["onresult"] = null;
    onerror: SpeechRecognitionLike["onerror"] = null;
    onend: (() => void) | null = null;
    started = false;
    stopped = false;
    aborted = false;
    constructor() {
      instance = this;
    }
    start() {
      this.started = true;
      this.onstart?.();
    }
    stop() {
      this.stopped = true;
      this.onend?.();
    }
    abort() {
      this.aborted = true;
      this.onend?.();
    }
  }
  return {
    ctor: MockRecognition,
    getInstance: () => instance!,
  };
}

function createMockSpeech() {
  const spoken: SpeechSynthesisUtteranceLike[] = [];
  let cancelCount = 0;
  const synth: SpeechSynthesisLike = {
    getVoices: () => [{ lang: "en-IN", name: "Indian English" }],
    speak(u) {
      spoken.push(u);
      u.onstart?.();
    },
    cancel() {
      cancelCount += 1;
    },
  };
  const createUtterance = (text: string): SpeechSynthesisUtteranceLike => ({
    text,
    lang: "",
    rate: 1,
    pitch: 1,
    voice: null,
    onstart: null,
    onend: null,
    onerror: null,
  });
  return {
    synth,
    spoken,
    getCancelCount: () => cancelCount,
    createUtterance,
  };
}

test("Voice input: en-IN, editable final transcript, interim separation, dedup, cancel & late results", () => {
  const mock = createMockRecognition();
  const events: {
    listening: boolean[];
    interims: string[];
    finals: string[];
    restored: string[];
    errors: string[];
  } = { listening: [], interims: [], finals: [], restored: [], errors: [] };

  const ctrl = new VoiceInputController({
    lang: "en-IN",
    getRecognitionCtor: () => mock.ctor,
    onListeningChange: (l) => events.listening.push(l),
    onInterim: (t) => events.interims.push(t),
    onFinalTranscript: (merged) => events.finals.push(merged),
    onDraftRestore: (d) => events.restored.push(d),
    onError: (e) => events.errors.push(e),
  });

  assert.equal(ctrl.isSupported(), true);
  assert.equal(ctrl.start("My draft"), true);
  assert.equal(mock.getInstance().lang, "en-IN");
  assert.equal(ctrl.isListening(), true);

  // Interim result never changes final draft
  mock.getInstance().onresult?.({
    resultIndex: 0,
    results: [{ isFinal: false, length: 1, 0: { transcript: "ek paneer" } }],
  });
  assert.equal(events.interims.at(-1), "ek paneer");
  assert.equal(events.finals.length, 0);

  // Final result merges with existing draft cleanly
  mock.getInstance().onresult?.({
    resultIndex: 0,
    results: [{ isFinal: true, length: 1, 0: { transcript: "ek paneer dosa" } }],
  });
  assert.equal(events.finals.at(-1), "My draft ek paneer dosa");

  // Duplicate final recognition event is ignored
  mock.getInstance().onresult?.({
    resultIndex: 0,
    results: [{ isFinal: true, length: 1, 0: { transcript: "ek paneer dosa" } }],
  });
  assert.equal(events.finals.at(-1), "My draft ek paneer dosa");

  // Cancel restores original draft and ignores late results
  const cancelledRec = mock.getInstance();
  ctrl.cancel();
  assert.equal(cancelledRec.aborted, true);
  assert.equal(events.restored.at(-1), "My draft");
  assert.equal(ctrl.isListening(), false);

  const finalsBeforeLate = events.finals.length;
  cancelledRec.onresult?.({
    resultIndex: 1,
    results: [
      { isFinal: true, length: 1, 0: { transcript: "ek paneer dosa" } },
      { isFinal: true, length: 1, 0: { transcript: "late haa" } },
    ],
  });
  assert.equal(events.finals.length, finalsBeforeLate);
});

test("Voice input: permission denied, network error, and unsupported browser preserve draft", () => {
  const errors: string[] = [];
  const restored: string[] = [];

  // Unsupported browser
  const unsupported = new VoiceInputController({
    getRecognitionCtor: () => null,
    onError: (e) => errors.push(e),
    onDraftRestore: (d) => restored.push(d),
  });
  assert.equal(unsupported.isSupported(), false);
  assert.equal(unsupported.start("Keep me"), false);
  assert.match(errors.at(-1) ?? "", /not supported/i);

  // Permission denied
  const mock = createMockRecognition();
  const deniedCtrl = new VoiceInputController({
    getRecognitionCtor: () => mock.ctor,
    onError: (e) => errors.push(e),
    onDraftRestore: (d) => restored.push(d),
  });
  deniedCtrl.start("Keep typed draft");
  mock.getInstance().onerror?.({ error: "not-allowed" });
  assert.equal(restored.at(-1), "Keep typed draft");
  assert.match(errors.at(-1) ?? "", /permission was denied/i);

  // Network failure
  deniedCtrl.start("Draft 2");
  mock.getInstance().onerror?.({ error: "network" });
  assert.equal(restored.at(-1), "Draft 2");
  assert.match(errors.at(-1) ?? "", /network error/i);
});

test("Speech output: opt-in, markdown stripping, once-per-turn, mute/stop, and mic exclusivity", () => {
  const mockSpeech = createMockSpeech();
  const mockRec = createMockRecognition();
  const speakingChanges: boolean[] = [];

  let voiceInput!: VoiceInputController;
  const speech = new SpeechOutputController({
    lang: "en-IN",
    getSynthesis: () => mockSpeech.synth,
    createUtterance: mockSpeech.createUtterance,
    isMicActive: () => voiceInput.isListening(),
    onSpeakingChange: (s) => speakingChanges.push(s),
  });
  voiceInput = new VoiceInputController({
    getRecognitionCtor: () => mockRec.ctor,
    onBeforeStart: () => speech.stop(),
  });

  // Markdown stripped cleanly while keeping order ID & payable total
  const cleaned = stripMarkdownForSpeech(
    "✅ **Order placed!** `ORD-1234ABCD`\n\n| Restaurant | Dish |\n| --- | --- |\n| Spice | Dosa |\n\n- Payable total: **₹389**"
  );
  assert.match(cleaned, /ORD-1234ABCD/);
  assert.match(cleaned, /rupees 389/i);
  assert.match(cleaned, /table on screen/i);
  assert.equal(cleaned.includes("|"), false);
  assert.equal(cleaned.includes("**"), false);

  // Opt-in: off by default
  assert.equal(speech.isEnabled(), false);
  assert.equal(speech.speakTurn("turn_1", "Hello **₹389**"), false);
  assert.equal(mockSpeech.spoken.length, 0);

  // Turn on -> speaks once per turnId
  speech.setEnabled(true);
  assert.equal(speech.speakTurn("turn_1", "Order placed! **ORD-1A2B** Total: ₹389"), true);
  assert.equal(mockSpeech.spoken.length, 1);
  assert.equal(mockSpeech.spoken[0].voice?.lang, "en-IN");
  assert.equal(speech.speakTurn("turn_1", "Duplicate call"), false);
  assert.equal(mockSpeech.spoken.length, 1);

  // Starting mic stops active speech playback immediately
  const cancelsBeforeMic = mockSpeech.getCancelCount();
  voiceInput.start("");
  assert.ok(mockSpeech.getCancelCount() > cancelsBeforeMic);
  assert.equal(speech.isSpeaking(), false);

  // While mic is listening, speech will NOT start (prevents feedback loop)
  assert.equal(speech.speakTurn("turn_2", "Should not speak during mic"), false);
  assert.equal(mockSpeech.spoken.length, 1);

  // Stop mic -> speech works again, mute cancels immediately
  voiceInput.stop();
  assert.equal(speech.speakTurn("turn_3", "Ready!"), true);
  assert.equal(speech.isSpeaking(), true);
  speech.setEnabled(false);
  assert.equal(speech.isSpeaking(), false);
  assert.ok(speakingChanges.includes(true));
  assert.ok(speakingChanges.includes(false));
});

test("Voice transcript-to-checkout safety: haa/haan require preview, acked 2nd confirm > ₹2,000, speech never acks", async () => {
  const { app, simulator } = createApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const origGem = CONFIG.geminiApiKey;
  const origOai = CONFIG.openaiApiKey;
  (CONFIG as { geminiApiKey: string }).geminiApiKey = "";
  (CONFIG as { openaiApiKey: string }).openaiApiKey = "";

  const mockSpeech = createMockSpeech();
  const speech = new SpeechOutputController({
    getSynthesis: () => mockSpeech.synth,
    createUtterance: mockSpeech.createUtterance,
  });
  speech.setEnabled(true);

  try {
    const createProfile = async (budget: number) => {
      const { token } = (await (
        await fetch(`${baseUrl}/api/eval/token`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ diet: "veg", allergens: [], city: "Bengaluru", budget }),
        })
      ).json()) as { token: string };
      return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
    };
    const orderCount = async (h: Record<string, string>) =>
      ((await (await fetch(`${baseUrl}/api/orders`, { headers: h })).json()) as { orders: unknown[] })
        .orders.length;

    // 1. Spoken "haa" with NO prior preview -> 0 orders
    const h1 = await createProfile(500);
    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers: h1,
      body: JSON.stringify({ dish_id: "D0001", quantity: 1 }),
    });
    await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: h1,
      body: JSON.stringify({ stream: false, messages: [{ role: "user", content: "haa" }] }),
    });
    assert.equal(await orderCount(h1), 0);

    // 2. Preview -> spoken "haan" -> 1 order; replay -> still 1 order
    const p1 = (await (
      await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: h1,
        body: JSON.stringify({ stream: false, messages: [{ role: "user", content: "Preview my current cart." }] }),
      })
    ).json()) as { reply: string; pendingConfirmation: { confirmationId: string } };
    speech.speakTurn("p1", p1.reply);

    const c1 = (await (
      await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: h1,
        body: JSON.stringify({
          stream: false,
          messages: [
            { role: "user", content: "Preview my current cart." },
            { role: "assistant", content: p1.reply },
            { role: "user", content: "haan" },
          ],
        }),
      })
    ).json()) as { reply: string };
    assert.equal(await orderCount(h1), 1);
    speech.speakTurn("c1", c1.reply);
    assert.match(mockSpeech.spoken.at(-1)?.text ?? "", /ORD-/);
    assert.match(mockSpeech.spoken.at(-1)?.text ?? "", /389/);

    // Replay leaves count at 1
    await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: h1,
      body: JSON.stringify({
        stream: false,
        messages: [
          { role: "user", content: "Preview my current cart." },
          { role: "assistant", content: p1.reply },
          { role: "user", content: "haan" },
        ],
      }),
    });
    assert.equal(await orderCount(h1), 1);

    // 3. ₹2,521 flow: speech playback NEVER counts as acknowledgement!
    const h2 = await createProfile(5000);
    await fetch(`${baseUrl}/api/cart/items`, {
      method: "POST",
      headers: h2,
      body: JSON.stringify({ dish_id: "D0001", quantity: 7 }),
    });
    const prev2 = (await (
      await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: h2,
        body: JSON.stringify({ stream: false, messages: [{ role: "user", content: "Preview my current cart." }] }),
      })
    ).json()) as { reply: string; pendingConfirmation: { confirmationId: string; total: number } };
    assert.equal(prev2.pendingConfirmation.total, 2521);

    const first = (await (
      await fetch(`${baseUrl}/api/chat`, {
        method: "POST",
        headers: h2,
        body: JSON.stringify({
          stream: false,
          messages: [
            { role: "assistant", content: prev2.reply },
            { role: "user", content: "haa" },
          ],
        }),
      })
    ).json()) as { reply: string; pendingConfirmation: { confirmationId: string } };
    assert.equal(await orderCount(h2), 0);

    // Speak the second prompt — MUST NOT ack the confirmation!
    speech.speakTurn("hv_stage1", first.reply);

    await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: h2,
      body: JSON.stringify({
        stream: false,
        messages: [
          { role: "assistant", content: prev2.reply },
          { role: "user", content: "haa" },
          { role: "assistant", content: first.reply },
          { role: "user", content: "haan" },
        ],
      }),
    });
    assert.equal(await orderCount(h2), 0);

    // Explicit client acknowledgement -> separate "haan" places exactly 1 order
    await fetch(`${baseUrl}/api/orders/confirmations/${prev2.pendingConfirmation.confirmationId}/ack`, {
      method: "POST",
      headers: h2,
      body: JSON.stringify({ approval_stage: 1 }),
    });
    await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: h2,
      body: JSON.stringify({
        stream: false,
        messages: [
          { role: "assistant", content: prev2.reply },
          { role: "user", content: "haa" },
          { role: "assistant", content: first.reply },
          { role: "user", content: "haan" },
        ],
      }),
    });
    assert.equal(await orderCount(h2), 1);
  } finally {
    (CONFIG as { geminiApiKey: string }).geminiApiKey = origGem;
    (CONFIG as { openaiApiKey: string }).openaiApiKey = origOai;
    simulator.stopAll();
    server.closeAllConnections?.();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
