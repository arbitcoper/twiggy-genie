import crypto from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { TurnAbortedError, type ChatMessage, type GenieAgent } from "../agent/genie.js";
import type { DataStore } from "../db/store.js";
import type { CommerceService, UserTurnSnapshot } from "../services/commerce.js";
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
  turnId: z.string().min(1).max(80).optional(),
});

const stopSchema = z.object({
  turnId: z.string().min(1).max(80).optional(),
});

interface ActiveTurn {
  turnId: string;
  controller: AbortController;
  snapshot: UserTurnSnapshot;
  stopped: boolean;
  completed: boolean;
  rolledBack: boolean;
  committedOrderIds: string[];
}

export function createChatRouter(
  db: DataStore,
  agent: GenieAgent,
  commerce: CommerceService
): Router {
  const router = Router();
  const auth = requireAuth(db);
  const activeTurns = new Map<string, ActiveTurn>();
  const lastCompletedTurns = new Map<string, { turnId: string; at: number }>();

  router.post("/stop", auth, (req: AuthenticatedRequest, res) => {
    const parsed = stopSchema.safeParse(req.body ?? {});
    const requestedTurnId = parsed.success ? parsed.data.turnId : undefined;
    const user = req.user!;
    const turn = activeTurns.get(user.id);

    if (!turn || (requestedTurnId && turn.turnId !== requestedTurnId)) {
      const lastCompleted = lastCompletedTurns.get(user.id);
      const alreadyCompleted =
        Boolean(requestedTurnId && lastCompleted?.turnId === requestedTurnId);
      res.json({
        ok: true,
        stopped: false,
        alreadyCompleted,
        rolledBack: false,
        committedOrderIds: [],
        cart: commerce.viewCart(user).cart,
        orders: commerce.listOrders(user).orders,
      });
      return;
    }

    if (turn.completed) {
      res.json({
        ok: true,
        stopped: false,
        alreadyCompleted: true,
        rolledBack: false,
        committedOrderIds: [],
        cart: commerce.viewCart(user).cart,
        orders: commerce.listOrders(user).orders,
      });
      return;
    }

    if (!turn.stopped) {
      turn.stopped = true;
      turn.controller.abort();
      const result = commerce.restoreUserTurnState(user, turn.snapshot);
      turn.rolledBack = result.rolledBack;
      turn.committedOrderIds = result.committedOrderIds;
    }

    res.json({
      ok: true,
      stopped: true,
      alreadyStopped: turn.stopped,
      rolledBack: turn.rolledBack,
      committedOrderIds: turn.committedOrderIds,
      cart: commerce.viewCart(user).cart,
      orders: commerce.listOrders(user).orders,
    });
  });

  router.post("/", auth, async (req: AuthenticatedRequest, res) => {
    const parsed = chatSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid chat payload.", details: parsed.error.flatten() });
      return;
    }

    const user = req.user!;
    const messages = parsed.data.messages as ChatMessage[];
    const turnId = parsed.data.turnId ?? `turn_${crypto.randomBytes(6).toString("hex")}`;

    if (!parsed.data.stream) {
      const result = await agent.run(user, messages);
      res.json({
        ...result,
        turnId,
        cart: commerce.viewCart(user).cart,
      });
      return;
    }

    // G1: SSE streaming replies with live readable tool-call trace
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const turn: ActiveTurn = {
      turnId,
      controller: new AbortController(),
      snapshot: commerce.snapshotUserTurnState(user),
      stopped: false,
      completed: false,
      rolledBack: false,
      committedOrderIds: [],
    };
    activeTurns.set(user.id, turn);

    let clientDisconnected = false;
    res.on("close", () => {
      if (!res.writableEnded) clientDisconnected = true;
    });

    const send = (event: string, data: unknown) => {
      if (clientDisconnected || res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    send("start", { turnId });

    try {
      const result = await agent.run(user, messages, {
        signal: turn.controller.signal,
        onTool: (trace) => {
          if (turn.stopped || turn.controller.signal.aborted) return;
          send("tool", trace);
        },
        onToken: (chunk) => {
          if (turn.stopped || turn.controller.signal.aborted) return;
          send("token", { text: chunk });
        },
      });
      if (turn.stopped || turn.controller.signal.aborted) {
        if (!turn.rolledBack) {
          const rollback = commerce.restoreUserTurnState(user, turn.snapshot);
          turn.rolledBack = rollback.rolledBack;
          turn.committedOrderIds = rollback.committedOrderIds;
        }
        send("stopped", {
          turnId,
          rolledBack: turn.rolledBack,
          committedOrderIds: turn.committedOrderIds,
          cart: commerce.viewCart(user).cart,
          orders: commerce.listOrders(user).orders,
        });
        return;
      }
      turn.completed = true;
      lastCompletedTurns.set(user.id, { turnId, at: Date.now() });
      if (!clientDisconnected) {
        send("done", {
          ...result,
          turnId,
          cart: commerce.viewCart(user).cart,
        });
      }
    } catch (err) {
      if (err instanceof TurnAbortedError || turn.stopped || turn.controller.signal.aborted) {
        if (!turn.rolledBack) {
          const rollback = commerce.restoreUserTurnState(user, turn.snapshot);
          turn.rolledBack = rollback.rolledBack;
          turn.committedOrderIds = rollback.committedOrderIds;
        }
        send("stopped", {
          turnId,
          rolledBack: turn.rolledBack,
          committedOrderIds: turn.committedOrderIds,
          cart: commerce.viewCart(user).cart,
          orders: commerce.listOrders(user).orders,
        });
        return;
      }
      if (!clientDisconnected) {
        send("error", { error: err instanceof Error ? err.message : "Agent error" });
      }
    } finally {
      if (activeTurns.get(user.id)?.turnId === turnId) {
        activeTurns.delete(user.id);
      }
      if (!res.writableEnded) res.end();
    }
  });

  return router;
}
