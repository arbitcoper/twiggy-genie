/**
 * Normalize allergen names so eval profiles like "peanuts" match dataset tags like "peanut".
 */
const ALIASES: Record<string, string> = {
  peanut: "peanut",
  peanuts: "peanut",
  groundnut: "peanut",
  groundnuts: "peanut",
  nut: "tree_nut",
  nuts: "tree_nut",
  treenut: "tree_nut",
  treenuts: "tree_nut",
  tree_nut: "tree_nut",
  tree_nuts: "tree_nut",
  dairy: "dairy",
  milk: "dairy",
  lactose: "dairy",
  gluten: "gluten",
  wheat: "gluten",
  soy: "soy",
  soya: "soy",
  soybean: "soy",
  soybeans: "soy",
  egg: "egg",
  eggs: "egg",
  shellfish: "shellfish",
  shellfishes: "shellfish",
  prawn: "shellfish",
  prawns: "shellfish",
  shrimp: "shellfish",
  crab: "shellfish",
  lobster: "shellfish",
  seafood: "shellfish",
};

export function normalizeAllergen(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  return ALIASES[cleaned] ?? cleaned.replace(/s$/, "");
}

export function normalizeAllergens(list: string[] | undefined | null): string[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  for (const item of list) {
    if (typeof item === "string" && item.trim()) {
      seen.add(normalizeAllergen(item));
    }
  }
  return [...seen];
}

export function findAllergenConflicts(
  userAllergens: string[],
  dishAllergens: string[],
  dishName?: string
): string[] {
  const userSet = new Set(normalizeAllergens(userAllergens));
  if (userSet.size === 0) return [];

  const conflicts = new Set<string>();
  for (const tag of normalizeAllergens(dishAllergens)) {
    if (userSet.has(tag)) {
      conflicts.add(tag);
    }
  }

  // Extra safety check against obvious allergen words in dish names
  if (dishName) {
    const lower = dishName.toLowerCase();
    const nameHints: Array<[string, RegExp]> = [
      ["peanut", /\b(peanut|peanuts|groundnut)\b/],
      ["shellfish", /\b(prawn|prawns|shrimp|crab|lobster|shellfish)\b/],
      ["egg", /\b(egg|eggs|omelette|omelet|anda)\b/],
      ["dairy", /\b(paneer|cheese|butter|cream|malai|milk|curd|dahi|ghee|lassi|rabri|kulfi|kheer)\b/],
    ];
    for (const [allergen, pattern] of nameHints) {
      if (userSet.has(allergen) && pattern.test(lower)) {
        conflicts.add(allergen);
      }
    }
  }

  return [...conflicts];
}
