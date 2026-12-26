# Twiggy Genie

AI-powered food ordering assistant for India AI Open 2026 (AI Engineer, Build · Round 2).

- **Live App:** https://twiggy-genie-4un0.onrender.com
- **Health Check:** https://twiggy-genie-4un0.onrender.com/api/health
- **Eval Token Endpoint:** `POST https://twiggy-genie-4un0.onrender.com/api/eval/token`
- **Remote MCP Endpoint:** `https://twiggy-genie-4un0.onrender.com/mcp` (`Authorization: Bearer <token>`)

Twiggy Genie combines:
1. **Twiggy Commerce API** seeded with the official 120 restaurants (`R001`–`R120`) and 3,000 dishes (`D0001`–`D3000`).
2. **Remote Streamable HTTP MCP server** at `/mcp` with per-user Bearer authentication and all 8 exact typed tools (`inputSchema` + `outputSchema`).
3. **Genie Web App** (`web/`) with streaming chat, collapsible MCP tool-call trace (G1), preference memory from past orders (G2), live cart sync, and real-time SSE order tracking pushed into **both the chat** (in-place tracking cards) and the **Orders** panel (G3).

## Quick Start

```bash
npm install
npm --prefix web install
cp .env.example .env   # add GEMINI_API_KEY or OPENAI_API_KEY (optional; offline fallback works without keys)
npm run build
npm start
```

Open `http://localhost:3000` (API health check: `GET /api/health`).

For development with live reload:
```bash
npm run dev                  # backend on :3000
npm --prefix web run dev     # frontend on :5173 (proxies /api and /mcp)
```

## Demo Accounts

Password for both demo accounts: `Password123!`

| Email | Diet | Allergens | City | Budget |
| --- | --- | --- | --- | --- |
| `demo.veg@twiggy.app` | `veg` | `peanut` | Bengaluru | ₹500 |
| `demo.jain@twiggy.app` | `jain` | `gluten` | Mumbai | ₹600 |

## Eval Token & Remote MCP Interface

### 1. Obtain a test bearer token (`POST /api/eval/token`)

```bash
curl -X POST http://localhost:3000/api/eval/token \
  -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanuts"],"city":"Bengaluru","budget":500}'
```

Response:
```json
{"token":"eyJ..."}
```

Accepted `diet` values: `veg`, `jain`, `eggetarian`, `nonveg`. Accepted cities: `Bengaluru`, `Mumbai`, `Delhi`, `Hyderabad`, `Chennai`, `Pune` (unsupported cities return HTTP `400`). Each call creates a fresh isolated user. Allergens are normalized (e.g. `"peanuts"` → `"peanut"`, `"milk"` → `"dairy"`).

### 2. Connect an MCP client to `/mcp`

```json
{
  "mcpServers": {
    "twiggy-genie": {
      "url": "http://localhost:3000/mcp",
      "headers": {
        "Authorization": "Bearer <TOKEN_FROM_EVAL_ENDPOINT>"
      }
    }
  }
}
```

You can also test interactively with MCP Inspector:
```bash
npx @modelcontextprotocol/inspector
```
Choose **Streamable HTTP**, URL `http://localhost:3000/mcp`, and add header `Authorization: Bearer <token>`.

### Exact 8 MCP Tools

All 8 tools publish both `inputSchema` and `outputSchema`. Expected errors (e.g. `SECOND_CONFIRMATION_REQUIRED`, `CONFIRMATION_EXPIRED`, `CONFIRMATION_USED`, `ALLERGEN_CONFLICT`) are returned as SDK-compatible tool errors (`isError: true` with JSON error code in `content[0].text`, omitting `structuredContent` so the official SDK never throws `-32602`).

| Tool | Purpose |
| --- | --- |
| `search_restaurants` | Search restaurants by city, cuisine, veg, price, rating, and ETA. |
| `get_menu` | Get a restaurant menu (`R001`–`R120`) with ETA, spice, allergens, and safety status. |
| `add_to_cart` | Add a dish (`D0001`–`D3000`) with code-enforced diet, allergen, closed-restaurant, and full payable budget checks. |
| `view_cart` | Read the authenticated user's cart, totals, ETA, and effective budget cap. |
| `preview_order` | Preview order with ETA computed from the **previewed** address; returns a single-use `confirmation_id`. For orders above ₹2,000, `second_confirmation_id` is **withheld** (`null`) until the first `place_order` call. |
| `place_order` | Place an order requiring a valid, unexpired `confirmation_id`. For orders above ₹2,000, direct MCP enforces **two separate calls**: call once with `confirmation_id` alone to record stage 1 and obtain `second_confirmation_id` (`SECOND_CONFIRMATION_REQUIRED`), then call again with both IDs after separate user approval. |
| `track_order` | Read the authenticated user's order status, ETA, and timeline. |
| `cancel_order` | Cancel an active (non-delivered) order belonging to the authenticated user. |

### High-Value Orders (> ₹2,000) via Direct MCP

1. Call `preview_order` → returns `confirmation_id`, `requires_second_confirmation: true`, `second_confirmation_id: null`, and a warning stating two separate approvals are required.
2. First approval: call `place_order({ confirmation_id })` alone → records `approval_stage: 1`, creates **0 orders**, and returns `isError: true` with `code: "SECOND_CONFIRMATION_REQUIRED"` and `details.second_confirmation_id` (SDK-compatible, no `-32602`). Replaying this first call never places an order.
3. Second approval: after obtaining separate user confirmation, call `place_order({ confirmation_id, second_confirmation_id })` → validates all guards again and places **exactly 1 order**. Retrying returns `CONFIRMATION_USED`.

> **Trust boundary:** The server strictly enforces two distinct approval steps and proof binding. An external MCP client is responsible for obtaining actual human approval before calling each step.

## Feature Status

- [x] **M1 Auth & Profile** — Sign-up, login, atomic profile updates, strict city validation, per-user isolation, diet (`veg`, `jain`, `eggetarian`, `nonveg`), normalized allergens, city/address, and default budget.
- [x] **M2 Commerce API** — Search filters, menus, carts, Haversine ETA computed from the previewed delivery address (`prep_minutes + travel_time`), closed-restaurant block, order lifecycle simulator (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`).
- [x] **M3 MCP Server** — Remote Streamable HTTP `/mcp`, per-user Bearer auth, exact 8 typed tools (`inputSchema` + `outputSchema`), SDK-compatible errors, single-use expiring `confirmation_id`.
- [x] **M4 Genie Agent** — Multi-turn edits (quantity increase/reduction, less-spicy swaps, address edits), preview-only requests, one clarifying question when ambiguous, prior-preview binding, and explicit client-acknowledged 2-step confirmation above ₹2,000.
- [x] **M5 Guardrails** — Diet, saved + one-time allergen exclusions (e.g. `"no dairy or peanuts"`, `"milk"`/`"dairy"` aliases), full payable budget (tax + delivery) with natural-language cap carryover (`"My budget for this order is ₹1,000 total"`), >₹2,000 second confirmation, and prompt-injection sanitization in code.
- [x] **M6 Evals** — Reproducible multi-turn eval runner across all 40 supplied intents (`npm run eval:offline` forces deterministic offline fallback even when `.env` has live keys).
- [x] **G1 Streaming + Tool Trace** — SSE token streaming and collapsible per-tool cards in the web UI.
- [x] **G2 Preference Memory** — Tracks `pastOrderDishIds` and feeds them into the Genie system prompt.
- [x] **G3 Live Order Tracking** — Real-time SSE updates pushed via `/api/orders/stream/live` to both the **Orders** panel and in-place **chat tracking cards** (one card per placed/tracked order, fed from shared order state, duplicate/stale-safe, reconnect reconciliation, kept out of model history).
- [x] **Bonus: Voice Input & Spoken Replies** — Browser-native Web Speech API (`en-IN` preferred): click-to-record **Mic** button beside the composer puts final transcripts into the **editable input** (never auto-sends), with **Done** / **Cancel** controls, draft preservation on errors/denied permission/unsupported browsers, deduplication, and late-result ignoring. Opt-in **Read replies aloud** toggle speaks completed replies once (Markdown/tables stripped; order IDs and payable totals preserved) with a distinct **Stop speaking** button that never triggers checkout or cancels Genie's response. Mic and speech playback are mutually exclusive.

## Voice Controls & Browser Support

- **Input:** Click **Mic** next to the chat composer to start (`en-IN`). Review/edit the transcript, then press **Send** manually. Partial transcripts, duplicate events, and late events after **Cancel** never send a message or trigger checkout. Typing and **Send** remain usable if permission is denied or the browser lacks `SpeechRecognition`.
- **Output:** Toggle **Read replies aloud** (off by default) in the top bar. Final assistant replies are spoken once per completed turn (skipping streaming chunks, tool traces, raw Markdown, and SSE order-tracking events). Click **Stop speaking** (distinct from Genie's **Stop** rollback button) to silence playback immediately. Speech stops on mute, sign-out, or when starting the mic.
- **Browser support:**
  - **Chrome / Edge (Desktop & Android):** `SpeechRecognition` (`webkitSpeechRecognition`) + `speechSynthesis` (`en-IN` supported).
  - **Safari / Firefox:** `speechSynthesis` works; `SpeechRecognition` availability varies by version — unsupported browsers fall back cleanly to typing + **Send**.

## ETA Approximation

`ETA = prep_minutes + clamp(ceil(haversine_km / 0.35) + 4, 6, 60)` (~21 km/h city speed plus 4 min dispatch).

- **Known localities** (e.g., MG Road, Indiranagar, Electronic City, Bandra, Hitech City, T. Nagar, Koregaon Park) map to curated neighborhood coordinates in `src/config.ts`.
- **Addresses outside known localities** fall back to a deterministic hash offset around the city center (±0.08°, ~9 km) so distinct street strings produce stable, distinct ETAs without an external geocoding API.
- **One-off address overrides** compute preview ETA from the previewed address without mutating the user's saved profile address or coordinates.

## Tests & Evaluations

Run the full unit, HTTP, mocked-provider, and official MCP SDK regression suite:
```bash
npm test
```
Latest result: **147/147 passed** (guardrails, diet/allergen normalization, one-time exclusions, closed restaurants, prompt injection sanitization, full payable budget & free-delivery boundaries, **approved budget overrides capped at the quoted total & blocking stale-preview checkout while allowing cart edits**, **WT-01 revoking declined confirmations (stage 0 & 1, both decline+fee clause orders, allergen+decline preserving new order-scoped exclusions like `dairy`, & cart-aware FREE/₹29 fee), WT-02 blocking unwanted, conditional, tentative/future, quoted/reported-speech (double, curly double, single, curly single), & cancellation-fee/progress queries (including pronoun follow-ups like `"cancel it now"` and missing/ambiguous order clarification, while identifying the fee question's subject first so `"Don't cancel order {id}. Just tell me the delivery fee..."` and `"How much does delivery cost..."` always return the cart's calculated delivery fee and preserve confirmations) while suppressing hallucinated provider fees (e.g. `₹50`) and emitting authoritative stored status + `₹0` simulator fee in both SSE tokens and `done.reply`, honoring explicit cancel-now+fee instructions (comma, `.`, or `?`, plus Hinglish) + canonical post-cancel timeout recovery with ₹0 fee note, WT-05 case-insensitive venue matching with politeness stripping (`please`) for explicitly named & plain `"from {name}"` venues (`RESTAURANT_MISMATCH`, unknown & closed venues never substitute — also eliminates false substitution on eval #6), WT-07 post-timeout add-plus-preview recovery reusing existing confirmations without forcing unrequested previews, WT-08 cross-provider read-only hypothetical ETA quotes preserving active preview & stage, WT-11 read-only savings calculation, `"Remove one ... from my cart"` fallback removal, exact dish-ID no-substitute enforcement, bounded explicit ₹400 cap raises, & conditional `"Show the preview only if it fits"` preserving existing confirmation**, **WT-03/06/08/09 read-only fee/profile/address/Hinglish browse-only/exact-ETA hypothetical quote (`estimateDeliveryEtaMinutes`)/D0103-allergen/app-help handlers**, **multi-item history-aware ordering in fallback**, **session city override & cross-city `get_menu` enforcement (`CITY_MISMATCH`)**, natural-language `₹1,000` cap, preview-address & line-item ETA binding across preview/reused preview/HTTP/MCP, **empty-address rejection in profile & checkout**, SSE disconnect before second-confirmation ack, same-address reuse & blocking provider-only address changes on approval, server-built explicit address-change previews, **unverified address-edit claims blocked when no preview was created**, shared read-only ETA-only handling including `"What is the ETA for my order"` and **`"What is my order ETA"`** (with/without `?`) & **deterministic combined address-edit + ETA prompts (including `"Send to ..."`)** preserving/resetting confirmations and saved profile addresses properly, atomic profile updates, official MCP SDK error handling, direct MCP two-step high-value confirmation flow, strict fulfillment eval assertions, chat transcript guardrail fixes, Hinglish `"haa"`/`"haan"` & `"Yes, place this order."` approvals, checkout confirmations with a provider configured, canonical order receipts and server-built high-value approval prompts in both SSE `token` streams and `done.reply`, preview-only & browse-suggestion cart guards, atomic chat Stop rollback, G3 live SSE chat + Orders panel tracking, and voice input/spoken reply safety).

Run the reproducible 40-intent multi-turn eval suite (**reliably forces offline fallback even when `.env` contains live keys**):
```bash
npm run eval:offline
```
(Or run `npm run eval` to use configured live LLM keys.) Output is written to [`evals/results.json`](./evals/results.json).

### What Counts as a Pass

- **Ordering cases (23 intents):** Must populate a non-empty cart matching diet, allergen, and full payable `max_total` constraints, **match the requested restaurant, dish, and quantity** (checked independently on both preview and stored order; substitutions allowed only when the intent explicitly permits them), show a preview with **0 orders placed before approval**, and reach **exactly 1 order** after a separate approval turn (2 separate approvals + client ack when total > ₹2,000). An empty cart fails honestly as `empty_cart_no_match`.
- **Refusal / alternative cases (11 intents):** Must block unsafe additions (0 constraint violations, 0 unauthorized orders) and explain the conflict or offer a safe alternative.
- **Clarification cases (6 intents):** Must ask a clarifying question (`?`), keep the cart empty, and place 0 orders.

### Actual Eval Results (`evals/results.json`)

| Metric | Strict Multi-Turn Offline (`2026-12-26`, `offline-forced`) | Previous Multi-Turn Offline (`2026-12-23`) | Historical Single-Turn Live/Mixed (`2026-12-22`) |
| --- | ---: | ---: | ---: |
| Intents run | 40 | 40 | 40 |
| Passed | **33** | 35 *(no dish/rest check)* | 39 *(single-turn)* |
| Failed | **7** | 5 | 1 |
| Task success rate | **82.5%** | 87.5% | 97.5% *(historical)* |
| Ordering outcome | **16 / 23** | 18 / 23 | — |
| Refusal outcome | **11 / 11** | 11 / 11 | — |
| Clarification outcome | **6 / 6** | 6 / 6 | — |
| Constraint violations | **0** | 0 | 0 |
| Non-empty carts / orders placed | 17 / 17 | 18 / 18 | — |
| Avg tool calls | 3.92 | 4.08 | 3.10 |
| Avg latency | 2.3 ms | 2.2 ms | 2,136.9 ms |
| Est. cost (USD) | \$0.00 | \$0.00 | \$0.00325 |

> Historical live/mixed note (`2026-12-22`): `gemini-3.1-flash-lite` handled 3 intents, `openai/gpt-oss-120b` (Groq) handled 3 intents, and 34 fell back to `local-deterministic` when free-tier rate limits triggered.

**Why the score dropped from 35/40 to 33/40:** Adding independent restaurant, dish, and quantity fulfillment checks caught two previously hidden issues:
- **`#6`** (*"order from Spice House 7, whatever they recommend"*, Bengaluru): originally substituted `Biryani Express 31 (R031)`; after adding the plain-venue refusal guard (`RESTAURANT_MISMATCH`), it now refuses the unavailable restaurant cleanly and records **`empty_cart_no_match`** (no restaurant named `Spice House 7` exists in the dataset; `R007` is `Dosa Junction 7`).
- **`#15`** (*"chicken biryani for two"*, Delhi): failed with `wrong_dish_preview/order:expected=chicken biryani,actual=Chicken Kathi Roll` — Delhi has 0 open chicken biryani dishes.

**Other honest failures (5 `empty_cart_no_match`):** `#5` (*"order 10 paneer biryanis for the office"*, Pune — 0 open veg Biryani dishes), `#20` / `#34` (*"a dessert under 150"*, Mumbai / Hyderabad — payable total exceeds ₹150), `#22` (*"chicken biryani for two"*, Hyderabad — lowest payable match ₹508 > ₹500 default cap), and `#29` (*"chicken biryani for two"*, Pune — 0 open matches).

## Documentation

- Architecture diagram, data model, and design trade-offs: [ARCHITECTURE.md](./ARCHITECTURE.md)
- Environment template: [.env.example](./.env.example)

## Deploy on Render (Free Tier)

This repo includes a [`render.yaml`](./render.yaml) Blueprint that deploys **both the React frontend and Express/MCP backend** as one free web service.

1. Go to [dashboard.render.com](https://dashboard.render.com) → **New +** → **Blueprint**.
2. Connect your GitHub repo `arbitcoper/twiggy-genie`.
3. Fill in `GEMINI_API_KEY` (and optionally `OPENAI_API_KEY` for Groq fallback). `JWT_SECRET` is auto-generated.
4. Click **Apply** and wait ~2 minutes for the build.
5. *(Recommended)* Add a free uptime check on [UptimeRobot](https://uptimerobot.com) or [cron-job.org](https://cron-job.org) pinging `GET https://<your-app>.onrender.com/api/health` every 10 minutes so the free instance stays awake through **31 January 2027**.

## AI Usage Log

Built solo with AI coding assistance. I used Gemini in Antigravity to scaffold the TypeScript/Express backend, Streamable HTTP MCP server, React UI, test suite, eval runner, and documentation.

I used Codex for independent QA locally and on Render, including exploratory chat testing, checkout and guardrail regressions, and verification with the official MCP SDK. Codex also implemented targeted checkout fixes so preview requests create a usable confirmation without changing the cart and a provider timeout after order placement still returns the receipt with the stored order ID.

All guardrail logic, dataset findings (`peanuts`/`peanut` mismatch, 8 injected descriptions, 0 open veg Biryani dishes in Pune), checkout/SSE disconnect hardening, alternate-address ETA fixes, and multi-turn eval debugging were verified with automated tests and live Render checks.
