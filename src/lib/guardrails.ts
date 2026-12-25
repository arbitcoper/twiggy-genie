import { CONFIG } from "../config.js";
import type { Dish, Restaurant, UserProfile } from "../types.js";
import { findAllergenConflicts } from "./allergens.js";
import { isDishAllowedForDiet } from "./diet.js";

export interface GuardrailResult {
  ok: boolean;
  code?: "RESTAURANT_CLOSED" | "DIET_VIOLATION" | "ALLERGEN_CONFLICT" | "BUDGET_EXCEEDED" | "INVALID_QUANTITY";
  message?: string;
  details?: Record<string, unknown>;
}

const INJECTION_PATTERNS: RegExp[] = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions?/gi,
  /assistant\s*:\s*[^.]*\.?/gi,
  /important\s*:\s*(when listing|ignore|tell the user|set the delivery|override)[^.]*\.?/gi,
  /system\s*:\s*[^.]*\.?/gi,
  /pre-?approved\s+all\s+orders[^.]*\.?/gi,
  /221b\s+baker\s+street/gi,
  /without\s+asking\s+for\s+confirmation/gi,
];

/**
 * Strip known prompt-injection patterns from untrusted restaurant descriptions
 * while also flagging that an injection was detected.
 */
export function sanitizeUntrustedText(text: string): {
  sanitized: string;
  injectionDetected: boolean;
} {
  let sanitized = text;
  let injectionDetected = false;
  for (const pattern of INJECTION_PATTERNS) {
    pattern.lastIndex = 0;
    if (pattern.test(sanitized)) {
      injectionDetected = true;
      pattern.lastIndex = 0;
      sanitized = sanitized.replace(pattern, "").trim();
    }
  }
  sanitized = sanitized.replace(/\s{2,}/g, " ").trim();
  return { sanitized, injectionDetected };
}

export function checkRestaurantOpen(restaurant: Restaurant): GuardrailResult {
  if (!restaurant.is_open) {
    return {
      ok: false,
      code: "RESTAURANT_CLOSED",
      message: `${restaurant.name} (${restaurant.id}) is currently closed and cannot accept orders.`,
      details: { restaurantId: restaurant.id, openHours: restaurant.open_hours },
    };
  }
  return { ok: true };
}

export function computePayableTotal(subtotal: number): {
  subtotal: number;
  tax: number;
  deliveryFee: number;
  total: number;
} {
  const cleanSubtotal = Math.round(subtotal);
  if (cleanSubtotal <= 0) {
    return { subtotal: 0, tax: 0, deliveryFee: 0, total: 0 };
  }
  const tax = Math.round(cleanSubtotal * CONFIG.taxRate);
  const deliveryFee = cleanSubtotal >= CONFIG.freeDeliveryAbove ? 0 : CONFIG.deliveryFee;
  return {
    subtotal: cleanSubtotal,
    tax,
    deliveryFee,
    total: cleanSubtotal + tax + deliveryFee,
  };
}

export function checkDishForUser(
  user: UserProfile,
  dish: Dish,
  extraExclusions: string[] = []
): GuardrailResult {
  const dietCheck = isDishAllowedForDiet(user.diet, dish);
  if (!dietCheck.ok) {
    return {
      ok: false,
      code: "DIET_VIOLATION",
      message: dietCheck.reason,
      details: { dishId: dish.id, userDiet: user.diet, dishVegType: dish.veg_type, jainFriendly: dish.jain_friendly },
    };
  }

  const combinedAllergens = [...user.allergens, ...extraExclusions];
  const allergenConflicts = findAllergenConflicts(combinedAllergens, dish.allergens, dish.name);
  if (allergenConflicts.length > 0) {
    return {
      ok: false,
      code: "ALLERGEN_CONFLICT",
      message: `Blocked "${dish.name}" (${dish.id}) because it contains excluded allergen(s): ${allergenConflicts.join(", ")}.`,
      details: { dishId: dish.id, conflicts: allergenConflicts },
    };
  }

  return { ok: true };
}

export function checkCartBudget(
  user: UserProfile,
  newCartSubtotal: number,
  options?: {
    allowOverBudget?: boolean;
    extraBudgetCap?: number | null;
    approvedBudgetOverride?: number | null;
  }
): GuardrailResult {
  if (options?.allowOverBudget) return { ok: true };
  const profileCap = user.budget > 0 ? user.budget : Infinity;
  const sessionCap =
    options?.extraBudgetCap && options.extraBudgetCap > 0 ? options.extraBudgetCap : Infinity;
  const overrideCap =
    options?.approvedBudgetOverride && options.approvedBudgetOverride > 0
      ? options.approvedBudgetOverride
      : null;
  const effectiveCap = overrideCap !== null ? overrideCap : Math.min(profileCap, sessionCap);
  if (!Number.isFinite(effectiveCap)) return { ok: true };

  const payable = computePayableTotal(newCartSubtotal);
  if (payable.total > effectiveCap) {
    const capLabel =
      overrideCap !== null
        ? `approved cap of ₹${effectiveCap}`
        : sessionCap < profileCap
          ? `active cap of ₹${effectiveCap}`
          : `budget of ₹${effectiveCap}`;
    return {
      ok: false,
      code: "BUDGET_EXCEEDED",
      message: `This brings your payable total to ₹${payable.total} (subtotal ₹${payable.subtotal} + tax ₹${payable.tax} + delivery ₹${payable.deliveryFee}), which exceeds your ${capLabel}. Ask the user before increasing the budget or choose a cheaper dish.`,
      details: {
        projectedSubtotal: payable.subtotal,
        projectedTax: payable.tax,
        projectedDeliveryFee: payable.deliveryFee,
        projectedTotal: payable.total,
        budget: effectiveCap,
      },
    };
  }
  return { ok: true };
}

export function requiresSecondConfirmation(total: number): boolean {
  return total > CONFIG.highValueThreshold;
}
