import cors from "cors";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { GenieAgent } from "./agent/genie.js";
import { CONFIG, WEB_DIST_DIR } from "./config.js";
import { store } from "./db/store.js";
import { OrderSimulator } from "./lib/order-simulator.js";
import { createMcpExpressHandler } from "./mcp/server.js";
import { createAuthRouter } from "./routes/auth.js";
import { createChatRouter } from "./routes/chat.js";
import { createCommerceRouter } from "./routes/commerce.js";
import { createEvalRouter } from "./routes/eval.js";
import { CommerceService } from "./services/commerce.js";

export function createApp() {
  const simulator = new OrderSimulator(store);
  const commerce = new CommerceService(store, simulator);
  const agent = new GenieAgent(store, commerce);

  const app = express();
  app.use(cors());
  app.use(express.json({ limit: "2mb" }));

  // Health & metadata
  app.get("/api/health", (_req, res) => {
    res.json({
      status: "ok",
      service: "twiggy-genie",
      restaurants: store.restaurants.size,
      dishes: store.dishes.size,
      llmProvider: CONFIG.geminiApiKey
        ? `gemini (${CONFIG.geminiModel})`
        : CONFIG.openaiApiKey
          ? `openai-compat (${CONFIG.openaiModel})`
          : "local-deterministic",
    });
  });

  // Exact judge eval token endpoint
  app.use("/api/eval", createEvalRouter(store));

  // Auth & profile API
  app.use("/api/auth", createAuthRouter(store));

  // Commerce API + live SSE order updates
  app.use("/api", createCommerceRouter(store, commerce, simulator));

  // Streaming Genie chat API (G1)
  app.use("/api/chat", createChatRouter(store, agent, commerce));

  // Remote Streamable HTTP MCP endpoint at /mcp
  const mcpHandler = createMcpExpressHandler(store, commerce);
  app.post("/mcp", mcpHandler);
  app.get("/mcp", mcpHandler);
  app.delete("/mcp", mcpHandler);

  // Serve built React frontend if present
  if (fs.existsSync(WEB_DIST_DIR)) {
    app.use(express.static(WEB_DIST_DIR));
    app.get("*", (req, res, next) => {
      if (req.path.startsWith("/api/") || req.path === "/mcp") {
        next();
        return;
      }
      res.sendFile(path.join(WEB_DIST_DIR, "index.html"));
    });
  } else {
    app.get("/", (_req, res) => {
      res.json({
        name: "Twiggy Genie API & MCP Server",
        endpoints: {
          health: "/api/health",
          evalToken: "POST /api/eval/token",
          mcp: "/mcp (Authorization: Bearer <token>)",
          chat: "POST /api/chat",
        },
      });
    });
  }

  return { app, simulator, commerce, agent };
}

const isDirectRun = process.argv[1]?.endsWith("server.js") || process.argv[1]?.endsWith("server.ts");
if (isDirectRun) {
  const { app } = createApp();
  app.listen(CONFIG.port, () => {
    console.log(`Twiggy Genie listening on http://localhost:${CONFIG.port}`);
    console.log(`MCP endpoint ready at http://localhost:${CONFIG.port}/mcp`);
  });
}
