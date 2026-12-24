import { Router } from "express";
import type { DataStore } from "../db/store.js";
import { verifyAccessToken } from "../lib/auth.js";
import type { OrderSimulator } from "../lib/order-simulator.js";
import { CommerceError, type CommerceService } from "../services/commerce.js";
import type { Order } from "../types.js";
import { requireAuth, type AuthenticatedRequest } from "./auth.js";

function handleError(err: unknown, res: import("express").Response) {
  if (err instanceof CommerceError) {
    res.status(err.statusCode).json({ error: err.message, code: err.code, details: err.details ?? null });
    return;
  }
  res.status(500).json({ error: err instanceof Error ? err.message : "Internal server error" });
}

export function createCommerceRouter(
  db: DataStore,
  commerce: CommerceService,
  simulator: OrderSimulator
): Router {
  const router = Router();
  const auth = requireAuth(db);

  router.get("/restaurants", auth, (req: AuthenticatedRequest, res) => {
    try {
      const result = commerce.searchRestaurants(req.user!, {
        query: typeof req.query.query === "string" ? req.query.query : undefined,
        city: typeof req.query.city === "string" ? req.query.city : undefined,
        cuisine: typeof req.query.cuisine === "string" ? req.query.cuisine : undefined,
        veg: req.query.veg === "true" ? true : undefined,
        max_price: req.query.max_price ? Number(req.query.max_price) : undefined,
        min_rating: req.query.min_rating ? Number(req.query.min_rating) : undefined,
        max_eta_minutes: req.query.max_eta_minutes ? Number(req.query.max_eta_minutes) : undefined,
        include_closed: req.query.include_closed === "true",
        limit: req.query.limit ? Number(req.query.limit) : undefined,
      });
      res.json(result);
    } catch (err) {
      handleError(err, res);
    }
  });

  router.get("/restaurants/:id/menu", auth, (req: AuthenticatedRequest, res) => {
    try {
      const result = commerce.getMenu(req.user!, String(req.params.id), {
        query: typeof req.query.query === "string" ? req.query.query : undefined,
        veg: req.query.veg === "true" ? true : undefined,
        jain_only: req.query.jain_only === "true" ? true : undefined,
        min_spice: req.query.min_spice ? Number(req.query.min_spice) : undefined,
        max_spice: req.query.max_spice ? Number(req.query.max_spice) : undefined,
        max_price: req.query.max_price ? Number(req.query.max_price) : undefined,
        max_eta_minutes: req.query.max_eta_minutes ? Number(req.query.max_eta_minutes) : undefined,
        safe_only: req.query.safe_only === "true" ? true : undefined,
      });
      res.json(result);
    } catch (err) {
      handleError(err, res);
    }
  });

  router.get("/cart", auth, (req: AuthenticatedRequest, res) => {
    try {
      res.json(commerce.viewCart(req.user!));
    } catch (err) {
      handleError(err, res);
    }
  });

  router.post("/cart/items", auth, (req: AuthenticatedRequest, res) => {
    try {
      const { dish_id, quantity, replace_cart, allow_over_budget } = req.body ?? {};
      res.json(
        commerce.addToCart(req.user!, {
          dish_id: String(dish_id ?? ""),
          quantity: quantity !== undefined ? Number(quantity) : 1,
          replace_cart: Boolean(replace_cart),
          allow_over_budget: Boolean(allow_over_budget),
        })
      );
    } catch (err) {
      handleError(err, res);
    }
  });

  router.patch("/cart/items/:dishId", auth, (req: AuthenticatedRequest, res) => {
    try {
      res.json(
        commerce.updateCartItemQuantity(
          req.user!,
          String(req.params.dishId),
          Number(req.body?.quantity ?? 0),
          { allow_over_budget: Boolean(req.body?.allow_over_budget) }
        )
      );
    } catch (err) {
      handleError(err, res);
    }
  });

  router.delete("/cart", auth, (req: AuthenticatedRequest, res) => {
    try {
      res.json(commerce.clearCart(req.user!));
    } catch (err) {
      handleError(err, res);
    }
  });

  router.post("/orders/preview", auth, (req: AuthenticatedRequest, res) => {
    try {
      const preview = commerce.previewOrder(req.user!, req.body?.delivery_address);
      const record = db.confirmations.get(preview.confirmation_id);
      if (record) {
        record.presented = true;
      }
      res.json(preview);
    } catch (err) {
      handleError(err, res);
    }
  });

  router.post("/orders/confirmations/:confirmationId/ack", auth, (req: AuthenticatedRequest, res) => {
    try {
      const stage = req.body?.approval_stage !== undefined ? Number(req.body.approval_stage) : 1;
      res.json(commerce.ackSecondConfirmation(req.user!, String(req.params.confirmationId), stage));
    } catch (err) {
      handleError(err, res);
    }
  });

  router.post("/orders", auth, (req: AuthenticatedRequest, res) => {
    try {
      const { confirmation_id, second_confirmation_id, delivery_address } = req.body ?? {};
      res.status(201).json(
        commerce.placeOrder(req.user!, {
          confirmation_id: String(confirmation_id ?? ""),
          second_confirmation_id: second_confirmation_id ? String(second_confirmation_id) : undefined,
          delivery_address: delivery_address ? String(delivery_address) : undefined,
        })
      );
    } catch (err) {
      handleError(err, res);
    }
  });

  router.get("/orders", auth, (req: AuthenticatedRequest, res) => {
    try {
      res.json(commerce.listOrders(req.user!));
    } catch (err) {
      handleError(err, res);
    }
  });

  router.get("/orders/:id", auth, (req: AuthenticatedRequest, res) => {
    try {
      res.json(commerce.trackOrder(req.user!, String(req.params.id)));
    } catch (err) {
      handleError(err, res);
    }
  });

  router.post("/orders/:id/cancel", auth, (req: AuthenticatedRequest, res) => {
    try {
      res.json(commerce.cancelOrder(req.user!, String(req.params.id), req.body?.reason));
    } catch (err) {
      handleError(err, res);
    }
  });

  // G3: Live order tracking over SSE (supports ?token=... for EventSource compatibility)
  router.get("/orders/stream/live", (req, res) => {
    const authHeader = req.headers.authorization;
    const rawToken =
      typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader.slice(7).trim()
        : typeof req.query.token === "string"
          ? req.query.token
          : null;

    const payload = rawToken ? verifyAccessToken(rawToken) : null;
    if (!payload) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();

    const onUpdate = (order: Order) => {
      if (order.userId !== payload.sub) return;
      res.write(`event: order\ndata: ${JSON.stringify(order)}\n\n`);
    };

    simulator.on("order:update", onUpdate);
    const keepAlive = setInterval(() => {
      res.write(": ping\n\n");
    }, 20_000);

    res.on("close", () => {
      clearInterval(keepAlive);
      simulator.off("order:update", onUpdate);
    });
  });

  return router;
}
