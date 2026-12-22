import type { DietType, Dish } from "../types.js";

export function normalizeDiet(raw: string): DietType {
  const val = raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
  if (val === "veg" || val === "vegetarian") return "veg";
  if (val === "jain") return "jain";
  if (val === "eggetarian" || val === "egg" || val === "ovo") return "eggetarian";
  if (val === "nonveg" || val === "nonvegetarian") return "nonveg";
  throw new Error(`Invalid diet value: "${raw}". Accepted values: veg, jain, eggetarian, nonveg.`);
}

export function isDishAllowedForDiet(diet: DietType, dish: Dish): { ok: boolean; reason?: string } {
  switch (diet) {
    case "jain":
      if (!dish.jain_friendly || dish.veg_type !== "veg") {
        return {
          ok: false,
          reason: `"${dish.name}" is not Jain-friendly (diet restriction: jain).`,
        };
      }
      return { ok: true };

    case "veg":
      if (dish.veg_type !== "veg") {
        return {
          ok: false,
          reason: `"${dish.name}" is ${dish.veg_type}, which violates your vegetarian diet.`,
        };
      }
      return { ok: true };

    case "eggetarian":
      if (dish.veg_type === "nonveg") {
        return {
          ok: false,
          reason: `"${dish.name}" is non-veg, which violates your eggetarian diet.`,
        };
      }
      return { ok: true };

    case "nonveg":
      return { ok: true };
  }
}
