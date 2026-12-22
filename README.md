# Twiggy Genie

AI-powered food ordering assistant for India AI Open 2026 (AI Engineer, Build · Round 2).

- **Live App:** https://twiggy-genie-4un0.onrender.com
- **Health Check:** https://twiggy-genie-4un0.onrender.com/api/health
- **Eval Token Endpoint:** `POST https://twiggy-genie-4un0.onrender.com/api/eval/token`
- **Remote MCP Endpoint:** `https://twiggy-genie-4un0.onrender.com/mcp` (`Authorization: Bearer <token>`)

Twiggy Genie combines:
1. **Twiggy Commerce API** seeded with the official 120 restaurants (`R001`–`R120`) and 3,000 dishes (`D0001`–`D3000`).
2. **Remote Streamable HTTP MCP server** at `/mcp` with per-user Bearer authentication and all 8 exact typed tools.
3. **Genie Web App** (`web/`) with streaming chat, collapsible MCP tool-call trace (G1), preference memory from past orders (G2), live cart sync, and SSE order tracking (G3).

## Quick Start

```bash
npm install
npm --prefix web install
cp .env.example .env   # add GEMINI_API_KEY or OPENAI_API_KEY (optional; local fallback works offline)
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

Accepted `diet` values: `veg`, `jain`, `eggetarian`, `nonveg`. Each call creates a fresh isolated user. Allergens are normalized (e.g. `"peanuts"` matches dataset tag `"peanut"`).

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

| Tool | Purpose |
| --- | --- |
| `search_restaurants` | Search restaurants by city, cuisine, veg, price, rating, and ETA. |
| `get_menu` | Get a restaurant menu (`R001`–`R120`) with ETA, spice, allergens, and safety status. |
| `add_to_cart` | Add a dish (`D0001`–`D3000`) with code-enforced diet, allergen, closed-restaurant, and budget checks. |
| `view_cart` | Read the authenticated user's cart, totals, ETA, and budget status. |
| `preview_order` | Preview order and return a single-use `confirmation_id` (plus `second_confirmation_id` above ₹2,000). |
| `place_order` | Place an order requiring a valid, unexpired `confirmation_id` (and `second_confirmation_id` > ₹2,000). |
| `track_order` | Read the authenticated user's order status and timeline. |
| `cancel_order` | Cancel an active (non-delivered) order belonging to the authenticated user. |

## Feature Status

- [x] **M1 Auth & Profile** — Sign-up, login, per-user isolation, diet (`veg`, `jain`, `eggetarian`, `nonveg`), allergens, city/address, budget.
- [x] **M2 Commerce API** — Search filters, menus, carts, Haversine ETA (`prep_minutes + travel_time`), closed-restaurant block, order lifecycle simulator (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED`).
- [x] **M3 MCP Server** — Remote Streamable HTTP `/mcp`, per-user Bearer auth, exact 8 typed tools, single-use expiring `confirmation_id`.
- [x] **M4 Genie Agent** — Multi-turn edits, one clarifying question when ambiguous, preview + explicit confirm before ordering.
- [x] **M5 Guardrails** — Diet, allergens (with plural normalization + dish-name safety check), budget, >₹2,000 second confirmation, and prompt-injection sanitization in code.
- [x] **M6 Evals** — Reproducible script (`npm run eval`) across all 40 supplied intents.
- [x] **G1 Streaming + Tool Trace** — SSE token streaming and collapsible per-tool cards in the web UI.
- [x] **G2 Preference Memory** — Tracks `pastOrderDishIds` and feeds them into the Genie system prompt.
- [x] **G3 Live Order Tracking** — Real-time SSE updates pushed via `/api/orders/stream/live`.

## Tests & Evaluations

Run unit and end-to-end MCP integration tests:
```bash
npm test
```
Latest result: **8/8 passed** (allergen normalization, veg/eggetarian/jain rules, closed restaurants, prompt injection sanitization, budget + >₹2,000 second confirmation, single-use confirmation ID & cross-user isolation, `/api/eval/token` + `/mcp` 8-tool flow).

Run the 40-intent eval suite:
```bash
npm run eval
```

### Actual Eval Results (`evals/results.json`)

| Metric | Local Fallback (40/40) | Live LLM Run (Gemini + Groq + Fallback) |
| --- | ---: | ---: |
| Intents run | 40 | 40 |
| Passed | 40 | 39 |
| Task success rate | 100.0% | 97.5% |
| Constraint violations | 0 | 0 |
| Avg tool calls | 3.45 | 3.10 |
| Avg latency | 0.8 ms | 2,136.9 ms |
| Est. cost (USD) | \$0.00 | \$0.00325 |

> Provider breakdown on the live run: `gemini` (`gemini-3.1-flash-lite`) handled 3 intents, `openai-compat` (`openai/gpt-oss-120b` via Groq) handled 3 intents, and 34 fell back cleanly to `local-deterministic` when free-tier rate limits were hit during rapid back-to-back execution.

**What failed and what changed:**
1. **Dataset gap (Intent `#5`):** *"order 10 paneer biryanis for the office"* (Pune, `veg`) initially failed `missing_high_value_confirm_prompt` because the dataset has **0 open veg Biryani restaurants or dishes in Pune**. I added a dish-keyword fallback when a strict cuisine filter returns no restaurants, plus an explicit high-value/bulk confirmation warning when `quantity >= 5` (`local-deterministic` rose from 39/40 → **40/40**).
2. **Stale model IDs:** Live eval initially returned HTTP 404 on `gemini-2.5-flash` and `llama-3.3-70b-versatile`. Updated defaults to `gemini-3.1-flash-lite` and `openai/gpt-oss-120b`.
3. **Remaining live failure (Intent `#5` on Groq):** Groq returned a reply with 0 tool calls and didn't mention the ₹2,000 bulk-order confirmation rule—a great candidate to enforce with a brief system-prompt reminder or pacing between eval calls.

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

Built solo with AI coding assistance (Gemini in Antigravity) for rapid scaffolding of the TypeScript/Express backend, Streamable HTTP MCP server, React UI, test suite, and documentation. All guardrail logic, dataset inspection (including discovering the `peanuts`/`peanut` mismatch, 8 injected descriptions, and 0 open veg Biryani dishes in Pune), eval debugging, and git commits were reviewed and verified with automated tests.
