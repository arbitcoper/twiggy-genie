import { Router } from "express";
import { z } from "zod";
import type { ChatMessage, GenieAgent } from "../agent/genie.js";
import type { DataStore } from "../db/store.js";
import type { CommerceService } from "../services/commerce.js";
import { requireAuth, type AuthenticatedRequest } from "./auth.js";

const chatSchema = z.object({
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().min(1),
      })
    )
    .min(1),
  stream: z.boolean().optional().default(true),
});

export function createChatRouter(
  db: DataStore,
  agent: GenieAgent,
  commerce: CommerceService
): Router {
  const router = Router();
  const auth = requireAuth(db);

  router.post("/", auth, async (req: AuthenticatedRequest, res) => {
    const parsed = chatSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid chat payload.", details: parsed.error.flatten() });
      return;
    }

    const user = req.user!;
    const messages = parsed.data.messages as ChatMessage[];

    if (!parsed.data.stream) {
      const result = await agent.run(user, messages);
      res.json({
        ...result,
        cart: commerce.viewCart(user).cart,
      });
      return;
    }

    // G1: SSE streaming replies with live readable tool-call trace
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    let clientDisconnected = false;
    req.on("close", () => {
      if (!res.writableEnded) clientDisconnected = true;
    });

    const send = (event: string, data: unknown) => {
      if (clientDisconnected || res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      const result = await agent.run(user, messages, {
        onTool: (trace) => send("tool", trace),
        onToken: (chunk) => send("token", { text: chunk }),
      });
      if (!clientDisconnected) {
        send("done", {
          ...result,
          cart: commerce.viewCart(user).cart,
        });
      }
    } catch (err) {
      if (!clientDisconnected) {
        send("error", { error: err instanceof Error ? err.message : "Agent error" });
      }
    } finally {
      if (!res.writableEnded) res.end();
    }
  });

  return router;
}
