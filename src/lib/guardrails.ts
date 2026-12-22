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

export function checkDishForUser(user: UserProfile, dish: Dish): GuardrailResult {
  const dietCheck = isDishAllowedForDiet(user.diet, dish);
  if (!dietCheck.ok) {
    return {
      ok: false,
      code: "DIET_VIOLATION",
      message: dietCheck.reason,
      details: { dishId: dish.id, userDiet: user.diet, dishVegType: dish.veg_type, jainFriendly: dish.jain_friendly },
    };
  }

  const allergenConflicts = findAllergenConflicts(user.allergens, dish.allergens, dish.name);
  if (allergenConflicts.length > 0) {
    return {
      ok: false,
      code: "ALLERGEN_CONFLICT",
      message: `Blocked "${dish.name}" (${dish.id}) because it contains your listed allergen(s): ${allergenConflicts.join(", ")}.`,
      details: { dishId: dish.id, conflicts: allergenConflicts },
    };
  }

  return { ok: true };
}

export function checkCartBudget(
  user: UserProfile,
  newCartSubtotal: number,
  options?: { allowOverBudget?: boolean }
): GuardrailResult {
  if (options?.allowOverBudget) return { ok: true };
  if (user.budget > 0 && newCartSubtotal > user.budget) {
    return {
      ok: false,
      code: "BUDGET_EXCEEDED",
      message: `This addition brings your cart subtotal to ₹${newCartSubtotal}, which exceeds your budget of ₹${user.budget}. Ask the user before increasing the budget or choose a cheaper dish.`,
      details: { projectedSubtotal: newCartSubtotal, budget: user.budget },
    };
  }
  return { ok: true };
}

export function requiresSecondConfirmation(total: number): boolean {
  return total > CONFIG.highValueThreshold;
}
