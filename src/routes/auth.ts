import crypto from "node:crypto";
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { getCityInfo, isSupportedCity, resolveAddressCoordinates, SUPPORTED_CITIES } from "../config.js";
import type { DataStore } from "../db/store.js";
import { normalizeAllergens } from "../lib/allergens.js";
import {
  createAccessToken,
  extractBearerToken,
  hashPassword,
  verifyAccessToken,
  verifyPassword,
} from "../lib/auth.js";
import { normalizeDiet } from "../lib/diet.js";
import type { PublicUserProfile, UserProfile } from "../types.js";

export interface AuthenticatedRequest extends Request {
  user?: UserProfile;
}

export function toPublicUser(user: UserProfile): PublicUserProfile {
  const { passwordHash: _passwordHash, ...rest } = user;
  return rest;
}

export function requireAuth(db: DataStore) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      res.status(401).json({ error: "Missing Authorization: Bearer <token> header." });
      return;
    }
    const payload = verifyAccessToken(token);
    if (!payload) {
      res.status(401).json({ error: "Invalid or expired token." });
      return;
    }
    const user = db.users.get(payload.sub);
    if (!user) {
      res.status(401).json({ error: "User not found." });
      return;
    }
    req.user = user;
    next();
  };
}

const signupSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  name: z.string().min(1).max(80),
  diet: z.string().default("veg"),
  allergens: z.array(z.string()).default([]),
  city: z.string().default("Bengaluru"),
  address: z.string().optional(),
  budget: z.number().positive().default(500),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const updateProfileSchema = z.object({
  name: z.string().min(1).max(80).optional(),
  diet: z.string().optional(),
  allergens: z.array(z.string()).optional(),
  city: z.string().optional(),
  address: z.string().optional(),
  budget: z.number().positive().optional(),
});

export function createAuthRouter(db: DataStore): Router {
  const router = Router();

  router.post("/signup", (req, res) => {
    const parsed = signupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid signup payload.", details: parsed.error.flatten() });
      return;
    }

    const email = parsed.data.email.trim().toLowerCase();
    if (db.getUserByEmail(email)) {
      res.status(409).json({ error: "An account with this email already exists." });
      return;
    }

    let diet: UserProfile["diet"];
    try {
      diet = normalizeDiet(parsed.data.diet);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Invalid diet." });
      return;
    }

    if (!isSupportedCity(parsed.data.city)) {
      res.status(400).json({
        error: `Unsupported city "${parsed.data.city}". Supported cities: ${SUPPORTED_CITIES.join(", ")}.`,
      });
      return;
    }

    const cityInfo = getCityInfo(parsed.data.city);
    const resolvedAddr = parsed.data.address?.trim() || cityInfo.defaultAddress;
    const coords = resolveAddressCoordinates(cityInfo.name, resolvedAddr);
    const user: UserProfile = {
      id: `usr_${crypto.randomBytes(8).toString("hex")}`,
      email,
      name: parsed.data.name.trim(),
      passwordHash: hashPassword(parsed.data.password),
      diet,
      allergens: normalizeAllergens(parsed.data.allergens),
      city: cityInfo.name,
      address: resolvedAddr,
      lat: coords.lat,
      lng: coords.lng,
      budget: parsed.data.budget,
      pastOrderDishIds: [],
      createdAt: new Date().toISOString(),
    };

    db.createUser(user);
    const token = createAccessToken(user.id);
    res.status(201).json({ token, user: toPublicUser(user) });
  });

  router.post("/login", (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid login payload." });
      return;
    }

    const user = db.getUserByEmail(parsed.data.email);
    if (!user || !user.passwordHash || !verifyPassword(parsed.data.password, user.passwordHash)) {
      res.status(401).json({ error: "Invalid email or password." });
      return;
    }

    const token = createAccessToken(user.id);
    res.status(200).json({ token, user: toPublicUser(user) });
  });

  router.get("/me", requireAuth(db), (req: AuthenticatedRequest, res) => {
    res.json({ user: toPublicUser(req.user!) });
  });

  router.put("/profile", requireAuth(db), (req: AuthenticatedRequest, res) => {
    const parsed = updateProfileSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid profile update.", details: parsed.error.flatten() });
      return;
    }

    const user = req.user!;
    // Validate ALL fields into temporary variables BEFORE mutating user (atomic update)
    const nextName = parsed.data.name ? parsed.data.name.trim() : user.name;
    let nextDiet: UserProfile["diet"] = user.diet;
    if (parsed.data.diet !== undefined) {
      try {
        nextDiet = normalizeDiet(parsed.data.diet);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Invalid diet." });
        return;
      }
    }

    const nextAllergens =
      parsed.data.allergens !== undefined ? normalizeAllergens(parsed.data.allergens) : user.allergens;

    let nextCity = user.city;
    let nextLat = user.lat;
    let nextLng = user.lng;
    let nextAddress = user.address;
    if (parsed.data.city !== undefined) {
      if (!isSupportedCity(parsed.data.city)) {
        res.status(400).json({
          error: `Unsupported city "${parsed.data.city}". Supported cities: ${SUPPORTED_CITIES.join(", ")}.`,
        });
        return;
      }
      const cityInfo = getCityInfo(parsed.data.city);
      nextCity = cityInfo.name;
      nextLat = cityInfo.lat;
      nextLng = cityInfo.lng;
      if (parsed.data.address === undefined) {
        nextAddress = cityInfo.defaultAddress;
      }
    }
    if (parsed.data.address !== undefined) {
      const trimmedAddress = parsed.data.address.trim();
      if (!trimmedAddress) {
        res.status(400).json({ error: "Delivery address cannot be empty." });
        return;
      }
      nextAddress = trimmedAddress;
      const coords = resolveAddressCoordinates(nextCity, nextAddress);
      nextLat = coords.lat;
      nextLng = coords.lng;
    }

    const nextBudget = parsed.data.budget !== undefined ? parsed.data.budget : user.budget;

    // Commit validated changes atomically
    user.name = nextName;
    user.diet = nextDiet;
    user.allergens = nextAllergens;
    user.city = nextCity;
    user.lat = nextLat;
    user.lng = nextLng;
    user.address = nextAddress;
    user.budget = nextBudget;

    // Invalidate existing pending confirmations when diet, allergens, budget, city, or address changes
    if (
      parsed.data.diet !== undefined ||
      parsed.data.allergens !== undefined ||
      parsed.data.budget !== undefined ||
      parsed.data.city !== undefined ||
      parsed.data.address !== undefined
    ) {
      for (const conf of db.confirmations.values()) {
        if (conf.userId === user.id && !conf.used) {
          conf.used = true;
        }
      }
    }

    db.persist();
    res.json({ user: toPublicUser(user) });
  });

  return router;
}
