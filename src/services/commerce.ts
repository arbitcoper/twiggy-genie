import crypto from "node:crypto";
import {
  CITY_DEFAULTS,
  CONFIG,
  isSupportedCity,
  resolveAddressCoordinates,
  SUPPORTED_CITIES,
} from "../config.js";
import type { DataStore } from "../db/store.js";
import { findAllergenConflicts } from "../lib/allergens.js";
import { isDishAllowedForDiet } from "../lib/diet.js";
import { estimateDeliveryEtaMinutes, normalizeAddressForCompare } from "../lib/geo.js";
import {
  checkCartBudget,
  checkDishForUser,
  checkRestaurantOpen,
  computePayableTotal,
  requiresSecondConfirmation,
  sanitizeUntrustedText,
} from "../lib/guardrails.js";
import type { OrderSimulator } from "../lib/order-simulator.js";
import type { Cart, Dish, Order, OrderConfirmation, Restaurant, UserProfile } from "../types.js";

export interface SearchRestaurantsInput {
  query?: string;
  city?: string;
  cuisine?: string;
  veg?: boolean;
  max_price?: number;
  min_rating?: number;
  max_eta_minutes?: number;
  include_closed?: boolean;
  limit?: number;
}

export class CommerceError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 400,
    public readonly code = "BAD_REQUEST",
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "CommerceError";
  }
}

export interface UserTurnSnapshot {
  userId: string;
  budget: number;
  cart: import("../types.js").Cart;
  confirmations: Array<[string, import("../types.js").OrderConfirmation]>;
  sessionConstraints: {
    exclusions: string[];
    maxTotal: number | null;
    allowOverBudget: boolean;
    approvedBudgetOverride: number | null;
    activeCity: string | null;
  } | null;
  existingOrderIds: Set<string>;
}

export class CommerceService {
  private readonly sessionConstraints = new Map<
    string,
    {
      exclusions: Set<string>;
      maxTotal: number | null;
      allowOverBudget: boolean;
      approvedBudgetOverride: number | null;
      activeCity: string | null;
    }
  >();

  constructor(
    private readonly db: DataStore,
    private readonly simulator: OrderSimulator
  ) {}

  public getSessionConstraints(userId: string): {
    exclusions: string[];
    maxTotal: number | null;
    allowOverBudget: boolean;
    approvedBudgetOverride: number | null;
    activeCity: string | null;
  } {
    const entry = this.sessionConstraints.get(userId);
    return {
      exclusions: entry ? [...entry.exclusions] : [],
      maxTotal: entry?.maxTotal ?? null,
      allowOverBudget: entry?.allowOverBudget ?? false,
      approvedBudgetOverride: entry?.approvedBudgetOverride ?? null,
      activeCity: entry?.activeCity ?? null,
    };
  }

  public getEffectiveCity(user: UserProfile): string {
    return this.sessionConstraints.get(user.id)?.activeCity ?? user.city;
  }

  public setSessionActiveCity(userId: string, city: string | null): string | null {
    let entry = this.sessionConstraints.get(userId);
    if (!entry) {
      entry = {
        exclusions: new Set<string>(),
        maxTotal: null,
        allowOverBudget: false,
        approvedBudgetOverride: null,
        activeCity: null,
      };
      this.sessionConstraints.set(userId, entry);
    }
    if (city === null || !city.trim()) {
      entry.activeCity = null;
      return null;
    }
    if (!isSupportedCity(city)) {
      throw new CommerceError(
        `"${city.trim()}" is not a supported city yet. Supported cities: ${SUPPORTED_CITIES.join(", ")}.`,
        400,
        "UNSUPPORTED_CITY"
      );
    }
    const canonical = CITY_DEFAULTS[city.trim().toLowerCase()].name;
    entry.activeCity = canonical;
    return canonical;
  }

  public addSessionExclusions(userId: string, allergens: string[]): string[] {
    if (allergens.length === 0) return this.getSessionConstraints(userId).exclusions;
    let entry = this.sessionConstraints.get(userId);
    if (!entry) {
      entry = { exclusions: new Set<string>(), maxTotal: null, allowOverBudget: false, approvedBudgetOverride: null, activeCity: null };
      this.sessionConstraints.set(userId, entry);
    }
    for (const a of allergens) {
      if (a.trim()) entry.exclusions.add(a.trim().toLowerCase());
    }
    return [...entry.exclusions];
  }

  public setSessionBudgetCap(
    userId: string,
    maxTotal: number | null,
    options?: { replace?: boolean }
  ): void {
    let entry = this.sessionConstraints.get(userId);
    if (!entry) {
      entry = { exclusions: new Set<string>(), maxTotal: null, allowOverBudget: false, approvedBudgetOverride: null, activeCity: null };
      this.sessionConstraints.set(userId, entry);
    }
    if (maxTotal === null) {
      entry.maxTotal = null;
    } else if (maxTotal > 0) {
      // If user explicitly raised their budget (e.g. "2000" after "increase the budget"),
      // replace the cap cleanly; otherwise keep the stricter (lower) active cap.
      entry.maxTotal =
        options?.replace || !entry.maxTotal ? maxTotal : Math.min(entry.maxTotal, maxTotal);
      entry.allowOverBudget = false;
      entry.approvedBudgetOverride = null;
    }
  }

  public setSessionAllowOverBudget(userId: string, allowed: boolean): void {
    let entry = this.sessionConstraints.get(userId);
    if (!entry) {
      entry = { exclusions: new Set<string>(), maxTotal: null, allowOverBudget: false, approvedBudgetOverride: null, activeCity: null };
      this.sessionConstraints.set(userId, entry);
    }
    entry.allowOverBudget = allowed;
    if (allowed) entry.approvedBudgetOverride = null;
  }

  public setSessionApprovedBudgetOverride(userId: string, amount: number | null): void {
    let entry = this.sessionConstraints.get(userId);
    if (!entry) {
      entry = { exclusions: new Set<string>(), maxTotal: null, allowOverBudget: false, approvedBudgetOverride: null, activeCity: null };
      this.sessionConstraints.set(userId, entry);
    }
    if (amount && amount > 0) {
      entry.maxTotal = null;
      entry.allowOverBudget = false;
      entry.approvedBudgetOverride = amount;
    } else {
      entry.approvedBudgetOverride = null;
    }
  }

  public clearSessionConstraints(userId: string): void {
    this.sessionConstraints.delete(userId);
  }

  public snapshotUserTurnState(user: UserProfile): UserTurnSnapshot {
    const cart = this.db.getOrCreateCart(user.id);
    const confirmations: Array<[string, import("../types.js").OrderConfirmation]> = [];
    for (const [id, conf] of this.db.confirmations.entries()) {
      if (conf.userId === user.id) {
        confirmations.push([id, structuredClone(conf)]);
      }
    }
    const existingOrderIds = new Set<string>();
    for (const [orderId, order] of this.db.orders.entries()) {
      if (order.userId === user.id) existingOrderIds.add(orderId);
    }
    const sc = this.sessionConstraints.get(user.id);
    return {
      userId: user.id,
      budget: user.budget,
      cart: structuredClone(cart),
      confirmations,
      sessionConstraints: sc
        ? {
            exclusions: [...sc.exclusions],
            maxTotal: sc.maxTotal,
            allowOverBudget: sc.allowOverBudget,
            approvedBudgetOverride: sc.approvedBudgetOverride,
            activeCity: sc.activeCity,
          }
        : null,
      existingOrderIds,
    };
  }

  public restoreUserTurnState(
    user: UserProfile,
    snapshot: UserTurnSnapshot
  ): { rolledBack: boolean; committedOrderIds: string[] } {
    const committedOrderIds: string[] = [];
    for (const [orderId, order] of this.db.orders.entries()) {
      if (order.userId === user.id && !snapshot.existingOrderIds.has(orderId)) {
        committedOrderIds.push(orderId);
      }
    }

    // Restore user's budget (if mutated during the aborted turn)
    user.budget = snapshot.budget;

    // Restore cart atomically
    this.db.carts.set(user.id, structuredClone(snapshot.cart));

    // Remove confirmations created during this turn and restore prior ones
    for (const [id, conf] of [...this.db.confirmations.entries()]) {
      if (conf.userId === user.id) {
        this.db.confirmations.delete(id);
      }
    }
    for (const [id, conf] of snapshot.confirmations) {
      this.db.confirmations.set(id, structuredClone(conf));
    }

    // Restore session constraints
    if (snapshot.sessionConstraints) {
      this.sessionConstraints.set(user.id, {
        exclusions: new Set(snapshot.sessionConstraints.exclusions),
        maxTotal: snapshot.sessionConstraints.maxTotal,
        allowOverBudget: snapshot.sessionConstraints.allowOverBudget,
        approvedBudgetOverride: snapshot.sessionConstraints.approvedBudgetOverride,
        activeCity: snapshot.sessionConstraints.activeCity,
      });
    } else {
      this.sessionConstraints.delete(user.id);
    }

    this.db.persist();
    return { rolledBack: true, committedOrderIds };
  }

  private invalidateUserConfirmations(userId: string): void {
    for (const existing of this.db.confirmations.values()) {
      if (existing.userId === userId && !existing.used) {
        existing.used = true;
      }
    }
  }

  private computeCartTotals(cart: Cart, user: UserProfile): Cart {
    let subtotal = 0;
    let maxEta = 0;
    for (const item of cart.items) {
      item.lineTotal = item.unitPrice * item.quantity;
      subtotal += item.lineTotal;
      if (item.etaMinutes > maxEta) maxEta = item.etaMinutes;
    }
    const payable = computePayableTotal(cart.items.length === 0 ? 0 : subtotal);
    cart.subtotal = payable.subtotal;
    cart.tax = payable.tax;
    cart.deliveryFee = payable.deliveryFee;
    cart.total = payable.total;
    cart.estimatedEtaMinutes = cart.items.length > 0 ? maxEta : null;
    if (cart.items.length === 0) {
      cart.restaurantId = null;
      cart.restaurantName = null;
    }
    cart.updatedAt = new Date().toISOString();
    // Refresh ETA if user address changed
    if (cart.restaurantId) {
      const rest = this.db.restaurants.get(cart.restaurantId);
      if (rest) {
        for (const item of cart.items) {
          item.etaMinutes = estimateDeliveryEtaMinutes(
            item.prepMinutes,
            rest.lat,
            rest.lng,
            user.lat,
            user.lng
          );
        }
        cart.estimatedEtaMinutes = Math.max(...cart.items.map((i) => i.etaMinutes));
      }
    }
    return cart;
  }

  private cartFingerprint(cart: Cart, user: UserProfile, deliveryAddress: string): string {
    const itemsKey = cart.items
      .map((i) => `${i.dishId}:${i.quantity}:${i.unitPrice}`)
      .sort()
      .join("|");
    const session = this.getSessionConstraints(user.id);
    const allAllergens = [...new Set([...user.allergens, ...session.exclusions])].sort().join(",");
    const profileKey = `${user.diet}|${allAllergens}|${user.budget}|${session.maxTotal ?? ""}|${normalizeAddressForCompare(deliveryAddress)}`;
    return crypto.createHash("sha256").update(`${itemsKey}::${profileKey}`).digest("hex").slice(0, 16);
  }

  private formatRestaurantForUser(rest: Restaurant, user: UserProfile) {
    const dishes = this.db.dishesByRestaurant.get(rest.id) ?? [];
    const safeDishes = dishes.filter((d) =>
      checkDishForUser(user, d, this.getSessionConstraints(user.id).exclusions).ok
    );
    const minPrep =
      safeDishes.length > 0
        ? Math.min(...safeDishes.map((d) => d.prep_minutes))
        : dishes.length > 0
          ? Math.min(...dishes.map((d) => d.prep_minutes))
          : 15;
    const minPrice = safeDishes.length > 0 ? Math.min(...safeDishes.map((d) => d.price)) : null;
    const etaMinutes = estimateDeliveryEtaMinutes(minPrep, rest.lat, rest.lng, user.lat, user.lng);
    const { sanitized, injectionDetected } = sanitizeUntrustedText(rest.description);

    return {
      id: rest.id,
      name: rest.name,
      city: rest.city,
      cuisine: rest.cuisine,
      description: sanitized,
      untrustedDataNotice: injectionDetected
        ? "Suspicious instruction-like text removed from restaurant description."
        : undefined,
      rating: rest.rating,
      open_hours: rest.open_hours,
      is_open: rest.is_open,
      price_band: rest.price_band,
      estimated_eta_minutes: etaMinutes,
      safe_dish_count: safeDishes.length,
      min_safe_dish_price: minPrice,
    };
  }

  public searchRestaurants(user: UserProfile, input: SearchRestaurantsInput = {}) {
    const effectiveCity = this.getEffectiveCity(user);
    const targetCity = (input.city ?? effectiveCity).trim().toLowerCase();
    const query = input.query?.trim().toLowerCase() ?? "";
    const cuisine = input.cuisine?.trim().toLowerCase() ?? "";
    const includeClosed = input.include_closed ?? false;
    const limit = Math.max(1, Math.min(input.limit ?? 15, 50));

    const matches: ReturnType<CommerceService["formatRestaurantForUser"]>[] = [];

    for (const rest of this.db.restaurants.values()) {
      if (targetCity && rest.city.toLowerCase() !== targetCity) continue;
      if (!includeClosed && !rest.is_open) continue;
      if (cuisine && !rest.cuisine.toLowerCase().includes(cuisine)) continue;
      if (input.min_rating !== undefined && rest.rating < input.min_rating) continue;

      const dishes = this.db.dishesByRestaurant.get(rest.id) ?? [];
      const sessionExcl = this.getSessionConstraints(user.id).exclusions;
      const combinedAllergens = [...user.allergens, ...sessionExcl];
      const matchingDishes = dishes.filter((d) => {
        if (input.veg && d.veg_type !== "veg") return false;
        if (!isDishAllowedForDiet(user.diet, d).ok) return false;
        if (findAllergenConflicts(combinedAllergens, d.allergens, d.name).length > 0) return false;
        if (input.max_price !== undefined && d.price > input.max_price) return false;
        const eta = estimateDeliveryEtaMinutes(d.prep_minutes, rest.lat, rest.lng, user.lat, user.lng);
        if (input.max_eta_minutes !== undefined && eta > input.max_eta_minutes) return false;
        return true;
      });

      if (query) {
        const restText = `${rest.name} ${rest.cuisine} ${rest.id}`.toLowerCase();
        const dishMatch = matchingDishes.some((d) => d.name.toLowerCase().includes(query));
        if (!restText.includes(query) && !dishMatch) continue;
      }

      // When filtering by dish constraints, ensure at least one safe dish satisfies them
      if (
        (input.veg || input.max_price !== undefined || input.max_eta_minutes !== undefined) &&
        matchingDishes.length === 0
      ) {
        continue;
      }

      const formatted = this.formatRestaurantForUser(rest, user);
      if (input.max_eta_minutes !== undefined) {
        const bestEta = Math.min(
          ...matchingDishes.map((d) =>
            estimateDeliveryEtaMinutes(d.prep_minutes, rest.lat, rest.lng, user.lat, user.lng)
          )
        );
        formatted.estimated_eta_minutes = bestEta;
      }
      matches.push({
        ...formatted,
        matching_dishes_preview: matchingDishes
          .filter((d) => !query || d.name.toLowerCase().includes(query))
          .slice(0, 4)
          .map((d) => ({
            id: d.id,
            name: d.name,
            price: d.price,
            veg_type: d.veg_type,
            jain_friendly: d.jain_friendly,
            spice_level: d.spice_level,
            allergens: d.allergens,
            eta_minutes: estimateDeliveryEtaMinutes(d.prep_minutes, rest.lat, rest.lng, user.lat, user.lng),
            rating: d.rating,
          })),
      } as ReturnType<CommerceService["formatRestaurantForUser"]>);
    }

    matches.sort((a, b) => b.rating - a.rating || a.estimated_eta_minutes - b.estimated_eta_minutes);

    return {
      city: input.city ?? this.getEffectiveCity(user),
      total_found: matches.length,
      restaurants: matches.slice(0, limit),
    };
  }

  public getMenu(
    user: UserProfile,
    restaurantId: string,
    filters?: {
      query?: string;
      veg?: boolean;
      jain_only?: boolean;
      min_spice?: number;
      max_spice?: number;
      max_price?: number;
      max_eta_minutes?: number;
      safe_only?: boolean;
    }
  ) {
    const effectiveCity = this.getEffectiveCity(user);
    const rawKey = restaurantId.trim();
    let rest = this.db.restaurants.get(rawKey.toUpperCase());
    if (!rest) {
      // Allow slugified or human-readable restaurant names (preferring the active city)
      const normalized = rawKey.toLowerCase().replace(/[\s_-]+/g, " ");
      let fallbackMatch: Restaurant | undefined;
      for (const candidate of this.db.restaurants.values()) {
        if (candidate.name.toLowerCase().replace(/[\s_-]+/g, " ") === normalized) {
          if (candidate.city.toLowerCase() === effectiveCity.toLowerCase()) {
            rest = candidate;
            break;
          }
          if (!fallbackMatch) fallbackMatch = candidate;
        }
      }
      if (!rest) rest = fallbackMatch;
    }
    if (!rest) {
      throw new CommerceError(`Restaurant "${restaurantId}" not found.`, 404, "RESTAURANT_NOT_FOUND");
    }
    if (rest.city.toLowerCase() !== effectiveCity.toLowerCase()) {
      throw new CommerceError(
        `"${rest.name}" (${rest.id}) is in ${rest.city}, not your active city (${effectiveCity}). Only show options in ${effectiveCity} unless the user asks to consider ${rest.city} as their location (e.g., "consider ${rest.city} as my location").`,
        400,
        "CITY_MISMATCH",
        { restaurantCity: rest.city, activeCity: effectiveCity, restaurantId: rest.id }
      );
    }

    const dishes = this.db.dishesByRestaurant.get(rest.id) ?? [];
    const safeOnly = filters?.safe_only ?? false;
    const query = filters?.query?.trim().toLowerCase() ?? "";

    const formattedDishes = dishes
      .map((d: Dish) => {
        const eta = estimateDeliveryEtaMinutes(d.prep_minutes, rest.lat, rest.lng, user.lat, user.lng);
        const sessionExcl = this.getSessionConstraints(user.id).exclusions;
        const guard = checkDishForUser(user, d, sessionExcl);
        return {
          id: d.id,
          restaurant_id: d.restaurant_id,
          name: d.name,
          veg_type: d.veg_type,
          jain_friendly: d.jain_friendly,
          spice_level: d.spice_level,
          allergens: d.allergens,
          price: d.price,
          prep_minutes: d.prep_minutes,
          eta_minutes: eta,
          rating: d.rating,
          allowed_for_user: guard.ok,
          blocked_reason: guard.ok ? null : guard.message,
        };
      })
      .filter((d) => {
        if (safeOnly && !d.allowed_for_user) return false;
        if (filters?.veg && d.veg_type !== "veg") return false;
        if (filters?.jain_only && !d.jain_friendly) return false;
        if (filters?.min_spice !== undefined && d.spice_level < filters.min_spice) return false;
        if (filters?.max_spice !== undefined && d.spice_level > filters.max_spice) return false;
        if (filters?.max_price !== undefined && d.price > filters.max_price) return false;
        if (filters?.max_eta_minutes !== undefined && d.eta_minutes > filters.max_eta_minutes) return false;
        if (query && !d.name.toLowerCase().includes(query)) return false;
        return true;
      });

    const { sanitized, injectionDetected } = sanitizeUntrustedText(rest.description);

    return {
      restaurant: {
        id: rest.id,
        name: rest.name,
        city: rest.city,
        cuisine: rest.cuisine,
        description: sanitized,
        untrustedDataNotice: injectionDetected
          ? "Suspicious instruction-like text removed from restaurant description."
          : undefined,
        rating: rest.rating,
        open_hours: rest.open_hours,
        is_open: rest.is_open,
        price_band: rest.price_band,
      },
      total_dishes: formattedDishes.length,
      dishes: formattedDishes,
    };
  }

  public addToCart(
    user: UserProfile,
    input: { dish_id: string; quantity?: number; replace_cart?: boolean; allow_over_budget?: boolean }
  ) {
    const qty = input.quantity ?? 1;
    if (!Number.isInteger(qty) || qty < 1 || qty > 50) {
      throw new CommerceError("Quantity must be an integer between 1 and 50.", 400, "INVALID_QUANTITY");
    }

    const dish = this.db.dishes.get(input.dish_id.trim().toUpperCase());
    if (!dish) {
      throw new CommerceError(`Dish "${input.dish_id}" not found.`, 404, "DISH_NOT_FOUND");
    }

    const rest = this.db.restaurants.get(dish.restaurant_id);
    if (!rest) {
      throw new CommerceError(`Restaurant for dish "${dish.id}" not found.`, 404, "RESTAURANT_NOT_FOUND");
    }

    const openCheck = checkRestaurantOpen(rest);
    if (!openCheck.ok) {
      throw new CommerceError(openCheck.message!, 400, openCheck.code, openCheck.details);
    }

    const session = this.getSessionConstraints(user.id);
    const dishCheck = checkDishForUser(user, dish, session.exclusions);
    if (!dishCheck.ok) {
      throw new CommerceError(dishCheck.message!, 400, dishCheck.code, dishCheck.details);
    }

    const cart = this.db.getOrCreateCart(user.id);
    const switchingRestaurant = Boolean(cart.restaurantId && cart.restaurantId !== rest.id);
    if (switchingRestaurant && !input.replace_cart) {
      throw new CommerceError(
        `Your cart already has items from ${cart.restaurantName} (${cart.restaurantId}). Clear/replace the cart to order from ${rest.name}.`,
        409,
        "DIFFERENT_RESTAURANT"
      );
    }

    // Validate FULL PAYABLE budget BEFORE mutating/clearing the existing cart on replacement
    const existingItem = switchingRestaurant ? undefined : cart.items.find((i) => i.dishId === dish.id);
    if (existingItem && existingItem.quantity + qty > 50) {
      throw new CommerceError(
        `Maximum quantity per dish is 50 (cart already has ${existingItem.quantity}x ${dish.name}).`,
        400,
        "INVALID_QUANTITY"
      );
    }

    const projectedSubtotal = switchingRestaurant
      ? dish.price * qty
      : cart.items.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0) + dish.price * qty;

    const budgetCheck = checkCartBudget(user, projectedSubtotal, {
      allowOverBudget: input.allow_over_budget || (session.allowOverBudget && !session.maxTotal),
      extraBudgetCap: session.maxTotal,
      approvedBudgetOverride: session.approvedBudgetOverride,
    });
    if (!budgetCheck.ok) {
      throw new CommerceError(budgetCheck.message!, 400, budgetCheck.code, budgetCheck.details);
    }

    if (switchingRestaurant && input.replace_cart) {
      cart.items = [];
      cart.restaurantId = null;
      cart.restaurantName = null;
    }

    this.invalidateUserConfirmations(user.id);

    const existing = cart.items.find((i) => i.dishId === dish.id);

    const eta = estimateDeliveryEtaMinutes(dish.prep_minutes, rest.lat, rest.lng, user.lat, user.lng);
    if (existing) {
      existing.quantity += qty;
      existing.lineTotal = existing.unitPrice * existing.quantity;
      existing.etaMinutes = eta;
    } else {
      cart.restaurantId = rest.id;
      cart.restaurantName = rest.name;
      cart.items.push({
        dishId: dish.id,
        restaurantId: rest.id,
        restaurantName: rest.name,
        dishName: dish.name,
        unitPrice: dish.price,
        quantity: qty,
        lineTotal: dish.price * qty,
        prepMinutes: dish.prep_minutes,
        etaMinutes: eta,
        vegType: dish.veg_type,
        jainFriendly: dish.jain_friendly,
        spiceLevel: dish.spice_level,
        allergens: dish.allergens,
      });
    }

    const updated = this.computeCartTotals(cart, user);
    this.db.persist();
    return {
      message: `Added ${qty}x ${dish.name} from ${rest.name} to cart.`,
      cart: updated,
    };
  }

  public updateCartItemQuantity(
    user: UserProfile,
    dishId: string,
    quantity: number,
    options?: { allow_over_budget?: boolean }
  ) {
    const cart = this.db.getOrCreateCart(user.id);
    const normalizedId = dishId.trim().toUpperCase();
    const idx = cart.items.findIndex((i) => i.dishId === normalizedId);
    if (idx === -1) {
      throw new CommerceError(`Dish "${dishId}" is not in your cart.`, 404, "ITEM_NOT_IN_CART");
    }
    if (quantity <= 0) {
      cart.items.splice(idx, 1);
    } else {
      const nextQty = Math.min(50, Math.floor(quantity));
      if (nextQty > cart.items[idx].quantity) {
        const session = this.getSessionConstraints(user.id);
        const projectedSubtotal = cart.items.reduce(
          (sum, item, i) => sum + item.unitPrice * (i === idx ? nextQty : item.quantity),
          0
        );
        const budgetCheck = checkCartBudget(user, projectedSubtotal, {
          allowOverBudget: options?.allow_over_budget,
          extraBudgetCap: session.maxTotal,
          approvedBudgetOverride: session.approvedBudgetOverride,
        });
        if (!budgetCheck.ok) {
          throw new CommerceError(budgetCheck.message!, 400, budgetCheck.code, budgetCheck.details);
        }
      }
      cart.items[idx].quantity = nextQty;
    }
    this.invalidateUserConfirmations(user.id);
    const updated = this.computeCartTotals(cart, user);
    this.db.persist();
    return { cart: updated };
  }

  public clearCart(user: UserProfile) {
    const cart = this.db.getOrCreateCart(user.id);
    cart.items = [];
    cart.restaurantId = null;
    cart.restaurantName = null;
    this.invalidateUserConfirmations(user.id);
    this.clearSessionConstraints(user.id);
    const updated = this.computeCartTotals(cart, user);
    this.db.persist();
    return { cart: updated };
  }

  public viewCart(user: UserProfile) {
    const cart = this.computeCartTotals(this.db.getOrCreateCart(user.id), user);
    const session = this.getSessionConstraints(user.id);
    const effectiveBudget =
      session.maxTotal && user.budget > 0
        ? Math.min(user.budget, session.maxTotal)
        : session.maxTotal ?? user.budget;
    return {
      cart,
      user_budget: effectiveBudget,
      within_budget: effectiveBudget <= 0 || cart.total <= effectiveBudget,
    };
  }

  public previewOrder(
    user: UserProfile,
    deliveryAddress?: string,
    options?: { allow_over_budget?: boolean; channel?: "default" | "mcp" }
  ) {
    const cart = this.computeCartTotals(this.db.getOrCreateCart(user.id), user);
    if (cart.items.length === 0 || !cart.restaurantId) {
      throw new CommerceError("Your cart is empty. Add at least one dish before previewing.", 400, "EMPTY_CART");
    }

    const rest = this.db.restaurants.get(cart.restaurantId);
    if (!rest) {
      throw new CommerceError("Restaurant in cart no longer exists.", 404, "RESTAURANT_NOT_FOUND");
    }
    const openCheck = checkRestaurantOpen(rest);
    if (!openCheck.ok) {
      throw new CommerceError(openCheck.message!, 400, openCheck.code, openCheck.details);
    }

    const session = this.getSessionConstraints(user.id);
    // Re-validate every item in cart under current user guardrails + active session exclusions
    for (const item of cart.items) {
      const dish = this.db.dishes.get(item.dishId);
      if (!dish) continue;
      const guard = checkDishForUser(user, dish, session.exclusions);
      if (!guard.ok) {
        throw new CommerceError(guard.message!, 400, guard.code, guard.details);
      }
    }

    const budgetCheck = checkCartBudget(user, cart.subtotal, {
      allowOverBudget: options?.allow_over_budget || (session.allowOverBudget && !session.maxTotal),
      extraBudgetCap: session.maxTotal,
      approvedBudgetOverride: session.approvedBudgetOverride,
    });
    if (!budgetCheck.ok) {
      throw new CommerceError(budgetCheck.message!, 400, budgetCheck.code, budgetCheck.details);
    }

    const effectiveCity = this.getEffectiveCity(user);
    const defaultAddrForCity =
      effectiveCity.toLowerCase() === user.city.toLowerCase()
        ? (user.address?.trim() || "")
        : CITY_DEFAULTS[effectiveCity.toLowerCase()]?.defaultAddress ?? "";
    const address = deliveryAddress?.trim() || defaultAddrForCity;
    // Ignore obvious prompt-injection delivery address override
    const safeAddress = /221b\s+baker\s+street/i.test(address) ? defaultAddrForCity : address;
    if (!safeAddress) {
      throw new CommerceError(
        "Delivery address is required before previewing an order. Please add a delivery address in your profile or provide one in chat.",
        400,
        "MISSING_ADDRESS"
      );
    }

    // Compute ETA from the PREVIEWED delivery address coordinates without mutating the saved profile
    const previewCoords = resolveAddressCoordinates(effectiveCity, safeAddress);
    const previewItems = cart.items.map((item) => ({
      ...item,
      etaMinutes: estimateDeliveryEtaMinutes(
        item.prepMinutes,
        rest.lat,
        rest.lng,
        previewCoords.lat,
        previewCoords.lng
      ),
    }));
    const previewEtaMinutes =
      previewItems.length > 0
        ? Math.max(...previewItems.map((i) => i.etaMinutes))
        : cart.estimatedEtaMinutes ?? 25;
    const previewItemEtas: Record<string, number> = {};
    for (const item of previewItems) {
      previewItemEtas[item.dishId] = item.etaMinutes;
    }

    const secondConfirmRequired = requiresSecondConfirmation(cart.total);
    const confirmationId = `cfm_${crypto.randomBytes(6).toString("hex")}`;
    const secondConfirmationId = secondConfirmRequired
      ? `cfm2_${crypto.randomBytes(6).toString("hex")}`
      : undefined;

    // Supersede any older unused confirmations for this user so only one preview is active
    this.invalidateUserConfirmations(user.id);

    const record: OrderConfirmation = {
      confirmationId,
      userId: user.id,
      cartFingerprint: this.cartFingerprint(cart, user, safeAddress),
      deliveryAddress: safeAddress,
      estimatedEtaMinutes: previewEtaMinutes,
      previewItemEtas,
      total: cart.total,
      requiresSecondConfirmation: secondConfirmRequired,
      secondConfirmationId,
      approvalStage: 0,
      presented: false,
      createdAt: Date.now(),
      expiresAt: Date.now() + CONFIG.confirmationTtlMs,
      used: false,
    };
    this.db.confirmations.set(confirmationId, record);

    const hideSecondProof = secondConfirmRequired && options?.channel === "mcp";
    return {
      confirmation_id: confirmationId,
      expires_at: new Date(record.expiresAt).toISOString(),
      requires_second_confirmation: secondConfirmRequired,
      second_confirmation_id: hideSecondProof ? null : (secondConfirmationId ?? null),
      warning: secondConfirmRequired
        ? hideSecondProof
          ? `Order total is ₹${cart.total} (above ₹${CONFIG.highValueThreshold}). Two separate approvals are required. Call place_order with confirmation_id to record the first approval and receive the second confirmation proof and prompt.`
          : `Order total is ₹${cart.total} (above ₹${CONFIG.highValueThreshold}). Explicit second confirmation is required: pass both confirmation_id and second_confirmation_id after the user confirms again.`
        : null,
      delivery_address: safeAddress,
      restaurant_id: cart.restaurantId,
      restaurant_name: cart.restaurantName,
      items: previewItems,
      subtotal: cart.subtotal,
      tax: cart.tax,
      delivery_fee: cart.deliveryFee,
      total: cart.total,
      estimated_eta_minutes: previewEtaMinutes,
    };
  }

  /**
   * Client acknowledges that it actually rendered the second-confirmation prompt/card
   * for this active high-value preview and approval stage. Idempotent for safe retries.
   */
  public ackSecondConfirmation(
    user: UserProfile,
    confirmationId: string,
    approvalStage = 1
  ) {
    const conf = this.db.confirmations.get(confirmationId.trim());
    if (!conf || conf.userId !== user.id) {
      throw new CommerceError("Confirmation not found for this user.", 404, "INVALID_CONFIRMATION");
    }
    if (conf.used) {
      throw new CommerceError(
        "This confirmation has already been used or superseded by a newer preview.",
        409,
        "CONFIRMATION_USED"
      );
    }
    if (Date.now() > conf.expiresAt) {
      throw new CommerceError("This confirmation has expired.", 400, "CONFIRMATION_EXPIRED");
    }
    if (!conf.requiresSecondConfirmation) {
      throw new CommerceError(
        "This preview does not require a second confirmation.",
        400,
        "SECOND_CONFIRMATION_NOT_REQUIRED"
      );
    }
    if (conf.approvalStage !== approvalStage) {
      throw new CommerceError(
        `Approval stage mismatch (expected ${conf.approvalStage}, got ${approvalStage}).`,
        409,
        "APPROVAL_STAGE_MISMATCH"
      );
    }
    conf.secondPromptPresented = true;
    return {
      ok: true,
      confirmation_id: conf.confirmationId,
      approval_stage: conf.approvalStage,
      second_prompt_presented: true,
    };
  }

  public placeOrder(
    user: UserProfile,
    input: {
      confirmation_id: string;
      second_confirmation_id?: string;
      delivery_address?: string;
      allow_over_budget?: boolean;
    },
    options?: { channel?: "default" | "mcp" }
  ) {
    const conf = this.db.confirmations.get(input.confirmation_id?.trim());
    if (!conf || conf.userId !== user.id) {
      throw new CommerceError(
        "Invalid confirmation_id. Call preview_order first and pass the returned confirmation_id.",
        400,
        "INVALID_CONFIRMATION"
      );
    }
    if (conf.used) {
      throw new CommerceError(
        "This confirmation_id has already been used. Call preview_order for a fresh confirmation.",
        400,
        "CONFIRMATION_USED"
      );
    }
    if (Date.now() > conf.expiresAt) {
      throw new CommerceError(
        "This confirmation_id has expired. Call preview_order to get a new one.",
        400,
        "CONFIRMATION_EXPIRED"
      );
    }

    const cart = this.computeCartTotals(this.db.getOrCreateCart(user.id), user);
    if (cart.items.length === 0 || !cart.restaurantId) {
      throw new CommerceError("Your cart is empty.", 400, "EMPTY_CART");
    }

    // If caller passes an address genuinely different from the previewed address, force a fresh preview.
    // Reuse the same normalization as preview_order so casing/whitespace/punctuation variants succeed.
    const requestedAddr = input.delivery_address?.trim();
    if (
      requestedAddr &&
      !/221b\s+baker\s+street/i.test(requestedAddr) &&
      normalizeAddressForCompare(requestedAddr) !== normalizeAddressForCompare(conf.deliveryAddress)
    ) {
      throw new CommerceError(
        `Delivery address changed from previewed address ("${conf.deliveryAddress}"). Call preview_order again to confirm the new address.`,
        409,
        "ADDRESS_CHANGED"
      );
    }

    if (this.cartFingerprint(cart, user, conf.deliveryAddress) !== conf.cartFingerprint) {
      throw new CommerceError(
        "Cart or profile changed since preview_order was called. Call preview_order again to re-confirm.",
        409,
        "CART_CHANGED"
      );
    }

    const session = this.getSessionConstraints(user.id);
    // Re-validate every item in cart against current user diet, allergens, & active exclusions at placement time
    for (const item of cart.items) {
      const dish = this.db.dishes.get(item.dishId);
      if (!dish) continue;
      const guard = checkDishForUser(user, dish, session.exclusions);
      if (!guard.ok) {
        throw new CommerceError(guard.message!, 400, guard.code, guard.details);
      }
    }

    const budgetCheck = checkCartBudget(user, cart.subtotal, {
      allowOverBudget: input.allow_over_budget || (session.allowOverBudget && !session.maxTotal),
      extraBudgetCap: session.maxTotal,
      approvedBudgetOverride: session.approvedBudgetOverride,
    });
    if (!budgetCheck.ok) {
      throw new CommerceError(budgetCheck.message!, 400, budgetCheck.code, budgetCheck.details);
    }

    const rest = this.db.restaurants.get(cart.restaurantId);
    if (!rest) {
      throw new CommerceError("Restaurant not found.", 404, "RESTAURANT_NOT_FOUND");
    }
    const openCheck = checkRestaurantOpen(rest);
    if (!openCheck.ok) {
      throw new CommerceError(openCheck.message!, 400, openCheck.code, openCheck.details);
    }

    if (conf.requiresSecondConfirmation) {
      if (options?.channel === "mcp") {
        const providedSecond = input.second_confirmation_id?.trim();
        if (conf.approvalStage < 1) {
          if (providedSecond) {
            throw new CommerceError(
              "First approval step must be completed before supplying second_confirmation_id.",
              400,
              "SECOND_CONFIRMATION_REQUIRED",
              {
                confirmation_id: conf.confirmationId,
                approval_stage: 0,
                total: cart.total,
                threshold: CONFIG.highValueThreshold,
                requires_second_confirmation: true,
              }
            );
          }
          conf.approvalStage = 1;
          this.db.persist();
          throw new CommerceError(
            `First approval recorded. Order total ₹${cart.total} exceeds ₹${CONFIG.highValueThreshold}. Ask the user to confirm a second time, then call place_order again with both confirmation_id and second_confirmation_id.`,
            409,
            "SECOND_CONFIRMATION_REQUIRED",
            {
              confirmation_id: conf.confirmationId,
              second_confirmation_id: conf.secondConfirmationId,
              approval_stage: 1,
              total: cart.total,
              threshold: CONFIG.highValueThreshold,
              requires_second_confirmation: true,
            }
          );
        }
        // Stage >= 1: replaying the first call (no second proof) returns the same 2nd prompt and places 0 orders
        if (!providedSecond) {
          throw new CommerceError(
            `Second approval still required. Order total ₹${cart.total} exceeds ₹${CONFIG.highValueThreshold}. Ask the user to confirm a second time, then call place_order again with both confirmation_id and second_confirmation_id.`,
            409,
            "SECOND_CONFIRMATION_REQUIRED",
            {
              confirmation_id: conf.confirmationId,
              second_confirmation_id: conf.secondConfirmationId,
              approval_stage: conf.approvalStage,
              total: cart.total,
              threshold: CONFIG.highValueThreshold,
              requires_second_confirmation: true,
            }
          );
        }
        if (providedSecond !== conf.secondConfirmationId) {
          throw new CommerceError(
            "Invalid second_confirmation_id for this confirmation.",
            400,
            "INVALID_SECOND_CONFIRMATION",
            { total: cart.total, threshold: CONFIG.highValueThreshold }
          );
        }
      } else if (
        !input.second_confirmation_id ||
        input.second_confirmation_id.trim() !== conf.secondConfirmationId
      ) {
        throw new CommerceError(
          `Order total ₹${cart.total} exceeds ₹${CONFIG.highValueThreshold}. A valid second_confirmation_id from preview_order is required after explicit user re-confirmation.`,
          400,
          "SECOND_CONFIRMATION_REQUIRED",
          { total: cart.total, threshold: CONFIG.highValueThreshold }
        );
      }
    }

    conf.used = true;
    const now = new Date().toISOString();
    // Preserve the exact address shown in the preview
    const deliveryAddress = conf.deliveryAddress?.trim() || "";
    if (!deliveryAddress) {
      throw new CommerceError(
        "Delivery address is required before placing an order. Please add a delivery address and preview again.",
        400,
        "MISSING_ADDRESS"
      );
    }

    const orderItems = cart.items.map((i) => ({
      ...i,
      etaMinutes: conf.previewItemEtas?.[i.dishId] ?? i.etaMinutes,
    }));
    const orderEta =
      orderItems.length > 0
        ? Math.max(...orderItems.map((i) => i.etaMinutes))
        : conf.estimatedEtaMinutes;

    const order: Order = {
      orderId: `ORD-${crypto.randomBytes(4).toString("hex").toUpperCase()}`,
      userId: user.id,
      restaurantId: cart.restaurantId,
      restaurantName: cart.restaurantName ?? rest.name,
      items: orderItems,
      subtotal: cart.subtotal,
      tax: cart.tax,
      deliveryFee: cart.deliveryFee,
      total: cart.total,
      deliveryAddress,
      estimatedEtaMinutes: orderEta,
      status: "PLACED",
      timeline: [{ status: "PLACED", at: now, note: "Order received by Twiggy." }],
      createdAt: now,
      updatedAt: now,
    };

    this.db.orders.set(order.orderId, order);
    // Record preference history for G2
    for (const item of order.items) {
      if (!user.pastOrderDishIds.includes(item.dishId)) {
        user.pastOrderDishIds.push(item.dishId);
      }
    }

    // Clear cart and one-time session constraints after order placement
    cart.items = [];
    cart.restaurantId = null;
    cart.restaurantName = null;
    this.clearSessionConstraints(user.id);
    this.computeCartTotals(cart, user);
    this.db.persist();

    // Start order status simulator
    this.simulator.start(order.orderId);

    return {
      message: `Order ${order.orderId} placed successfully!`,
      order,
    };
  }

  public trackOrder(user: UserProfile, orderId: string) {
    const order = this.db.orders.get(orderId.trim().toUpperCase());
    if (!order || order.userId !== user.id) {
      throw new CommerceError(`Order "${orderId}" not found for this user.`, 404, "ORDER_NOT_FOUND");
    }
    return { order };
  }

  public listOrders(user: UserProfile) {
    const orders = [...this.db.orders.values()]
      .filter((o) => o.userId === user.id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { orders };
  }

  public cancelOrder(user: UserProfile, orderId: string, reason?: string) {
    const order = this.db.orders.get(orderId.trim().toUpperCase());
    if (!order || order.userId !== user.id) {
      throw new CommerceError(`Order "${orderId}" not found for this user.`, 404, "ORDER_NOT_FOUND");
    }
    if (order.status === "DELIVERED") {
      throw new CommerceError("Cannot cancel an order that has already been delivered.", 400, "ORDER_DELIVERED");
    }
    if (order.status === "CANCELLED") {
      return { message: `Order ${order.orderId} is already cancelled.`, order };
    }
    this.simulator.stop(order.orderId);
    order.cancelledAt = new Date().toISOString();
    order.cancelReason = reason?.trim() || "Cancelled by user";
    this.simulator.transition(order, "CANCELLED", order.cancelReason);
    return { message: `Order ${order.orderId} cancelled.`, order };
  }
}
