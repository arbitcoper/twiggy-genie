import crypto from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { getCityInfo, isSupportedCity, SUPPORTED_CITIES } from "../config.js";
import type { DataStore } from "../db/store.js";
import { normalizeAllergens } from "../lib/allergens.js";
import { createAccessToken } from "../lib/auth.js";
import { normalizeDiet } from "../lib/diet.js";
import type { UserProfile } from "../types.js";

const evalTokenSchema = z.object({
  diet: z.string().min(1),
  allergens: z.array(z.string()).default([]),
  city: z.string().min(1),
  budget: z.number().positive().default(500),
});

export function createEvalRouter(db: DataStore): Router {
  const router = Router();

  // Exact judge interface: POST /api/eval/token
  router.post("/token", (req, res) => {
    const parsed = evalTokenSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid eval token payload. Expected { diet, allergens, city, budget }.",
        details: parsed.error.flatten(),
      });
      return;
    }

    let diet: UserProfile["diet"];
    try {
      diet = normalizeDiet(parsed.data.diet);
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : "Invalid diet value.",
      });
      return;
    }

    if (!isSupportedCity(parsed.data.city)) {
      res.status(400).json({
        error: `Unsupported city "${parsed.data.city}". Supported cities: ${SUPPORTED_CITIES.join(", ")}.`,
      });
      return;
    }

    const cityInfo = getCityInfo(parsed.data.city);
    const id = `usr_eval_${crypto.randomBytes(8).toString("hex")}`;
    const user: UserProfile = {
      id,
      email: `${id}@eval.twiggy.local`,
      name: `Eval User (${cityInfo.name})`,
      passwordHash: "",
      diet,
      allergens: normalizeAllergens(parsed.data.allergens),
      city: cityInfo.name,
      address: cityInfo.defaultAddress,
      lat: cityInfo.lat,
      lng: cityInfo.lng,
      budget: parsed.data.budget,
      isEvalUser: true,
      pastOrderDishIds: [],
      createdAt: new Date().toISOString(),
    };

    db.users.set(user.id, user);
    const token = createAccessToken(user.id, { isEval: true, expiresInSec: 60 * 60 * 24 });

    res.status(200).json({ token });
  });

  return router;
}
